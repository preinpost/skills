import dgram from "node:dgram";
import dns from "node:dns/promises";
import os from "node:os";
import {
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCRtpTransceiver,
  RTCSessionDescription,
  useH264,
} from "werift";
import WebSocket from "ws";
import {
  HIDRPC_HANDSHAKE,
  HIDRPC_MACRO_STATE,
  MAX_MACRO_STEPS,
  MacroStep,
  encodeHandshake,
  encodeKeyboardReport,
  encodeMacroReport,
  encodePointerReport,
} from "./hid.js";
import { acquireDeviceLock } from "./lock.js";
import { H264AccessUnit, H264Depacketizer } from "./video.js";

export interface SessionOptions {
  baseUrl: string;
  password?: string;
  video?: boolean;
  timeoutMs?: number;
  verbose?: boolean;
  persistent?: boolean;
}

export interface VideoState {
  ready: boolean;
  error?: string;
  width: number;
  height: number;
  fps: number;
  streaming?: number;
}

export function normalizeBaseUrl(raw: string): string {
  let u = raw.trim();
  if (!/^https?:\/\//i.test(u)) {
    u = "http://" + u;
  }
  return u.replace(/\/+$/, "");
}

/**
 * Determine local IPv4 addresses including VPN/Tailscale (tun/utun) interfaces,
 * putting the OS-routed outbound IP for baseUrl first so werift includes it in ICE.
 */
async function discoverLocalHostAddresses(baseUrl: string): Promise<string[]> {
  const found: string[] = [];
  try {
    const parsed = new URL(baseUrl);
    const { address: remoteIp } = await dns.lookup(parsed.hostname, { family: 4 });
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const routedIp = await new Promise<string | null>((resolve) => {
      const sock = dgram.createSocket("udp4");
      sock.once("error", () => {
        sock.close();
        resolve(null);
      });
      sock.connect(port, remoteIp, () => {
        const addr = sock.address().address;
        sock.close();
        resolve(addr || null);
      });
    });
    if (routedIp && routedIp !== "0.0.0.0" && !routedIp.startsWith("127.")) {
      found.push(routedIp);
    }
  } catch {
    // Fall back to interface scan below.
  }

  for (const [nic, addrs] of Object.entries(os.networkInterfaces())) {
    if (!addrs) continue;
    // Include tun/utun/tailscale/wg interfaces that werift excludes by default.
    if (/^(utun|tun|tailscale|wg)/i.test(nic)) {
      for (const a of addrs) {
        if (a.family === "IPv4" && !a.internal && !found.includes(a.address)) {
          found.push(a.address);
        }
      }
    }
  }
  return found;
}

export async function fetchDeviceStatus(baseUrl: string, timeoutMs = 5000): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/device/status`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`GET /device/status failed: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function loginLocal(baseUrl: string, password: string, timeoutMs = 15_000): Promise<string> {
  const res = await fetch(`${baseUrl}/auth/login-local`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: baseUrl,
    },
    body: JSON.stringify({ password }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const body = (await res.text()).trim();
    throw new Error(`login failed (${res.status}): ${body || res.statusText}`);
  }
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") ?? "").split(/,(?=[^;]+=)/);
  for (const raw of setCookies) {
    const first = raw.split(";", 1)[0].trim();
    if (first.startsWith("authToken=")) {
      return first;
    }
  }
  throw new Error("login succeeded but no authToken cookie was returned");
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class JetKvmSession {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private rpcDc: ReturnType<RTCPeerConnection["createDataChannel"]> | null = null;
  private hidDc: ReturnType<RTCPeerConnection["createDataChannel"]> | null = null;
  private videoTransceiver: RTCRtpTransceiver | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private videoSsrc = 0;

  private rpcId = 1;
  private pendingRpcs = new Map<number, PendingRpc>();
  private hidHandshakeWaiter: (() => void) | null = null;
  private hidHandshakeDone = false;
  private macroDoneWaiter: (() => void) | null = null;
  private frameWaiters = new Set<(frame: Buffer) => void>();
  private videoListeners = new Set<(au: H264AccessUnit) => void>();
  private disconnectListeners = new Set<(reason: string) => void>();
  private disconnectNotified = false;
  private latestFrame: Buffer | null = null;
  private latestFrameAt = 0;
  private lastLossPliAt = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private depacketizer = new H264Depacketizer(() => {
    const now = Date.now();
    if (now - this.lastLossPliAt >= 250) {
      this.lastLossPliAt = now;
      this.requestKeyframe();
    }
  });
  private releaseLock: (() => void) | null = null;
  private closed = false;
  private verbose = false;
  private baseUrl: string;

  private constructor(baseUrl: string, verbose: boolean) {
    this.baseUrl = baseUrl;
    this.verbose = verbose;
  }

  private log(msg: string): void {
    if (this.verbose) {
      process.stderr.write(`[jetkvm] ${msg}\n`);
    }
  }

  static async connect(opts: SessionOptions): Promise<JetKvmSession> {
    const baseUrl = normalizeBaseUrl(opts.baseUrl);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    const releaseLock = await acquireDeviceLock(baseUrl, timeoutMs, { persistent: Boolean(opts.persistent) });

    let lastErr: unknown;
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out connecting to ${baseUrl}`);
        }
        const session = new JetKvmSession(baseUrl, Boolean(opts.verbose));
        session.releaseLock = releaseLock;
        try {
          await session.open(opts.password ?? "", Boolean(opts.video), remaining);
          return session;
        } catch (err) {
          lastErr = err;
          await session.closeInternal(false);
          const msg = err instanceof Error ? err.message : String(err);
          // Do not retry auth failures or explicit HTTP rejections.
          if (/401|403|unauthorized|Invalid password|origin required/i.test(msg) || attempt === 2) {
            throw err;
          }
          if (opts.verbose) {
            process.stderr.write(`[jetkvm] attempt ${attempt} failed (${msg}), retrying...\n`);
          }
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      throw lastErr;
    } catch (err) {
      releaseLock();
      throw err;
    }
  }

  private async open(password: string, wantVideo: boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(100, deadline - Date.now());

    const headers: Record<string, string> = {
      Origin: this.baseUrl,
    };
    if (password) {
      headers.Cookie = await loginLocal(this.baseUrl, password, remaining());
    }

    const wsUrl = this.baseUrl.replace(/^http/i, "ws") + "/webrtc/signaling/client";
    this.log(`dialing ${wsUrl}`);

    const pendingRemoteCandidates: Array<{ candidate: string; sdpMid?: string; sdpMLineIndex?: number }> = [];
    let remoteDescriptionSet = false;
    let resolveMetadata!: (version: string) => void;
    let rejectMetadata!: (err: Error) => void;
    const metadataPromise = new Promise<string>((res, rej) => {
      resolveMetadata = res;
      rejectMetadata = rej;
    });
    metadataPromise.catch(() => {});

    let resolveAnswer!: (sdp: string) => void;
    let rejectAnswer!: (err: Error) => void;
    const answerPromise = new Promise<string>((res, rej) => {
      resolveAnswer = res;
      rejectAnswer = rej;
    });
    answerPromise.catch(() => {});

    const ws = new WebSocket(wsUrl, { headers, handshakeTimeout: Math.min(remaining(), 15_000) });
    this.ws = ws;

    // Attach message handler BEFORE open so early frames (device-metadata) are never missed.
    ws.on("message", (raw: WebSocket.RawData) => {
      const text = raw.toString("utf8");
      if (text === "pong") return;
      let msg: { type?: string; data?: unknown; error?: string };
      try {
        msg = JSON.parse(text) as { type?: string; data?: unknown; error?: string };
      } catch {
        return;
      }
      if (msg.error) {
        const err = new Error(`signaling error: ${msg.error}`);
        rejectMetadata(err);
        rejectAnswer(err);
        return;
      }
      if (msg.type === "device-metadata") {
        const ver =
          typeof msg.data === "object" && msg.data !== null && "deviceVersion" in msg.data
            ? String((msg.data as { deviceVersion: unknown }).deviceVersion)
            : "unknown";
        this.log(`device-metadata: version ${ver}`);
        resolveMetadata(ver);
      } else if (msg.type === "answer" && typeof msg.data === "string") {
        try {
          const decoded = JSON.parse(Buffer.from(msg.data, "base64").toString("utf8")) as { sdp: string };
          resolveAnswer(decoded.sdp);
        } catch (err) {
          rejectAnswer(err instanceof Error ? err : new Error(String(err)));
        }
      } else if (msg.type === "new-ice-candidate" && typeof msg.data === "object" && msg.data !== null) {
        const cand = msg.data as { candidate?: string; sdpMid?: string; sdpMLineIndex?: number };
        if (cand.candidate) {
          if (remoteDescriptionSet && this.pc) {
            void this.pc
              .addIceCandidate(
                new RTCIceCandidate({
                  candidate: cand.candidate,
                  sdpMid: cand.sdpMid,
                  sdpMLineIndex: cand.sdpMLineIndex,
                }),
              )
              .catch(() => {});
          } else {
            pendingRemoteCandidates.push({
              candidate: cand.candidate,
              sdpMid: cand.sdpMid,
              sdpMLineIndex: cand.sdpMLineIndex,
            });
          }
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      ws.once("open", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      ws.once("unexpected-response", (_req, res) => {
        if (settled) return;
        settled = true;
        if (res.statusCode === 401) {
          reject(new Error("signaling 401 unauthorized (provide password via JKVM_PASSWORD_FILE or request_secret)"));
        } else if (res.statusCode === 403) {
          reject(new Error("signaling 403 forbidden (Origin rejected by device)"));
        } else {
          reject(new Error(`signaling WebSocket rejected with HTTP ${res.statusCode}`));
        }
      });
      ws.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });

    ws.once("close", (code, reason) => {
      const msg = `signaling websocket closed (${code} ${reason.toString("utf8")})`;
      const err = new Error(msg);
      rejectMetadata(err);
      rejectAnswer(err);
      this.notifyDisconnect(msg);
    });

    await this.withTimeout(metadataPromise, remaining(), "waiting for device-metadata");

    const extraHosts = await discoverLocalHostAddresses(this.baseUrl);
    if (extraHosts.length > 0) {
      this.log(`additional ICE host addresses: ${extraHosts.join(", ")}`);
    }

    const pc = new RTCPeerConnection({
      iceServers: [],
      iceAdditionalHostAddresses: extraHosts.length > 0 ? extraHosts : undefined,
      iceUseIpv6: false,
      codecs: {
        video: [useH264()],
      },
    });
    this.pc = pc;

    pc.iceConnectionStateChange.subscribe((state) => {
      this.log(`ICE state: ${state}`);
      if (state === "failed" || state === "closed") {
        this.notifyDisconnect(`ICE state: ${state}`);
      }
    });
    pc.connectionStateChange.subscribe((state) => {
      this.log(`peer state: ${state}`);
      if (state === "failed" || state === "closed") {
        this.notifyDisconnect(`peer state: ${state}`);
      }
    });

    if (wantVideo) {
      const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
      this.videoTransceiver = transceiver;
      transceiver.onTrack.subscribe((track) => {
        this.videoTrack = track;
        this.log(`video track received (codec=${track.codec?.mimeType ?? "unknown"})`);
        track.onReceiveRtp.subscribe((rtp) => {
          if (!this.videoSsrc && rtp.header.ssrc) {
            this.videoSsrc = rtp.header.ssrc;
          }
          const au = this.depacketizer.pushPacketUnit(rtp.payload, rtp.header.marker, rtp.header.sequenceNumber);
          if (au) {
            for (const listener of this.videoListeners) {
              try {
                listener(au);
              } catch {
                // Isolate listener errors from video pipeline.
              }
            }
            if (au.isKeyframe) {
              this.latestFrame = au.annexB;
              this.latestFrameAt = Date.now();
              if (this.frameWaiters.size > 0) {
                const waiters = [...this.frameWaiters];
                this.frameWaiters.clear();
                for (const cb of waiters) {
                  cb(au.annexB);
                }
              }
            }
          }
        });
      });
    }

    const rpcDc = pc.createDataChannel("rpc", { ordered: true });
    const hidDc = pc.createDataChannel("hidrpc", { ordered: true });
    this.rpcDc = rpcDc;
    this.hidDc = hidDc;

    const rpcOpen = new Promise<void>((resolve) => {
      if (rpcDc.readyState === "open") resolve();
      else rpcDc.onopen = () => resolve();
    });
    const hidOpen = new Promise<void>((resolve) => {
      if (hidDc.readyState === "open") resolve();
      else hidDc.onopen = () => resolve();
    });

    rpcDc.onmessage = (ev) => this.handleRpcMessage(ev.data);
    hidDc.onmessage = (ev) => this.handleHidMessage(ev.data);

    const pendingLocalCandidates: Array<{ candidate: string; sdpMid: string; sdpMLineIndex: number }> = [];
    let offerSent = false;

    const sendLocalCandidate = (c: { candidate: string; sdpMid: string; sdpMLineIndex: number }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "new-ice-candidate", data: c }));
      }
    };

    pc.onIceCandidate.subscribe((cand) => {
      if (!cand || !cand.candidate) return;
      const item = {
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? "0",
        sdpMLineIndex: cand.sdpMLineIndex ?? 0,
      };
      this.log(`local candidate: ${item.candidate}`);
      if (offerSent) {
        sendLocalCandidate(item);
      } else {
        pendingLocalCandidates.push(item);
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const localSdp = pc.localDescription?.sdp ?? offer.sdp;
    const encodedOffer = Buffer.from(JSON.stringify({ type: "offer", sdp: localSdp }), "utf8").toString("base64");
    ws.send(JSON.stringify({ type: "offer", data: { sd: encodedOffer } }));
    offerSent = true;
    for (const c of pendingLocalCandidates) {
      sendLocalCandidate(c);
    }
    pendingLocalCandidates.length = 0;

    const answerSdp = await this.withTimeout(answerPromise, remaining(), "waiting for WebRTC answer");
    // RFC 8841: SCTP role follows DTLS role (a=setup:active on remote => local is DTLS/SCTP server).
    // werift defaults RTCSctpTransport.isServer to ICE role, which deadlocks against esp-webrtc (JetKVM Mini).
    if (pc.sctpTransport) {
      const remoteIsDtlsClient = /\ba=setup:active\b/.test(answerSdp);
      Object.defineProperty(pc.sctpTransport, "isServer", {
        get: () => remoteIsDtlsClient,
        configurable: true,
      });
    }
    await pc.setRemoteDescription(new RTCSessionDescription(answerSdp, "answer"));
    remoteDescriptionSet = true;
    this.log("remote answer applied");

    for (const c of pendingRemoteCandidates) {
      await pc
        .addIceCandidate(
          new RTCIceCandidate({
            candidate: c.candidate,
            sdpMid: c.sdpMid,
            sdpMLineIndex: c.sdpMLineIndex,
          }),
        )
        .catch(() => {});
    }

    await this.withTimeout(Promise.all([rpcOpen, hidOpen]), remaining(), "waiting for rpc/hidrpc data channels");
    await this.performHidHandshake(remaining());
    // Keep signaling WebSocket alive during persistent sessions.
    this.keepaliveTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send("ping");
        } catch {
          // ignore
        }
      }
    }, 15_000);
    this.keepaliveTimer.unref?.();
    this.log("connected and hidrpc handshake complete");
  }

  private handleRpcMessage(data: string | Buffer): void {
    const text = typeof data === "string" ? data : data.toString("utf8");
    let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    try {
      msg = JSON.parse(text) as { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const pending = this.pendingRpcs.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(`RPC error (${msg.error.code ?? "?"}): ${msg.error.message ?? "unknown"}`));
        } else {
          pending.resolve(msg.result);
        }
      }
    }
  }

  private handleHidMessage(data: string | Buffer): void {
    const buf = typeof data === "string" ? Buffer.from(data, "binary") : Buffer.from(data);
    if (buf.length === 0) return;
    const type = buf[0];
    if (type === HIDRPC_HANDSHAKE) {
      this.hidHandshakeDone = true;
      if (this.hidHandshakeWaiter) {
        const cb = this.hidHandshakeWaiter;
        this.hidHandshakeWaiter = null;
        cb();
      }
    } else if (type === HIDRPC_MACRO_STATE && buf.length >= 2) {
      const running = buf[1];
      if (running === 0 && this.macroDoneWaiter) {
        const cb = this.macroDoneWaiter;
        this.macroDoneWaiter = null;
        cb();
      }
    }
  }

  private async performHidHandshake(timeoutMs: number): Promise<void> {
    if (this.hidHandshakeDone) return;
    const hidDc = this.hidDc;
    if (!hidDc) throw new Error("hidrpc channel not open");

    const pkt = encodeHandshake();
    await this.withTimeout(
      new Promise<void>((resolve) => {
        this.hidHandshakeWaiter = resolve;
        const send = () => {
          if (!this.hidHandshakeDone && hidDc.readyState === "open") {
            hidDc.send(pkt);
          }
        };
        send();
        const interval = setInterval(() => {
          if (this.hidHandshakeDone) {
            clearInterval(interval);
          } else {
            send();
          }
        }, 150);
        const orig = resolve;
        this.hidHandshakeWaiter = () => {
          clearInterval(interval);
          orig();
        };
      }),
      Math.min(timeoutMs, 8000),
      "hidrpc handshake",
    );
  }

  async rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    if (!this.rpcDc || this.rpcDc.readyState !== "open") {
      throw new Error("rpc data channel is not open");
    }
    const id = this.rpcId++;
    const payload = JSON.stringify(
      params !== undefined ? { jsonrpc: "2.0", method, params, id } : { jsonrpc: "2.0", method, id },
    );

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingRpcs.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.rpcDc!.send(payload);
    });
  }

  async sendMacro(steps: MacroStep[], isPaste: boolean, timeoutMs = 30_000): Promise<void> {
    if (!this.hidDc || this.hidDc.readyState !== "open") {
      throw new Error("hidrpc channel is not open");
    }
    for (let i = 0; i < steps.length; i += MAX_MACRO_STEPS) {
      const chunk = steps.slice(i, i + MAX_MACRO_STEPS);
      const chunkDurationMs = chunk.reduce((acc, s) => acc + s.delayMs, 0);
      const waitMs = Math.max(timeoutMs, chunkDurationMs + 5000);
      const done = new Promise<void>((resolve) => {
        this.macroDoneWaiter = resolve;
      });
      this.hidDc.send(encodeMacroReport(chunk, isPaste));
      await this.withTimeout(done, waitMs, "waiting for keyboard macro completion");
    }
  }

  sendPointer(xAbs: number, yAbs: number, buttons: number): void {
    if (!this.hidDc || this.hidDc.readyState !== "open") {
      throw new Error("hidrpc channel is not open");
    }
    this.hidDc.send(encodePointerReport(xAbs, yAbs, buttons));
  }

  sendKeyboardReport(modifier: number, keys: number[]): void {
    if (!this.hidDc || this.hidDc.readyState !== "open") {
      throw new Error("hidrpc channel is not open");
    }
    this.hidDc.send(encodeKeyboardReport(modifier, keys));
  }

  onVideoFrame(listener: (au: H264AccessUnit) => void): () => void {
    this.videoListeners.add(listener);
    return () => {
      this.videoListeners.delete(listener);
    };
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  isConnected(): boolean {
    return (
      !this.closed &&
      !this.disconnectNotified &&
      this.rpcDc?.readyState === "open" &&
      this.hidDc?.readyState === "open"
    );
  }

  requestKeyframe(): void {
    if (!this.videoTransceiver || this.closed) return;
    const ssrc = this.videoSsrc || this.videoTrack?.ssrc || 1;
    void this.videoTransceiver.receiver.sendRtcpPLI(ssrc).catch(() => {});
  }

  private notifyDisconnect(reason: string): void {
    if (this.closed || this.disconnectNotified) return;
    this.disconnectNotified = true;
    for (const listener of this.disconnectListeners) {
      try {
        listener(reason);
      } catch {
        // ignore
      }
    }
  }

  async captureKeyframe(timeoutMs = 12_000, fresh = false): Promise<Buffer> {
    if (!this.videoTransceiver) {
      throw new Error("session was not opened with video enabled");
    }
    if (!fresh && this.latestFrame && Date.now() - this.latestFrameAt < 400) {
      return this.latestFrame;
    }

    let waiterRef: ((frame: Buffer) => void) | null = null;
    const framePromise = new Promise<Buffer>((resolve) => {
      waiterRef = resolve;
      this.frameWaiters.add(resolve);
    });

    this.requestKeyframe();
    const pliTimer = setInterval(() => this.requestKeyframe(), 300);
    try {
      return await this.withTimeout(framePromise, timeoutMs, "waiting for H.264 keyframe (check HDMI signal)");
    } finally {
      clearInterval(pliTimer);
      if (waiterRef) {
        this.frameWaiters.delete(waiterRef);
      }
    }
  }

  private withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out (${ms}ms): ${label}`)), ms);
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });
  }

  private async closeInternal(releaseLock: boolean): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.frameWaiters.clear();
    this.videoListeners.clear();
    this.disconnectListeners.clear();

    for (const [, p] of this.pendingRpcs) {
      clearTimeout(p.timer);
      p.reject(new Error("session closed"));
    }
    this.pendingRpcs.clear();

    try {
      this.rpcDc?.close();
    } catch {
      // ignore
    }
    try {
      this.hidDc?.close();
    } catch {
      // ignore
    }
    try {
      await this.pc?.close();
    } catch {
      // ignore
    }
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    if (releaseLock && this.releaseLock) {
      const rel = this.releaseLock;
      this.releaseLock = null;
      rel();
    }
  }

  async close(): Promise<void> {
    await this.closeInternal(true);
  }
}
