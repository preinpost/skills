import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  KeyboardLedState,
  MAX_MACRO_STEPS,
  MacroStep,
  combosToMacroSteps,
  normalizeLayout,
  splitUtf8ByByteLimit,
  textToMacroSteps,
} from "./hid.js";
import { hostHash, normalizeLockKey } from "./lock.js";
import {
  JetKvmSession,
  SessionOptions,
  VideoState,
  currentVideoState,
  estimateTypeTextMs,
  normalizeBaseUrl,
} from "./session.js";
import {
  H264AccessUnit,
  H264Recorder,
  H264RecorderStats,
  ScreenSettleTracker,
  buildAvcc,
  decodeAnnexBToPngBuffer,
  decodeAnnexBToThumb,
  nalsToAvccSample,
  resolveCropRect,
  thumbDiffFraction,
} from "./video.js";
import { renderViewerHtml } from "./viewer.js";

export type ControlMode = "agent" | "user";

export interface ProxyRegistryEntry {
  pid: number;
  port: number;
  bind: string;
  /** Part of the viewer URL. */
  token: string;
  /**
   * Also allows what affects this computer (recording to a file, shutdown). It is only in the registry file,
   * and absent with noToken.
   */
  adminToken?: string;
  host: string;
  url: string;
  startedAt: number;
  deviceId?: string;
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
  recording: boolean;
  /** null while the device has not reported its keyboard LEDs. */
  capsLock: boolean | null;
}

export interface RelativeMouseAction {
  dx: number;
  dy: number;
  buttons?: number;
  delayMs?: number;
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
  sendTypeText?(text: string, opts?: { paste?: boolean; delayMs?: number; timeoutMs?: number }): Promise<void>;
  cancelMacro?(): void;
  sendRelativeMouse?(dx: number, dy: number, buttons?: number): void;
  sendWheelHid?(deltaY: number, deltaX?: number): void;
  getLedState?(timeoutMs?: number): Promise<KeyboardLedState>;
  getCachedLedState?(): KeyboardLedState | null;
  onLedState?(listener: (state: KeyboardLedState) => void): () => void;
  getAuthCookie?(): string | undefined;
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
  /** Stable device ID; the proxy is then also registered (and by default locked) as `device:<id>`. */
  deviceId?: string;
  lockKey?: string;
  /** Extra attempts for the first upstream connection (default 2). */
  initialConnectRetries?: number;
  sessionFactory?: (opts: SessionOptions) => Promise<ProxyUpstreamSession>;
}

const MAX_VIEWER_BUFFER_BYTES = 2 * 1024 * 1024;
const PLI_MIN_INTERVAL_MS = 200;
const MAX_BODY_BYTES = 1024 * 1024;
/** How much of an oversized body is read and dropped so that the client can finish sending and see the 413. */
const MAX_DISCARD_BYTES = 64 * 1024 * 1024;
/** Macros up to this many steps go in one request, so no other command can land in the middle. */
const MAX_ATOMIC_MACRO_STEPS = 4096;
const TYPE_TEXT_RUN_BYTES = 60 * 1024;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Ends a recording whose client did not set a limit and never came back to stop it. */
const DEFAULT_MAX_RECORDING_MS = 10 * 60_000;
/** Requests that write files or end the process on this computer: the viewer token is not enough. */
const ADMIN_ROUTES = new Set(["/api/record/start", "/api/record/stop", "/api/shutdown"]);
/** RPC methods that only read state and so stay available while a human has control. */
const READ_ONLY_RPC = /^(get|list|check)[A-Z]/;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

const isWildcard = (bind: string): boolean => bind === "0.0.0.0" || bind === "::";

/** The address to reach a proxy at from this computer, as written in a URL. */
function connectHostOf(bind: string): string {
  const host = isWildcard(bind) ? "127.0.0.1" : bind;
  return net.isIPv6(host) ? `[${host}]` : host;
}

/** A host name or address as URLs spell it, or null if it cannot be in one. */
function canonicalHost(host: string): string | null {
  try {
    return new URL(`http://${net.isIPv6(host) ? `[${host}]` : host}`).hostname;
  } catch {
    return null;
  }
}

/** Registry file for a base URL or a `device:<id>` key. */
export function proxyRegistryPath(baseUrlOrKey: string): string {
  const key = normalizeLockKey(baseUrlOrKey);
  const hash = hostHash(key.startsWith("device:") ? key : normalizeBaseUrl(baseUrlOrKey));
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

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tooLarge = () => httpError(413, `Payload Too Large (limit ${maxBytes} bytes)`);
    let chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total <= maxBytes) {
        chunks.push(chunk);
        return;
      }
      chunks = [];
      if (total > MAX_DISCARD_BYTES) {
        // The 413 response closes the connection.
        req.pause();
        reject(tooLarge());
      }
    });
    req.on("end", () => {
      if (total > maxBytes) {
        reject(tooLarge());
        return;
      }
      if (chunks.length === 0) {
        resolve({} as T);
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // Reported below.
      }
      if (isJsonObject(body)) resolve(body as T);
      else reject(httpError(400, "Invalid JSON body (expected an object)"));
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
    ...(status === 413 ? { Connection: "close" } : {}),
  });
  res.end(data);
}

/** Send mouse actions in order. If `check` stops them midway, let go of a button that is still held. */
async function runMouseActions<T extends { buttons?: number; delayMs?: number }>(
  actions: T[],
  check: () => void,
  send: (act: T) => void,
  release: (last: T) => void,
): Promise<void> {
  let last: T | null = null;
  for (const act of actions) {
    try {
      check();
    } catch (err) {
      if (last?.buttons) release(last);
      throw err;
    }
    send(act);
    last = act;
    if (act.delayMs && act.delayMs > 0) await sleep(act.delayMs);
  }
}

export class JetKvmProxyServer {
  private readonly baseUrl: string;
  private readonly password: string;
  private readonly bind: string;
  private readonly requestedPort: number;
  private readonly idleTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly token: string;
  private readonly adminToken: string;
  private readonly verbose: boolean;
  private readonly shouldWriteRegistry: boolean;
  private readonly deviceId: string | undefined;
  private readonly lockKey: string | undefined;
  private readonly initialConnectRetries: number;
  private readonly sessionFactory: (opts: SessionOptions) => Promise<ProxyUpstreamSession>;

  private session: ProxyUpstreamSession | null = null;
  private unsubVideo: (() => void) | null = null;
  private unsubDisconnect: (() => void) | null = null;
  private unsubLed: (() => void) | null = null;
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
  private lockActivity: string | null = null;
  private activeWaits = 0;
  /** Changes whenever queued or multi-request input must not continue (cancel, human takeover). */
  private inputEpoch = 0;
  private ledState: KeyboardLedState | null = null;
  private recorder: H264Recorder | null = null;
  private recordTimer: NodeJS.Timeout | null = null;
  private recordError: string | null = null;
  /** Result of a recording that reached its time limit, for a client that still comes to stop it. */
  private endedRecording: Awaited<ReturnType<H264Recorder["close"]>> | null = null;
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
    this.adminToken = opts.noToken ? "" : randomBytes(16).toString("hex");
    this.controlMode = opts.initialControlMode ?? "agent";
    this.verbose = Boolean(opts.verbose);
    this.shouldWriteRegistry = opts.writeRegistry ?? true;
    this.deviceId = opts.deviceId;
    this.lockKey = opts.lockKey ?? (opts.deviceId ? `device:${opts.deviceId}` : undefined);
    this.initialConnectRetries = Math.max(0, opts.initialConnectRetries ?? 2);
    this.sessionFactory =
      opts.sessionFactory ?? ((sOpts) => JetKvmSession.connect(sOpts));
  }

  private log(msg: string): void {
    if (this.verbose) {
      process.stderr.write(`[jetkvm-proxy] ${msg}\n`);
    }
  }

  get connectHost(): string {
    return connectHostOf(this.bind);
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

  private get agentActivity(): string | null {
    return this.lockActivity ?? (this.activeWaits > 0 ? "wait" : null);
  }

  private get registryPaths(): string[] {
    const paths = [proxyRegistryPath(this.baseUrl)];
    if (this.deviceId) paths.push(proxyRegistryPath(`device:${this.deviceId}`));
    return paths;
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
      recording: this.recorder !== null,
      capsLock: this.ledState?.capsLock ?? null,
    };
  }

  async start(): Promise<ProxyRegistryEntry> {
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;

    await this.connectInitial();

    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.httpServer = server;

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      const refuse = (status: string) => {
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
      };
      if (!this.isTrustedSource(req)) {
        refuse("403 Forbidden");
        return;
      }
      const parsed = this.parseRequestUrl(req);
      if (!parsed) {
        refuse("400 Bad Request");
        return;
      }
      if (parsed.pathname !== "/ws") {
        refuse("404 Not Found");
        return;
      }
      if (!this.isAuthorized(req, parsed)) {
        refuse("401 Unauthorized");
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
      ...(this.adminToken ? { adminToken: this.adminToken } : {}),
      host: this.baseUrl,
      url: this.viewerUrl,
      startedAt: this.startedAt,
      ...(this.deviceId ? { deviceId: this.deviceId } : {}),
    };

    if (this.shouldWriteRegistry) {
      for (const regPath of this.registryPaths) {
        // Created anew, because the mode does not apply to a file that is left over.
        fs.rmSync(regPath, { force: true });
        fs.writeFileSync(regPath, JSON.stringify(entry) + "\n", { mode: 0o600, flag: "wx" });
      }
    }

    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => {
        if (this.viewers.size > 0 || this.agentActivity !== null || this.recorder) {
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

    const httpClosed = new Promise<void>((resolve) => {
      if (this.httpServer) this.httpServer.close(() => resolve());
      else resolve();
    });
    this.httpServer = null;

    // Closing the upstream first fails requests in flight, which the HTTP server would otherwise wait for.
    await this.closeUpstream();
    await httpClosed;
    await this.takeRecorder()?.close();

    if (this.shouldWriteRegistry) {
      for (const regPath of this.registryPaths) {
        try {
          const raw = fs.readFileSync(regPath, "utf8");
          const parsed = JSON.parse(raw) as Partial<ProxyRegistryEntry>;
          if (parsed.pid === process.pid && parsed.port === this.actualPort) {
            fs.unlinkSync(regPath);
          }
        } catch {
          // Ignore if already removed or overwritten.
        }
      }
    }

    for (const resolve of this.shutdownWaiters) {
      resolve();
    }
    this.shutdownWaiters = [];
  }

  private async connectInitial(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.connectUpstream();
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A rejected login does not get better, and repeating it can trigger the device's rate limit.
        const permanent = /\b40[13]\b|unauthorized|Invalid password|origin required/i.test(msg);
        if (permanent || this.stopping || attempt >= this.initialConnectRetries) throw err;
        this.log(`initial connection failed (${msg}), retrying...`);
        await sleep(500 * 2 ** attempt);
        if (this.stopping) throw err;
      }
    }
    if (this.stopping) throw new Error("Proxy was stopped while connecting");
  }

  private async connectUpstream(): Promise<void> {
    const session = await this.sessionFactory({
      baseUrl: this.baseUrl,
      password: this.password,
      video: true,
      timeoutMs: this.connectTimeoutMs,
      verbose: this.verbose,
      persistent: true,
      ...(this.lockKey ? { lockKey: this.lockKey } : {}),
    });
    if (this.stopping) {
      await session.close().catch(() => {});
      return;
    }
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
    this.ledState = session.getCachedLedState?.() ?? null;
    this.unsubLed = session.onLedState?.((state) => this.applyLedState(state)) ?? null;
    if (!this.ledState) {
      session
        .getLedState?.(5000)
        .then((state) => {
          if (this.session === session && !this.ledState) this.applyLedState(state);
        })
        .catch(() => {});
    }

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
    this.unsubLed?.();
    this.unsubLed = null;
    this.ledState = null;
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
        if (this.stopping) return;
        // A session lost again before this point could not schedule its own reconnect.
        if (!this.session?.isConnected()) throw new Error("upstream was lost again while reconnecting");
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

  private applyLedState(state: KeyboardLedState): void {
    this.ledState = state;
    const payload = JSON.stringify({ type: "led", ...state });
    for (const ws of this.viewers) {
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    }
  }

  /** End the current recording, if any. The caller closes it. */
  private takeRecorder(): H264Recorder | null {
    if (this.recordTimer) clearTimeout(this.recordTimer);
    this.recordTimer = null;
    const recorder = this.recorder;
    this.recorder = null;
    return recorder;
  }

  private startRecorder(outPath: string, maxDurationMs: number): void {
    this.recorder = new H264Recorder(outPath);
    this.recordError = null;
    this.endedRecording = null;
    this.recordTimer = setTimeout(() => {
      this.log(`recording reached its limit of ${maxDurationMs}ms`);
      this.takeRecorder()
        ?.close()
        .then((stats) => {
          this.endedRecording = stats;
        })
        .catch((err: unknown) => {
          this.recordError = `Recording stopped: ${err instanceof Error ? err.message : String(err)}`;
        });
    }, maxDurationMs);
    this.session?.requestKeyframe();
  }

  private recordUnit(au: H264AccessUnit): void {
    const recorder = this.recorder;
    if (!recorder) return;
    try {
      recorder.pushUnit(au);
    } catch (err) {
      this.takeRecorder();
      this.recordError = `Recording stopped: ${err instanceof Error ? err.message : String(err)}`;
      this.log(this.recordError);
      void recorder.close().catch(() => {});
    }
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
    this.recordUnit(au);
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
    ws.on("error", () => ws.terminate());
    this.broadcastStatus();
    if (this.ledState) {
      ws.send(JSON.stringify({ type: "led", ...this.ledState }));
    }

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
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!isJsonObject(msg)) {
        this.sendViewerError(ws, "Viewer messages must be JSON objects");
        return;
      }
      this.handleViewerCommand(ws, msg).catch((err: unknown) => {
        this.log(`viewer command failed: ${err instanceof Error ? err.message : String(err)}`);
      });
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

  private setControlMode(next: ControlMode): void {
    const prev = this.controlMode;
    this.controlMode = next;
    if (prev !== next) {
      try {
        if (next === "user") {
          this.cancelInput();
        } else {
          this.session?.sendKeyboardReport(0, []);
        }
      } catch (err) {
        // The upstream is gone, and its input with it.
        this.log(`control switch: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.broadcastStatus();
  }

  /** Stop running input, and make input that is queued or split over several requests fail. */
  private cancelInput(): void {
    this.inputEpoch++;
    this.session?.cancelMacro?.();
  }

  private sendViewerError(ws: WebSocket, message: string): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", message }));
  }

  private async handleViewerCommand(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const type = typeof msg.type === "string" ? msg.type : "";
    try {
      if (type === "pli") {
        this.requestKeyframeThrottled();
        return;
      }
      if (type === "setControlMode") {
        this.setControlMode(msg.mode === "user" ? "user" : "agent");
        return;
      }
      if (type === "cancelMacro") {
        this.cancelInput();
        return;
      }
      if (this.controlMode !== "user") return;

      if (type === "combo" && Array.isArray(msg.combos)) {
        const combos = msg.combos.map((c) => String(c));
        await this.sendViewerMacro("viewer:key", false, 15_000, (layout) => combosToMacroSteps(combos, layout, 50));
        return;
      }
      if (type === "paste" && typeof msg.text === "string" && msg.text.length > 0) {
        const text = msg.text;
        await this.sendViewerMacro("viewer:paste", true, 30_000, (layout) => textToMacroSteps(text, layout, 20));
        return;
      }

      if (!this.session?.isConnected()) return;
      if (type === "keyState") {
        const mod = Number(msg.modifier ?? 0);
        const keys = Array.isArray(msg.keys) ? msg.keys.map((k) => Number(k)) : [];
        this.session.sendKeyboardReport(mod, keys);
      } else if (type === "pointer") {
        this.session.sendPointer(Number(msg.xAbs ?? 0), Number(msg.yAbs ?? 0), Number(msg.buttons ?? 0));
      } else if (type === "wheel") {
        await this.session.rpc("wheelReport", { wheelY: Math.round(Number(msg.wheelY ?? 0)), wheelX: 0 }, 3000);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`viewer command "${type}" error: ${message}`);
      this.sendViewerError(ws, message);
    }
  }

  private async sendViewerMacro(
    activity: string,
    isPaste: boolean,
    timeoutMs: number,
    buildSteps: (layout: ReturnType<typeof normalizeLayout>) => MacroStep[],
  ): Promise<void> {
    const epoch = this.inputEpoch;
    await this.withCommandLock(activity, async (session) => {
      const steps = buildSteps(await this.resolveLayout());
      if (this.controlMode !== "user") throw new Error("Control was returned to the agent");
      this.assertEpoch(epoch);
      await session.sendMacro(steps, isPaste, timeoutMs);
    });
  }

  private async resolveLayout() {
    try {
      const devLayout = await this.session?.rpc<string>("getKeyboardLayout", undefined, 3000);
      return normalizeLayout(devLayout);
    } catch {
      return normalizeLayout("en-US");
    }
  }

  /** Whether `authority` (host and port) is an address of this proxy. */
  private isOwnAuthority(authority: string | undefined, req: IncomingMessage): boolean {
    if (!authority || !/^[\w.:[\]-]+$/.test(authority)) return false;
    let url: URL;
    try {
      url = new URL(`http://${authority}`);
    } catch {
      return false;
    }
    if (Number(url.port || 80) !== this.actualPort) return false;
    const hosts = ["127.0.0.1", "localhost", "::1", this.bind];
    // On all interfaces, also the address the client connected to. DNS rebinding cannot forge an IP address.
    if (isWildcard(this.bind)) hosts.push((req.socket.localAddress ?? "").replace(/^::ffff:/i, ""));
    return hosts.some((host) => canonicalHost(host) === url.hostname);
  }

  /** Refuse DNS rebinding (foreign Host) and requests from other web pages (foreign Origin), token or not. */
  private isTrustedSource(req: IncomingMessage): boolean {
    if (!this.isOwnAuthority(req.headers.host, req)) return false;
    const { origin } = req.headers;
    if (origin === undefined) return true;
    return origin.startsWith("http://") && this.isOwnAuthority(origin.slice("http://".length), req);
  }

  private isAdmin(req: IncomingMessage): boolean {
    const bearer = /^Bearer (.*)$/.exec(req.headers.authorization ?? "")?.[1].trim();
    return !this.adminToken || (bearer !== undefined && safeTokenEquals(this.adminToken, bearer));
  }

  private isAuthorized(req: IncomingMessage, parsedUrl: URL): boolean {
    if (!this.token || this.isAdmin(req)) return true;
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
      this.lockActivity = activity;
      this.broadcastStatus();
      try {
        return await fn(this.session);
      } finally {
        this.lockActivity = null;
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

  /** Call this while holding the command lock: a human can take control while a command waits for it. */
  private assertAgentControl(force?: boolean): void {
    if (this.controlMode === "user" && !force) {
      throw httpError(
        409,
        'Human currently has control in the live viewer. Click "Return to Agent" in the viewer to resume CLI input.',
      );
    }
  }

  private assertEpoch(epoch: number): void {
    if (epoch !== this.inputEpoch) {
      throw httpError(409, "Input was cancelled");
    }
  }

  /**
   * Run agent input under the command lock. `check` throws once the input may no longer continue; it runs
   * right before `fn` and should run again before each later step. Responds with the epoch that lets a client
   * continue the same input in another request.
   */
  private async handleAgentInput(
    res: ServerResponse,
    body: { force?: boolean; epoch?: number },
    activity: string,
    fn: (session: ProxyUpstreamSession, check: () => void) => Promise<void>,
  ): Promise<void> {
    const epoch = body.epoch ?? this.inputEpoch;
    await this.withCommandLock(activity, async (session) => {
      const check = () => {
        this.assertAgentControl(body.force);
        this.assertEpoch(epoch);
      };
      check();
      if (res.destroyed) throw new Error("Client disconnected before its input ran");
      await fn(session, check);
    });
    sendJson(res, 200, { ok: true, epoch });
  }

  private async waitForScreen(
    res: ServerResponse,
    body: { waitMs?: number; intervalMs?: number; threshold?: number; area?: string; settleMs?: number },
  ): Promise<{ png: Buffer; width: number; height: number; diff: number }> {
    const waitMs = body.waitMs ?? 60_000;
    const intervalMs = body.intervalMs ?? 1000;
    // A threshold of 0 means "any change".
    const threshold = Math.max(body.threshold ?? 0.01, Number.EPSILON);
    const settleMs = body.settleMs ?? 0;
    const area = body.area || undefined;

    const session = this.session;
    if (!session?.isConnected()) {
      throw new Error("Upstream JetKVM session is disconnected (reconnecting...)");
    }
    const vs = await session.rpc<VideoState>("getVideoState", undefined, 5000);
    this.cachedVideoState = vs;
    if (!vs?.ready) {
      throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
    }
    if (area) {
      try {
        resolveCropRect(area, vs.width, vs.height);
      } catch (err) {
        throw httpError(400, err instanceof Error ? err.message : String(err));
      }
    }
    const thumb = async (fresh: boolean) => {
      const frame = await session.captureKeyframe(10_000, fresh);
      return { frame, thumb: await decodeAnnexBToThumb(frame, vs.width, vs.height, area) };
    };

    const base = await thumb(false);
    const tracker = new ScreenSettleTracker({ threshold, settleMs });
    let prev: Buffer | null = null; // The previous frame, once the screen has changed.
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(intervalMs);
      if (this.stopping) throw new Error("Proxy is stopping");
      if (res.destroyed) throw new Error("Client disconnected");
      const next = await thumb(true);
      const diff = thumbDiffFraction(base.thumb, next.thumb);
      const step = prev ? thumbDiffFraction(prev, next.thumb) : diff;
      const { changed, settled } = tracker.update(step, Date.now());
      if (settled) {
        // The change may have been a new resolution.
        const now = await currentVideoState(session, vs);
        this.cachedVideoState = now;
        return { ...(await decodeAnnexBToPngBuffer(next.frame, now.width, now.height)), diff };
      }
      if (changed) prev = next.thumb;
    }
    throw new Error(
      prev
        ? `Screen changed but did not settle for ${settleMs}ms within ${waitMs}ms`
        : `Screen did not change by >=${threshold} within ${waitMs}ms`,
    );
  }

  /** null for a request target such as `//` that is not a valid URL. */
  private parseRequestUrl(req: IncomingMessage): URL | null {
    try {
      return new URL(req.url ?? "/", `http://${this.connectHost}`);
    } catch {
      return null;
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isTrustedSource(req)) {
      sendJson(res, 403, { error: "Forbidden (the Host or Origin header is not an address of this proxy)" });
      return;
    }
    const parsed = this.parseRequestUrl(req);
    if (!parsed) {
      sendJson(res, 400, { error: "Bad Request (invalid URL)" });
      return;
    }
    const pathname = parsed.pathname;

    if (!this.isAuthorized(req, parsed)) {
      sendJson(res, 401, { error: "Unauthorized (missing or invalid proxy token)" });
      return;
    }
    if (ADMIN_ROUTES.has(pathname) && !this.isAdmin(req)) {
      sendJson(res, 403, { error: "Forbidden (the viewer token does not allow this)" });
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
        this.setControlMode(body.mode === "user" ? "user" : "agent");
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
        const body = await readJsonBody<Parameters<typeof this.waitForScreen>[1]>(req);
        // Observing the screen does not take the command lock, so input and cancel stay available.
        this.activeWaits++;
        this.broadcastStatus();
        let result: Awaited<ReturnType<typeof this.waitForScreen>>;
        try {
          result = await this.waitForScreen(res, body);
        } finally {
          this.activeWaits--;
          this.lastActivityAt = Date.now();
          this.broadcastStatus();
        }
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
        const result = await this.withCommandLock(`rpc:${body.method}`, async (session) => {
          if (!READ_ONLY_RPC.test(body.method!)) this.assertAgentControl(body.force);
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
          epoch?: number;
        }>(req);
        if (!Array.isArray(body.steps)) {
          sendJson(res, 400, { error: "Missing macro steps" });
          return;
        }
        await this.handleAgentInput(res, body, body.label || (body.isPaste ? "type" : "key"), (session) =>
          session.sendMacro(body.steps!, Boolean(body.isPaste), body.timeoutMs ?? 30_000),
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/type-text") {
        const body = await readJsonBody<{
          text?: string;
          paste?: boolean;
          delayMs?: number;
          timeoutMs?: number;
          force?: boolean;
          epoch?: number;
        }>(req);
        if (typeof body.text !== "string") {
          sendJson(res, 400, { error: "Missing text" });
          return;
        }
        await this.handleAgentInput(res, body, "type", async (session) => {
          if (!session.sendTypeText) throw httpError(501, "Upstream session does not support TypeText");
          await session.sendTypeText(body.text!, {
            paste: body.paste,
            delayMs: body.delayMs,
            timeoutMs: body.timeoutMs,
          });
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/pointer") {
        const body = await readJsonBody<{
          actions?: Array<{ xAbs: number; yAbs: number; buttons: number; delayMs?: number }>;
          force?: boolean;
          epoch?: number;
        }>(req);
        if (!Array.isArray(body.actions)) {
          sendJson(res, 400, { error: "Missing pointer actions" });
          return;
        }
        await this.handleAgentInput(res, body, "mouse", (session, check) =>
          runMouseActions(
            body.actions!,
            check,
            (act) => session.sendPointer(act.xAbs, act.yAbs, act.buttons),
            (act) => session.sendPointer(act.xAbs, act.yAbs, 0),
          ),
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/rel-mouse") {
        const body = await readJsonBody<{ actions?: RelativeMouseAction[]; force?: boolean; epoch?: number }>(req);
        if (!Array.isArray(body.actions)) {
          sendJson(res, 400, { error: "Missing relative mouse actions" });
          return;
        }
        await this.handleAgentInput(res, body, "mouse", async (session, check) => {
          if (!session.sendRelativeMouse) throw httpError(501, "Upstream session does not support relative mouse");
          await runMouseActions(
            body.actions!,
            check,
            (act) => session.sendRelativeMouse!(act.dx, act.dy, act.buttons ?? 0),
            () => session.sendRelativeMouse!(0, 0, 0),
          );
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/wheel") {
        const body = await readJsonBody<{ deltaY?: number; deltaX?: number; force?: boolean; epoch?: number }>(req);
        const deltaY = body.deltaY ?? 0;
        const deltaX = body.deltaX ?? 0;
        if (!Number.isFinite(deltaY) || !Number.isFinite(deltaX)) {
          sendJson(res, 400, { error: "Wheel deltas must be numbers" });
          return;
        }
        await this.handleAgentInput(res, body, "wheel", async (session) => {
          if (session.sendWheelHid) {
            session.sendWheelHid(deltaY, deltaX);
          } else if (deltaX === 0) {
            await session.rpc("wheelReport", { wheelY: Math.round(deltaY), wheelX: 0 }, 5000);
          } else {
            throw httpError(501, "Upstream session does not support horizontal scrolling");
          }
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/cancel") {
        // Emergency stop: no command lock, and allowed in either control mode.
        this.cancelInput();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/api/led") {
        const session = this.session;
        if (!session?.isConnected()) {
          throw httpError(503, "Upstream JetKVM session is disconnected (reconnecting...)");
        }
        if (!session.getLedState) throw httpError(501, "Upstream session does not report keyboard LEDs");
        const state = await session.getLedState(5000);
        if (this.session === session) this.applyLedState(state);
        sendJson(res, 200, state);
        return;
      }

      if (req.method === "POST" && pathname === "/api/record/start") {
        const body = await readJsonBody<{ outPath?: string; maxDurationMs?: number }>(req);
        if (typeof body.outPath !== "string" || !body.outPath) {
          sendJson(res, 400, { error: "Missing outPath" });
          return;
        }
        const maxDurationMs = body.maxDurationMs ?? DEFAULT_MAX_RECORDING_MS;
        if (typeof maxDurationMs !== "number" || !(maxDurationMs > 0)) {
          throw httpError(400, "maxDurationMs must be a positive number");
        }
        if (this.recorder) throw httpError(409, "A recording is already in progress");
        const outPath = path.resolve(body.outPath);
        try {
          this.startRecorder(outPath, Math.min(maxDurationMs, MAX_TIMER_MS));
        } catch (err) {
          throw httpError(400, err instanceof Error ? err.message : String(err));
        }
        sendJson(res, 200, { ok: true, outPath });
        return;
      }

      if (req.method === "POST" && pathname === "/api/record/stop") {
        const stats = (await this.takeRecorder()?.close()) ?? this.endedRecording;
        this.endedRecording = null;
        if (!stats) throw httpError(409, this.recordError ?? "No recording is in progress");
        sendJson(res, 200, stats);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      const code = e.statusCode ?? 500;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, code, { error: e.message || String(err) });
    }
  }
}

export class ProxyClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(entry: Pick<ProxyRegistryEntry, "port" | "bind" | "token" | "adminToken">) {
    this.baseUrl = `http://${connectHostOf(entry.bind)}:${entry.port}`;
    this.token = entry.adminToken ?? entry.token;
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

  /** POST over node:http, because fetch gives up when response headers take more than 5 minutes. */
  private post(
    route: string,
    body: unknown,
    timeoutMs: number,
    label: string,
  ): Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      const req = http.request(
        `${this.baseUrl}${route}`,
        {
          method: "POST",
          agent: false,
          headers: { ...this.headers("application/json"), "Content-Length": payload.length },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            const data = Buffer.concat(chunks);
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              resolve({ headers: res.headers, body: data });
              return;
            }
            let error: string | undefined;
            try {
              error = (JSON.parse(data.toString("utf8")) as { error?: string }).error;
            } catch {
              // Not JSON; report the status.
            }
            reject(new Error(error ?? `Proxy ${label} failed (${status})`));
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(new Error(`Proxy ${label} timed out after ${timeoutMs}ms`)),
        Math.min(timeoutMs, MAX_TIMER_MS),
      );
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end(payload);
    });
  }

  private async postJson<T>(route: string, body: unknown, timeoutMs: number, label: string): Promise<T> {
    return JSON.parse((await this.post(route, body, timeoutMs, label)).body.toString("utf8")) as T;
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
    /** Watch only this part of the screen (a preset such as `top-left`, or `WxH+X+Y`). */
    area?: string;
    /** After the first change, wait until the screen has been still for this long. */
    settleMs?: number;
  }): Promise<{ png: Buffer; width: number; height: number; diff: string }> {
    const { headers, body } = await this.post("/api/wait", opts, opts.waitMs + 20_000, "wait");
    return {
      png: body,
      width: Number(headers["x-width"] ?? 0),
      height: Number(headers["x-height"] ?? 0),
      diff: String(headers["x-diff"] ?? "0"),
    };
  }

  /**
   * A very long macro is split over several requests. A cancel or human takeover in between ends it, but
   * other agent commands can run between two requests.
   */
  async sendMacro(steps: MacroStep[], isPaste: boolean, timeoutMs = 30_000, label?: string): Promise<void> {
    const size = steps.length > MAX_ATOMIC_MACRO_STEPS ? MAX_MACRO_STEPS : MAX_ATOMIC_MACRO_STEPS;
    let epoch: number | undefined;
    for (let i = 0; i === 0 || i < steps.length; i += size) {
      const chunk = steps.slice(i, i + size);
      const chunkMs = chunk.reduce((acc, s) => acc + s.delayMs, 0);
      const waitMs = Math.max(timeoutMs, chunkMs + 10_000);
      const body = { steps: chunk, isPaste, timeoutMs: waitMs, label, epoch };
      ({ epoch } = await this.postJson<{ epoch?: number }>("/api/macro", body, waitMs + 5000, "macro"));
    }
  }

  /** Type text with the device's own layout. `timeoutMs` is a minimum per 60 KiB of text. */
  async sendTypeText(
    text: string,
    opts: { paste?: boolean; delayMs?: number; timeoutMs?: number } = {},
  ): Promise<void> {
    // Normalized as the device does, so that a split cannot fall inside a CR LF or a composed character.
    const normalized = text.replace(/\r\n?/g, "\n").normalize("NFC");
    let epoch: number | undefined;
    for (const part of splitUtf8ByByteLimit(normalized, TYPE_TEXT_RUN_BYTES)) {
      const waitMs = Math.max(opts.timeoutMs ?? 30_000, estimateTypeTextMs(Buffer.byteLength(part), opts.delayMs));
      const body = { text: part, paste: opts.paste, delayMs: opts.delayMs, timeoutMs: opts.timeoutMs, epoch };
      ({ epoch } = await this.postJson<{ epoch?: number }>("/api/type-text", body, waitMs + 15_000, "type-text"));
    }
  }

  /** Stop running and queued input. */
  async cancelMacro(timeoutMs = 5000): Promise<void> {
    await this.post("/api/cancel", {}, timeoutMs, "cancel");
  }

  async sendRelativeMouseActions(actions: RelativeMouseAction[], timeoutMs = 10_000): Promise<void> {
    await this.post("/api/rel-mouse", { actions }, timeoutMs, "relative mouse");
  }

  async sendWheel(deltaY: number, deltaX = 0, timeoutMs = 10_000): Promise<void> {
    await this.post("/api/wheel", { deltaY, deltaX }, timeoutMs, "wheel");
  }

  async getLedState(timeoutMs = 10_000): Promise<KeyboardLedState> {
    const res = await fetch(`${this.baseUrl}/api/led`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as KeyboardLedState & { error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? `Proxy LED state failed (${res.status})`);
    }
    return data;
  }

  /**
   * Record raw H.264 to `outPath` (relative to this process), which must not exist. The proxy stops by itself
   * after `maxDurationMs` (default 10 minutes).
   */
  async startRecording(
    outPath: string,
    opts: { maxDurationMs?: number; timeoutMs?: number } = {},
  ): Promise<{ outPath: string }> {
    const body = { outPath: path.resolve(outPath), maxDurationMs: opts.maxDurationMs };
    return this.postJson("/api/record/start", body, opts.timeoutMs ?? 5000, "record start");
  }

  async stopRecording(timeoutMs = 10_000): Promise<H264RecorderStats & { outPath: string }> {
    return this.postJson("/api/record/stop", {}, timeoutMs, "record stop");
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
 * Look up a running local multiplexing proxy, first by deviceId (if given) and then by baseUrl.
 * Verifies process liveness and /api/health; cleans up stale registry files automatically.
 */
export async function discoverRunningProxy(
  baseUrl: string,
  deviceId?: string,
): Promise<{ entry: ProxyRegistryEntry; client: ProxyClient } | null> {
  if (!deviceId) return discoverProxyAt(proxyRegistryPath(baseUrl));
  const key = `device:${deviceId}`;
  const byDevice = await discoverProxyAt(proxyRegistryPath(key));
  if (byDevice) return byDevice;
  const byUrl = await discoverProxyAt(proxyRegistryPath(baseUrl));
  // The address may have moved to another device since that proxy started.
  const otherId = byUrl?.entry.deviceId;
  return otherId && normalizeLockKey(`device:${otherId}`) !== normalizeLockKey(key) ? null : byUrl;
}

async function discoverProxyAt(regPath: string): Promise<{ entry: ProxyRegistryEntry; client: ProxyClient } | null> {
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
