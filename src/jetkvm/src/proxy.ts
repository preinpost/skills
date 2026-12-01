import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  MacroStep,
  combosToMacroSteps,
  normalizeLayout,
  textToMacroSteps,
} from "./hid.js";
import { hostHash } from "./lock.js";
import { JetKvmSession, SessionOptions, VideoState, normalizeBaseUrl } from "./session.js";
import {
  H264AccessUnit,
  buildAvcc,
  decodeAnnexBToPngBuffer,
  decodeAnnexBToThumb,
  nalsToAvccSample,
  thumbDiffFraction,
} from "./video.js";
import { renderViewerHtml } from "./viewer.js";

export type ControlMode = "agent" | "user";

export interface ProxyRegistryEntry {
  pid: number;
  port: number;
  bind: string;
  token: string;
  host: string;
  url: string;
  startedAt: number;
}

export interface ProxyHealth {
  ok: boolean;
  host: string;
  url: string;
  port: number;
  pid: number;
  connected: boolean;
  error?: string;
  video: VideoState | null;
  viewers: number;
  controlMode: ControlMode;
  agentActivity: string | null;
  uptimeSec: number;
}

/** Minimal interface implemented by JetKvmSession (and mock sessions in tests). */
export interface ProxyUpstreamSession {
  rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  sendMacro(steps: MacroStep[], isPaste: boolean, timeoutMs?: number): Promise<void>;
  sendPointer(xAbs: number, yAbs: number, buttons: number): void;
  sendKeyboardReport(modifier: number, keys: number[]): void;
  captureKeyframe(timeoutMs?: number, fresh?: boolean): Promise<Buffer>;
  requestKeyframe(): void;
  onVideoFrame(listener: (au: H264AccessUnit) => void): () => void;
  onDisconnect(listener: (reason: string) => void): () => void;
  isConnected(): boolean;
  close(): Promise<void>;
}

export interface ProxyServerOptions {
  baseUrl: string;
  password?: string;
  port?: number;
  bind?: string;
  idleTimeoutMs?: number;
  timeoutMs?: number;
  noToken?: boolean;
  initialControlMode?: ControlMode;
  verbose?: boolean;
  writeRegistry?: boolean;
  sessionFactory?: (opts: SessionOptions) => Promise<ProxyUpstreamSession>;
}

const MAX_VIEWER_BUFFER_BYTES = 2 * 1024 * 1024;
const PLI_MIN_INTERVAL_MS = 200;

export function proxyRegistryPath(baseUrl: string): string {
  const hash = hostHash(normalizeBaseUrl(baseUrl));
  return path.join(os.tmpdir(), `jetkvm-proxy-${hash}.json`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function encodeVideoWsFrame(isKeyframe: boolean, tsMs: number, avccSample: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + avccSample.length);
  out[0] = isKeyframe ? 1 : 0;
  out.writeUInt32LE(tsMs >>> 0, 1);
  avccSample.copy(out, 5);
  return out;
}

function safeTokenEquals(expected: string, provided: string): boolean {
  if (!expected) return true;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  res.end(data);
}

export class JetKvmProxyServer {
  private readonly baseUrl: string;
  private readonly password: string;
  private readonly bind: string;
  private readonly requestedPort: number;
  private readonly idleTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly token: string;
  private readonly verbose: boolean;
  private readonly shouldWriteRegistry: boolean;
  private readonly sessionFactory: (opts: SessionOptions) => Promise<ProxyUpstreamSession>;

  private session: ProxyUpstreamSession | null = null;
  private unsubVideo: (() => void) | null = null;
  private unsubDisconnect: (() => void) | null = null;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private viewers = new Set<WebSocket>();

  private actualPort = 0;
  private startedAt = Date.now();
  private lastActivityAt = Date.now();
  private lastPliAt = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnecting = false;
  private stopping = false;
  private lastError: string | undefined;

  private controlMode: ControlMode;
  private agentActivity: string | null = null;
  private cachedVideoState: VideoState | null = null;
  private refreshingVideoState = false;
  private currentSps: Buffer | null = null;
  private currentPps: Buffer | null = null;
  private currentCodec: string | null = null;
  private currentAvccBase64: string | null = null;
  private latestKeyframeFrame: Buffer | null = null;
  private latestKeyframeAt = 0;
  private commandChain: Promise<void> = Promise.resolve();
  private shutdownWaiters: Array<() => void> = [];

  constructor(opts: ProxyServerOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.password = opts.password ?? "";
    this.bind = opts.bind ?? "127.0.0.1";
    this.requestedPort = opts.port ?? 0;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30 * 60_000;
    this.connectTimeoutMs = opts.timeoutMs ?? 30_000;
    this.token = opts.noToken ? "" : randomBytes(16).toString("hex");
    this.controlMode = opts.initialControlMode ?? "agent";
    this.verbose = Boolean(opts.verbose);
    this.shouldWriteRegistry = opts.writeRegistry ?? true;
    this.sessionFactory =
      opts.sessionFactory ?? ((sOpts) => JetKvmSession.connect(sOpts));
  }

  private log(msg: string): void {
    if (this.verbose) {
      process.stderr.write(`[jetkvm-proxy] ${msg}\n`);
    }
  }

  get connectHost(): string {
    return this.bind === "0.0.0.0" || this.bind === "::" ? "127.0.0.1" : this.bind;
  }

  get port(): number {
    return this.actualPort;
  }

  get accessToken(): string {
    return this.token;
  }

  get viewerUrl(): string {
    const base = `http://${this.connectHost}:${this.actualPort}/`;
    return this.token ? `${base}?token=${this.token}` : base;
  }

  getHealth(): ProxyHealth {
    return {
      ok: true,
      host: this.baseUrl,
      url: this.viewerUrl,
      port: this.actualPort,
      pid: process.pid,
      connected: Boolean(this.session?.isConnected()),
      ...(this.lastError ? { error: this.lastError } : {}),
      video: this.cachedVideoState,
      viewers: this.viewers.size,
      controlMode: this.controlMode,
      agentActivity: this.agentActivity,
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
    };
  }

  async start(): Promise<ProxyRegistryEntry> {
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;

    await this.connectUpstream();

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.httpServer = server;

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    server.on("upgrade", (req, socket, head) => {
      const parsed = new URL(req.url ?? "/", `http://${this.connectHost}`);
      if (parsed.pathname !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!this.isAuthorized(req, parsed)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleViewerWs(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.bind, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to resolve listening port for proxy server");
    }
    this.actualPort = addr.port;

    const entry: ProxyRegistryEntry = {
      pid: process.pid,
      port: this.actualPort,
      bind: this.bind,
      token: this.token,
      host: this.baseUrl,
      url: this.viewerUrl,
      startedAt: this.startedAt,
    };

    if (this.shouldWriteRegistry) {
      const regPath = proxyRegistryPath(this.baseUrl);
      fs.writeFileSync(regPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
    }

    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => {
        if (this.viewers.size > 0) {
          this.lastActivityAt = Date.now();
          return;
        }
        if (Date.now() - this.lastActivityAt >= this.idleTimeoutMs) {
          this.log(`idle timeout (${this.idleTimeoutMs}ms) reached, shutting down`);
          void this.stop();
        }
      }, Math.min(10_000, Math.max(1000, Math.floor(this.idleTimeoutMs / 4))));
      this.idleTimer.unref?.();
    }

    this.log(`listening on ${this.viewerUrl}`);
    return entry;
  }

  waitUntilStopped(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.shutdownWaiters.push(resolve);
    });
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    for (const ws of this.viewers) {
      try {
        ws.close(1001, "proxy stopping");
      } catch {
        // ignore
      }
    }
    this.viewers.clear();

    try {
      this.wss?.close();
    } catch {
      // ignore
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
      });
      this.httpServer = null;
    }

    await this.closeUpstream();

    if (this.shouldWriteRegistry) {
      const regPath = proxyRegistryPath(this.baseUrl);
      try {
        const raw = fs.readFileSync(regPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<ProxyRegistryEntry>;
        if (parsed.pid === process.pid) {
          fs.unlinkSync(regPath);
        }
      } catch {
        // Ignore if already removed or overwritten.
      }
    }

    for (const resolve of this.shutdownWaiters) {
      resolve();
    }
    this.shutdownWaiters = [];
  }

  private async connectUpstream(): Promise<void> {
    const session = await this.sessionFactory({
      baseUrl: this.baseUrl,
      password: this.password,
      video: true,
      timeoutMs: this.connectTimeoutMs,
      verbose: this.verbose,
      persistent: true,
    });
    this.session = session;
    this.lastError = undefined;
    this.currentSps = null;
    this.currentPps = null;
    this.currentCodec = null;
    this.currentAvccBase64 = null;
    this.latestKeyframeFrame = null;
    this.latestKeyframeAt = 0;

    this.unsubVideo = session.onVideoFrame((au) => this.handleUpstreamVideo(au));
    this.unsubDisconnect = session.onDisconnect((reason) => {
      this.log(`upstream disconnected: ${reason}`);
      this.lastError = reason;
      this.broadcastStatus();
      this.scheduleReconnect();
    });

    try {
      this.cachedVideoState = await session.rpc<VideoState>("getVideoState", undefined, 5000);
    } catch {
      // Non-fatal if device is still bringing up video state.
    }

    session.requestKeyframe();
    this.broadcastStatus();
  }

  private async closeUpstream(): Promise<void> {
    this.unsubVideo?.();
    this.unsubVideo = null;
    this.unsubDisconnect?.();
    this.unsubDisconnect = null;
    const s = this.session;
    this.session = null;
    if (s) {
      await s.close().catch(() => {});
    }
  }

  private scheduleReconnect(attempt = 1): void {
    if (this.stopping || this.reconnecting) return;
    this.reconnecting = true;
    const delayMs = Math.min(8000, 1000 * Math.pow(2, Math.min(attempt - 1, 3)));
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping) {
        this.reconnecting = false;
        return;
      }
      await this.closeUpstream();
      try {
        this.log(`reconnecting upstream (attempt ${attempt})...`);
        await this.connectUpstream();
        this.reconnecting = false;
        this.log("upstream reconnected");
      } catch (err) {
        this.reconnecting = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.log(`reconnect attempt ${attempt} failed: ${this.lastError}`);
        this.broadcastStatus();
        this.scheduleReconnect(attempt + 1);
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private refreshVideoStateAsync(): void {
    if (this.refreshingVideoState || !this.session?.isConnected()) return;
    this.refreshingVideoState = true;
    void this.session
      .rpc<VideoState>("getVideoState", undefined, 5000)
      .then((vs) => {
        if (vs && typeof vs === "object") {
          this.cachedVideoState = vs;
          this.broadcastStatus();
        }
      })
      .catch(() => {})
      .finally(() => {
        this.refreshingVideoState = false;
      });
  }

  private handleUpstreamVideo(au: H264AccessUnit): void {
    const spsChanged = !this.currentSps || !this.currentSps.equals(au.sps);
    const ppsChanged = !this.currentPps || !this.currentPps.equals(au.pps);

    if (spsChanged || ppsChanged) {
      try {
        const avcc = buildAvcc(au.sps, au.pps);
        this.currentSps = Buffer.from(au.sps);
        this.currentPps = Buffer.from(au.pps);
        this.currentCodec = avcc.codec;
        this.currentAvccBase64 = avcc.description.toString("base64");
        if (!this.cachedVideoState?.ready) {
          this.refreshVideoStateAsync();
        }
        const cfgPayload = JSON.stringify({
          type: "config",
          codec: this.currentCodec,
          avcc: this.currentAvccBase64,
          width: this.cachedVideoState?.width ?? 0,
          height: this.cachedVideoState?.height ?? 0,
        });
        for (const ws of this.viewers) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(cfgPayload);
          }
        }
      } catch (err) {
        this.log(`failed to build avcC: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else if (!this.cachedVideoState?.ready) {
      this.refreshVideoStateAsync();
    }

    const sample = nalsToAvccSample(au.nals);
    const tsMs = (Date.now() - this.startedAt) >>> 0;
    const frameBuf = encodeVideoWsFrame(au.isKeyframe, tsMs, sample);

    if (au.isKeyframe) {
      this.latestKeyframeFrame = frameBuf;
      this.latestKeyframeAt = Date.now();
    }

    for (const ws of this.viewers) {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_VIEWER_BUFFER_BYTES) {
        ws.send(frameBuf);
      }
    }
  }

  private requestKeyframeThrottled(): void {
    const now = Date.now();
    if (now - this.lastPliAt < PLI_MIN_INTERVAL_MS) return;
    this.lastPliAt = now;
    this.session?.requestKeyframe();
  }

  private broadcastStatus(): void {
    const payload = JSON.stringify({
      type: "status",
      connected: Boolean(this.session?.isConnected()),
      error: this.lastError ?? null,
      video: this.cachedVideoState,
      viewers: this.viewers.size,
      controlMode: this.controlMode,
      agentActivity: this.agentActivity,
    });
    for (const ws of this.viewers) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  private handleViewerWs(ws: WebSocket): void {
    this.lastActivityAt = Date.now();
    this.viewers.add(ws);
    this.broadcastStatus();

    if (this.currentCodec && this.currentAvccBase64) {
      ws.send(
        JSON.stringify({
          type: "config",
          codec: this.currentCodec,
          avcc: this.currentAvccBase64,
          width: this.cachedVideoState?.width ?? 0,
          height: this.cachedVideoState?.height ?? 0,
        }),
      );
      if (this.latestKeyframeFrame && Date.now() - this.latestKeyframeAt < 3000) {
        ws.send(this.latestKeyframeFrame);
      }
    }
    this.requestKeyframeThrottled();

    ws.on("message", (raw) => {
      this.lastActivityAt = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      void this.handleViewerCommand(msg);
    });

    ws.on("close", () => {
      this.viewers.delete(ws);
      if (this.viewers.size === 0 && this.controlMode === "user") {
        // Release stuck keys if the controlling human closed the last viewer tab.
        try {
          this.session?.sendKeyboardReport(0, []);
        } catch {
          // ignore
        }
        this.controlMode = "agent";
      }
      this.broadcastStatus();
    });
  }

  private async handleViewerCommand(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? "");
    if (type === "pli") {
      this.requestKeyframeThrottled();
      return;
    }
    if (type === "setControlMode") {
      const next = msg.mode === "user" ? "user" : "agent";
      if (this.controlMode === "user" && next === "agent") {
        try {
          this.session?.sendKeyboardReport(0, []);
        } catch {
          // ignore
        }
      }
      this.controlMode = next;
      this.broadcastStatus();
      return;
    }

    if (this.controlMode !== "user" || !this.session?.isConnected()) {
      return;
    }

    try {
      if (type === "keyState") {
        const mod = Number(msg.modifier ?? 0);
        const keys = Array.isArray(msg.keys) ? msg.keys.map((k) => Number(k)) : [];
        this.session.sendKeyboardReport(mod, keys);
      } else if (type === "pointer") {
        this.session.sendPointer(Number(msg.xAbs ?? 0), Number(msg.yAbs ?? 0), Number(msg.buttons ?? 0));
      } else if (type === "wheel") {
        await this.session.rpc("wheelReport", { wheelY: Math.round(Number(msg.wheelY ?? 0)), wheelX: 0 }, 3000);
      } else if (type === "combo" && Array.isArray(msg.combos)) {
        const layout = await this.resolveLayout();
        const steps = combosToMacroSteps(
          msg.combos.map((c) => String(c)),
          layout,
          50,
        );
        await this.session.sendMacro(steps, false, 15_000);
      } else if (type === "paste" && typeof msg.text === "string" && msg.text.length > 0) {
        const layout = await this.resolveLayout();
        const steps = textToMacroSteps(msg.text, layout, 20);
        await this.session.sendMacro(steps, true, 30_000);
      }
    } catch (err) {
      this.log(`viewer command "${type}" error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async resolveLayout() {
    try {
      const devLayout = await this.session?.rpc<string>("getKeyboardLayout", undefined, 3000);
      return normalizeLayout(devLayout);
    } catch {
      return normalizeLayout("en-US");
    }
  }

  private isAuthorized(req: IncomingMessage, parsedUrl: URL): boolean {
    if (!this.token) return true;
    const auth = req.headers.authorization;
    if (auth && auth.startsWith("Bearer ")) {
      if (safeTokenEquals(this.token, auth.slice("Bearer ".length).trim())) {
        return true;
      }
    }
    const qToken = parsedUrl.searchParams.get("token");
    if (qToken && safeTokenEquals(this.token, qToken)) {
      return true;
    }
    return false;
  }

  private withCommandLock<T>(activity: string, fn: (session: ProxyUpstreamSession) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (!this.session || !this.session.isConnected()) {
        throw new Error("Upstream JetKVM session is disconnected (reconnecting...)");
      }
      this.lastActivityAt = Date.now();
      this.agentActivity = activity;
      this.broadcastStatus();
      try {
        return await fn(this.session);
      } finally {
        this.agentActivity = null;
        this.lastActivityAt = Date.now();
        this.broadcastStatus();
      }
    };
    const next = this.commandChain.then(run, run);
    this.commandChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private assertAgentControl(force?: boolean): void {
    if (this.controlMode === "user" && !force) {
      const err = new Error(
        'Human currently has control in the live viewer. Click "Return to Agent" in the viewer to resume CLI input.',
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = new URL(req.url ?? "/", `http://${this.connectHost}`);
    const pathname = parsed.pathname;

    if (!this.isAuthorized(req, parsed)) {
      sendJson(res, 401, { error: "Unauthorized (missing or invalid proxy token)" });
      return;
    }

    this.lastActivityAt = Date.now();

    try {
      if (req.method === "GET" && pathname === "/") {
        const html = renderViewerHtml({
          host: this.baseUrl,
          token: this.token,
          initialControlMode: this.controlMode,
        });
        const buf = Buffer.from(html, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": buf.length,
          "Cache-Control": "no-store",
        });
        res.end(buf);
        return;
      }

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, this.getHealth());
        return;
      }

      if (req.method === "POST" && pathname === "/api/shutdown") {
        sendJson(res, 200, { ok: true, stopping: true });
        setImmediate(() => {
          void this.stop();
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/control") {
        const body = await readJsonBody<{ mode?: string }>(req);
        const mode: ControlMode = body.mode === "user" ? "user" : "agent";
        if (this.controlMode === "user" && mode === "agent") {
          try {
            this.session?.sendKeyboardReport(0, []);
          } catch {
            // ignore
          }
        }
        this.controlMode = mode;
        this.broadcastStatus();
        sendJson(res, 200, { ok: true, controlMode: this.controlMode });
        return;
      }

      if ((req.method === "POST" && pathname === "/api/snap") || (req.method === "GET" && pathname === "/api/snap.png")) {
        const body = req.method === "POST" ? await readJsonBody<{ fresh?: boolean; timeoutMs?: number }>(req) : {};
        const result = await this.withCommandLock("snap", async (session) => {
          const vs = await session.rpc<VideoState>("getVideoState", undefined, 5000);
          this.cachedVideoState = vs;
          if (!vs?.ready) {
            throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
          }
          const annexB = await session.captureKeyframe(Math.min(body.timeoutMs ?? 12_000, 30_000), Boolean(body.fresh));
          return decodeAnnexBToPngBuffer(annexB, vs.width, vs.height);
        });
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": result.png.length,
          "Cache-Control": "no-store",
          "X-Width": String(result.width),
          "X-Height": String(result.height),
        });
        res.end(result.png);
        return;
      }

      if (req.method === "POST" && pathname === "/api/wait") {
        const body = await readJsonBody<{ waitMs?: number; intervalMs?: number; threshold?: number }>(req);
        const waitMs = body.waitMs ?? 60_000;
        const intervalMs = body.intervalMs ?? 1000;
        const threshold = body.threshold ?? 0.01;
        const result = await this.withCommandLock("wait", async (session) => {
          const vs = await session.rpc<VideoState>("getVideoState", undefined, 5000);
          this.cachedVideoState = vs;
          if (!vs?.ready) {
            throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
          }
          const baseFrame = await session.captureKeyframe(10_000, false);
          const baseThumb = await decodeAnnexBToThumb(baseFrame, vs.width, vs.height);
          const deadline = Date.now() + waitMs;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, intervalMs));
            const nextFrame = await session.captureKeyframe(10_000, true);
            const nextThumb = await decodeAnnexBToThumb(nextFrame, vs.width, vs.height);
            const diff = thumbDiffFraction(baseThumb, nextThumb);
            if (diff > threshold) {
              const decoded = await decodeAnnexBToPngBuffer(nextFrame, vs.width, vs.height);
              return { ...decoded, diff };
            }
          }
          throw new Error(`Screen did not change by >${threshold} within ${waitMs}ms`);
        });
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": result.png.length,
          "Cache-Control": "no-store",
          "X-Width": String(result.width),
          "X-Height": String(result.height),
          "X-Diff": result.diff.toFixed(4),
        });
        res.end(result.png);
        return;
      }

      if (req.method === "POST" && pathname === "/api/rpc") {
        const body = await readJsonBody<{
          method?: string;
          params?: Record<string, unknown>;
          timeoutMs?: number;
          force?: boolean;
        }>(req);
        if (!body.method) {
          sendJson(res, 400, { error: "Missing RPC method" });
          return;
        }
        if (body.method === "wheelReport" || body.method === "keyboardReport" || body.method === "absMouseReport") {
          this.assertAgentControl(body.force);
        }
        const result = await this.withCommandLock(`rpc:${body.method}`, async (session) => {
          const r = await session.rpc(body.method!, body.params, body.timeoutMs ?? 10_000);
          if (body.method === "getVideoState" && r && typeof r === "object") {
            this.cachedVideoState = r as VideoState;
          }
          return r;
        });
        sendJson(res, 200, { result });
        return;
      }

      if (req.method === "POST" && pathname === "/api/macro") {
        const body = await readJsonBody<{
          steps?: MacroStep[];
          isPaste?: boolean;
          timeoutMs?: number;
          label?: string;
          force?: boolean;
        }>(req);
        this.assertAgentControl(body.force);
        if (!Array.isArray(body.steps)) {
          sendJson(res, 400, { error: "Missing macro steps" });
          return;
        }
        await this.withCommandLock(body.label || (body.isPaste ? "type" : "key"), async (session) => {
          await session.sendMacro(body.steps!, Boolean(body.isPaste), body.timeoutMs ?? 30_000);
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/pointer") {
        const body = await readJsonBody<{
          actions?: Array<{ xAbs: number; yAbs: number; buttons: number; delayMs?: number }>;
          force?: boolean;
        }>(req);
        this.assertAgentControl(body.force);
        if (!Array.isArray(body.actions)) {
          sendJson(res, 400, { error: "Missing pointer actions" });
          return;
        }
        await this.withCommandLock("mouse", async (session) => {
          for (const act of body.actions!) {
            session.sendPointer(act.xAbs, act.yAbs, act.buttons);
            if (act.delayMs && act.delayMs > 0) {
              await new Promise((r) => setTimeout(r, act.delayMs));
            }
          }
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      const code = e.statusCode ?? 500;
      sendJson(res, code, { error: e.message || String(err) });
    }
  }
}

export class ProxyClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(entry: Pick<ProxyRegistryEntry, "port" | "bind" | "token">) {
    const connectHost = entry.bind === "0.0.0.0" || entry.bind === "::" ? "127.0.0.1" : entry.bind;
    this.baseUrl = `http://${connectHost}:${entry.port}`;
    this.token = entry.token;
  }

  private headers(contentType?: string): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.token) {
      h.Authorization = `Bearer ${this.token}`;
    }
    if (contentType) {
      h["Content-Type"] = contentType;
    }
    return h;
  }

  async health(timeoutMs = 1500): Promise<ProxyHealth> {
    const res = await fetch(`${this.baseUrl}/api/health`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Proxy health failed (${res.status})`);
    }
    return (await res.json()) as ProxyHealth;
  }

  async shutdown(timeoutMs = 5000): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/shutdown`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Proxy shutdown failed (${res.status}): ${body}`);
    }
  }

  async setControlMode(mode: ControlMode, timeoutMs = 5000): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/control`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify({ mode }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `Proxy control mode failed (${res.status})`);
    }
  }

  async rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    const res = await fetch(`${this.baseUrl}/api/rpc`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify({ method, params, timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 5000),
    });
    const data = (await res.json().catch(() => ({}))) as { result?: T; error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `Proxy RPC "${method}" failed (${res.status})`);
    }
    return data.result as T;
  }

  async snap(opts?: { fresh?: boolean; timeoutMs?: number }): Promise<{ png: Buffer; width: number; height: number }> {
    const timeoutMs = opts?.timeoutMs ?? 15_000;
    const res = await fetch(`${this.baseUrl}/api/snap`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify({ fresh: Boolean(opts?.fresh), timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 5000),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Proxy snap failed (${res.status})`);
    }
    const png = Buffer.from(await res.arrayBuffer());
    return {
      png,
      width: Number(res.headers.get("x-width") ?? 0),
      height: Number(res.headers.get("x-height") ?? 0),
    };
  }

  async wait(opts: {
    waitMs: number;
    intervalMs: number;
    threshold: number;
  }): Promise<{ png: Buffer; width: number; height: number; diff: string }> {
    const res = await fetch(`${this.baseUrl}/api/wait`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify(opts),
      signal: AbortSignal.timeout(opts.waitMs + 20_000),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Proxy wait failed (${res.status})`);
    }
    const png = Buffer.from(await res.arrayBuffer());
    return {
      png,
      width: Number(res.headers.get("x-width") ?? 0),
      height: Number(res.headers.get("x-height") ?? 0),
      diff: res.headers.get("x-diff") ?? "0",
    };
  }

  async sendMacro(steps: MacroStep[], isPaste: boolean, timeoutMs = 30_000, label?: string): Promise<void> {
    const chunkMs = steps.reduce((acc, s) => acc + s.delayMs, 0);
    const waitMs = Math.max(timeoutMs, chunkMs + 10_000);
    const res = await fetch(`${this.baseUrl}/api/macro`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify({ steps, isPaste, timeoutMs: waitMs, label }),
      signal: AbortSignal.timeout(waitMs + 5000),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Proxy macro failed (${res.status})`);
    }
  }

  async sendPointerActions(
    actions: Array<{ xAbs: number; yAbs: number; buttons: number; delayMs?: number }>,
    timeoutMs = 10_000,
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/pointer`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify({ actions }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Proxy pointer failed (${res.status})`);
    }
  }
}

/**
 * Look up a running local multiplexing proxy for baseUrl.
 * Verifies process liveness and /api/health; cleans up stale registry files automatically.
 */
export async function discoverRunningProxy(baseUrl: string): Promise<{ entry: ProxyRegistryEntry; client: ProxyClient } | null> {
  const regPath = proxyRegistryPath(baseUrl);
  if (!fs.existsSync(regPath)) return null;

  let entry: ProxyRegistryEntry;
  try {
    entry = JSON.parse(fs.readFileSync(regPath, "utf8")) as ProxyRegistryEntry;
    if (!entry.pid || !entry.port) {
      throw new Error("incomplete registry");
    }
  } catch {
    try {
      fs.unlinkSync(regPath);
    } catch {
      // ignore
    }
    return null;
  }

  if (!isPidAlive(entry.pid)) {
    try {
      fs.unlinkSync(regPath);
    } catch {
      // ignore
    }
    return null;
  }

  const client = new ProxyClient(entry);
  try {
    await client.health(1000);
    return { entry, client };
  } catch {
    if (!isPidAlive(entry.pid)) {
      try {
        fs.unlinkSync(regPath);
      } catch {
        // ignore
      }
    }
    return null;
  }
}
