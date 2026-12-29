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
  HIDRPC_KEYBOARD_LED_STATE,
  HIDRPC_MACRO_STATE,
  KeyboardLedState,
  MAX_MACRO_STEPS,
  MacroStep,
  decodeKeyboardLedState,
  decodeMacroState,
  encodeCancelMacroReport,
  encodeHandshake,
  encodeKeyboardReport,
  encodeMacroReport,
  encodePointerReport,
  encodeRelativeMouseReport,
  encodeTypeTextMessages,
  encodeWheelReport,
} from "./hid.js";
import { acquireDeviceLock } from "./lock.js";
import { H264AccessUnit, H264Depacketizer, decodeAnnexBToLuma } from "./video.js";

export interface SessionOptions {
  baseUrl: string;
  password?: string;
  video?: boolean;
  timeoutMs?: number;
  verbose?: boolean;
  persistent?: boolean;
  /** Device lock key such as `device:<id>`; defaults to `baseUrl`. */
  lockKey?: string;
}

export interface VideoState {
  ready: boolean;
  error?: string;
  width: number;
  height: number;
  fps: number;
  streaming?: number;
}

/** The current video state, or `fallback` while the device has no usable one. */
export async function currentVideoState(
  client: { rpc<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> },
  fallback: VideoState,
  timeoutMs = 5000,
): Promise<VideoState> {
  const vs = await client.rpc<VideoState | null>("getVideoState", undefined, timeoutMs).catch(() => null);
  return vs?.ready && vs.width > 0 && vs.height > 0 ? vs : fallback;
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

/** The message of an error, with the reason that fetch() hides in `cause` ("fetch failed" alone says nothing). */
export function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause as { code?: unknown; message?: unknown; errors?: unknown } | null | undefined;
  if (typeof cause !== "object" || cause === null) return err.message;
  // When several addresses were tried, the cause is an AggregateError without a message.
  const first = Array.isArray(cause.errors) ? (cause.errors[0] as { message?: unknown } | undefined) : undefined;
  const detail = String(cause.message || first?.message || "");
  const code = cause.code === undefined ? "" : String(cause.code);
  const reason = !code || detail.includes(code) ? detail : [code, detail].filter(Boolean).join(": ");
  return !reason || err.message.includes(reason) ? err.message : `${err.message} (${reason})`;
}

// A proxy passes errors on as text, so these are recognized by their message.
const MACRO_WAIT_LABEL = "waiting for keyboard macro completion";
const KEYFRAME_WAIT_LABEL = "waiting for H.264 keyframe";

const isTimeoutOf = (err: unknown, label: string): boolean =>
  err instanceof Error && err.message.startsWith("timed out (") && err.message.includes(label);

/** The device did not confirm that a macro ended; its keys may have been typed all the same. */
export const isMacroTimeout = (err: unknown): boolean => isTimeoutOf(err, MACRO_WAIT_LABEL);

/** No keyframe arrived in time although the session is up. */
export const isCaptureTimeout = (err: unknown): boolean => isTimeoutOf(err, KEYFRAME_WAIT_LABEL);

/** The Mini adds up to about 10 ms to each step, and now and then its completion report gets lost. */
const MACRO_STEP_OVERHEAD_MS = 20;
const MACRO_MARGIN_MS = 5000;
const DEFAULT_MACRO_MARGIN_MS = 10_000;

/** How long to wait for one run of at most MAX_MACRO_STEPS. `timeoutMs` is a minimum. */
export function macroRunTimeoutMs(steps: MacroStep[], timeoutMs?: number): number {
  const typingMs = steps.reduce((acc, s) => acc + s.delayMs + MACRO_STEP_OVERHEAD_MS, 0);
  return timeoutMs === undefined ? typingMs + DEFAULT_MACRO_MARGIN_MS : Math.max(timeoutMs, typingMs + MACRO_MARGIN_MS);
}

/** The Mini drops un-pasted text that does not fit its 4 KiB ring, so each such run is a single message. */
const UNPASTED_RUN_BYTES = 4096;

/** Generous upper bound for the device to type `utf8Bytes` of text; a lost connection fails sooner. */
export function estimateTypeTextMs(utf8Bytes: number, delayMs = 20): number {
  return utf8Bytes * (Math.max(0, delayMs) * 4 + 20) + 10_000;
}

/** Convert a `getKeyboardLedState` result (bitmask, or boolean fields in snake_case or camelCase). */
export function normalizeLedState(value: unknown): KeyboardLedState {
  let raw: number | undefined;
  if (typeof value === "number") {
    raw = value;
  } else if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const fields: Array<[number, unknown]> = [
      [0x01, obj.numLock ?? obj.num_lock],
      [0x02, obj.capsLock ?? obj.caps_lock],
      [0x04, obj.scrollLock ?? obj.scroll_lock],
      [0x08, obj.compose],
      [0x10, obj.kana],
      [0x40, obj.shift],
    ];
    if (fields.some(([, v]) => typeof v === "boolean")) {
      raw = fields.reduce((acc, [bit, v]) => (v === true ? acc | bit : acc), 0);
    } else if (typeof obj.raw === "number") {
      raw = obj.raw;
    }
  }
  const state =
    raw === undefined || !Number.isInteger(raw)
      ? null
      : decodeKeyboardLedState(Buffer.from([HIDRPC_KEYBOARD_LED_STATE, raw & 0xff]));
  if (!state) throw new Error(`Unexpected keyboard LED state: ${JSON.stringify(value)}`);
  return state;
}

interface MacroWaiter {
  run: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface FrameWaiter {
  resolve: (frame: Buffer) => void;
  reject: (err: Error) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** How often held RTP packets are checked against the reorder window. */
const REORDER_FLUSH_MS = 50;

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
  private macroDoneWaiter: MacroWaiter | null = null;
  private macroRunCounter = 0;
  private ledState: KeyboardLedState | null = null;
  private ledListeners = new Set<(state: KeyboardLedState) => void>();
  private frameWaiters = new Set<FrameWaiter>();
  private videoListeners = new Set<(au: H264AccessUnit) => void>();
  private disconnectListeners = new Set<(reason: string) => void>();
  private disconnectNotified = false;
  private latestFrame: Buffer | null = null;
  private latestFrameAt = 0;
  private lastLossPliAt = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private reorderTimer: NodeJS.Timeout | null = null;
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
  private authCookie?: string;

  private constructor(baseUrl: string, verbose: boolean) {
    this.baseUrl = baseUrl;
    this.verbose = verbose;
  }

  private log(msg: string): void {
    if (this.verbose) {
      process.stderr.write(`[jetkvm] ${msg}\n`);
    }
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** The `authToken=...` cookie from login; undefined on a device without a password. */
  getAuthCookie(): string | undefined {
    return this.authCookie;
  }

  static async connect(opts: SessionOptions): Promise<JetKvmSession> {
    const baseUrl = normalizeBaseUrl(opts.baseUrl);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    const releaseLock = await acquireDeviceLock(opts.lockKey ?? baseUrl, timeoutMs, {
      persistent: Boolean(opts.persistent),
    });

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
          const msg = formatFetchError(err);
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
      this.authCookie = await loginLocal(this.baseUrl, password, remaining());
      headers.Cookie = this.authCookie;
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
      this.startReorderTimer();
      const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
      this.videoTransceiver = transceiver;
      transceiver.onTrack.subscribe((track) => {
        this.videoTrack = track;
        this.log(`video track received (codec=${track.codec?.mimeType ?? "unknown"})`);
        track.onReceiveRtp.subscribe((rtp) => {
          if (!this.videoSsrc && rtp.header.ssrc) {
            this.videoSsrc = rtp.header.ssrc;
          }
          this.emitUnits(
            this.depacketizer.pushRtpPacket(rtp.payload, rtp.header.marker, rtp.header.sequenceNumber),
          );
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
    rpcDc.onclose = () => this.notifyDisconnect("rpc data channel closed");
    hidDc.onclose = () => this.notifyDisconnect("hidrpc data channel closed");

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

  /** On a still screen, the packet that would push out the last held ones may never come. */
  private startReorderTimer(): void {
    this.reorderTimer = setInterval(() => this.emitUnits(this.depacketizer.flushExpired()), REORDER_FLUSH_MS);
    this.reorderTimer.unref?.();
  }

  private emitUnits(units: H264AccessUnit[]): void {
    for (const au of units) {
      for (const listener of this.videoListeners) {
        try {
          listener(au);
        } catch {
          // Isolate listener errors from video pipeline.
        }
      }
      if (!au.isKeyframe) continue;
      this.latestFrame = au.annexB;
      this.latestFrameAt = Date.now();
      const waiters = [...this.frameWaiters];
      this.frameWaiters.clear();
      for (const waiter of waiters) waiter.resolve(au.annexB);
    }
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
      // Older firmware does not echo the run ID (it sends 0, or no third byte at all).
      const state = decodeMacroState(buf) ?? { running: buf[1] !== 0, run: 0 };
      const waiter = this.macroDoneWaiter;
      if (!state.running && waiter && (state.run === waiter.run || state.run === 0)) {
        this.macroDoneWaiter = null;
        waiter.resolve();
      }
    } else if (type === HIDRPC_KEYBOARD_LED_STATE) {
      const state = decodeKeyboardLedState(buf);
      if (!state) return;
      this.ledState = state;
      for (const listener of this.ledListeners) {
        try {
          listener(state);
        } catch {
          // Isolate listener errors from the HID channel.
        }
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

  private sendHid(payload: Buffer): void {
    if (!this.hidDc || this.hidDc.readyState !== "open") {
      throw new Error("hidrpc channel is not open");
    }
    this.hidDc.send(payload);
  }

  /** Macro run IDs cycle through 1..255; 0 is what older firmware reports. */
  private nextRunId(): number {
    this.macroRunCounter = (this.macroRunCounter % 255) + 1;
    return this.macroRunCounter;
  }

  /**
   * Send every payload of one run, then wait until the device reports that run as stopped. Without a report in
   * time the run is cancelled, so that the next one does not collide with it.
   */
  private async sendRun(run: number, payloads: Buffer[], timeoutMs: number, label: string): Promise<void> {
    // The device replaces a running macro with a new one, so overlapping runs would lose input.
    if (this.macroDoneWaiter) throw new Error("another keyboard macro is still running");
    let waiter!: MacroWaiter;
    const done = new Promise<void>((resolve, reject) => {
      waiter = { run, resolve, reject };
    });
    this.macroDoneWaiter = waiter;
    try {
      for (const payload of payloads) this.sendHid(payload);
      await this.withTimeout(done, timeoutMs, label);
    } catch (err) {
      // Still waiting means that it timed out: a cancel, disconnect or close has already taken the waiter.
      if (this.macroDoneWaiter === waiter) {
        this.macroDoneWaiter = null;
        try {
          this.sendHid(encodeCancelMacroReport());
        } catch {
          // The channel is gone, and the macro with it.
        }
      }
      throw err;
    }
  }

  /**
   * A numeric `isPasteOrRun` is the run ID of the first chunk; a boolean picks the next free ID. `timeoutMs` is
   * a minimum per chunk; without it the limit follows from the length of the chunk.
   */
  async sendMacro(steps: MacroStep[], isPasteOrRun: boolean | number = true, timeoutMs?: number): Promise<void> {
    if (typeof isPasteOrRun === "number") {
      if (!Number.isInteger(isPasteOrRun) || isPasteOrRun < 1 || isPasteOrRun > 255) {
        throw new RangeError(`Invalid macro run ID ${isPasteOrRun} (use 1..255)`);
      }
      this.macroRunCounter = isPasteOrRun - 1;
    }
    for (let i = 0; i < steps.length; i += MAX_MACRO_STEPS) {
      const chunk = steps.slice(i, i + MAX_MACRO_STEPS);
      const run = this.nextRunId();
      await this.sendRun(run, [encodeMacroReport(chunk, run)], macroRunTimeoutMs(chunk, timeoutMs), MACRO_WAIT_LABEL);
    }
  }

  /** Type text with the device's own keyboard layout. `timeoutMs` is a minimum per run. */
  async sendTypeText(
    text: string,
    opts: { paste?: boolean; delayMs?: number; timeoutMs?: number } = {},
  ): Promise<void> {
    const paste = opts.paste ?? true;
    const runs = encodeTypeTextMessages(text, {
      paste,
      delayMs: opts.delayMs,
      run: this.nextRunId(),
      maxRunBytes: paste ? undefined : UNPASTED_RUN_BYTES,
    });
    for (const { run, payloads } of runs) {
      this.macroRunCounter = run;
      const bytes = payloads.reduce((acc, p) => acc + p.length, 0);
      const waitMs = Math.max(opts.timeoutMs ?? 30_000, estimateTypeTextMs(bytes, opts.delayMs));
      await this.sendRun(run, payloads, waitMs, "waiting for typed text completion");
    }
  }

  /** Stop the running macro or typed text. Its pending send rejects at once. */
  cancelMacro(): void {
    try {
      this.sendHid(encodeCancelMacroReport());
    } finally {
      this.macroDoneWaiter?.reject(new Error("keyboard macro was cancelled"));
      this.macroDoneWaiter = null;
    }
  }

  sendPointer(xAbs: number, yAbs: number, buttons: number): void {
    this.sendHid(encodePointerReport(xAbs, yAbs, buttons));
  }

  sendRelativeMouse(dx: number, dy: number, buttons = 0): void {
    this.sendHid(encodeRelativeMouseReport(dx, dy, buttons));
  }

  sendWheelHid(deltaY: number, deltaX = 0): void {
    this.sendHid(encodeWheelReport(deltaY, deltaX));
  }

  sendKeyboardReport(modifier: number, keys: number[]): void {
    this.sendHid(encodeKeyboardReport(modifier, keys));
  }

  /** The last LED state the device pushed. */
  getCachedLedState(): KeyboardLedState | null {
    return this.ledState;
  }

  async getLedState(timeoutMs = 5_000): Promise<KeyboardLedState> {
    if (this.ledState) return this.ledState;
    const state = normalizeLedState(await this.rpc("getKeyboardLedState", undefined, timeoutMs));
    // Not cached: only pushed states are known to stay current.
    return this.ledState ?? state;
  }

  onLedState(listener: (state: KeyboardLedState) => void): () => void {
    this.ledListeners.add(listener);
    return () => {
      this.ledListeners.delete(listener);
    };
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

  /** Also false while ICE has lost the device but has not given up yet, which isConnected() does not show. */
  private isPeerUp(): boolean {
    const down = (state: string | undefined) => state === "disconnected" || state === "failed" || state === "closed";
    return this.isConnected() && !down(this.pc?.iceConnectionState) && !down(this.pc?.connectionState);
  }

  requestKeyframe(): void {
    if (!this.videoTransceiver || this.closed) return;
    const ssrc = this.videoSsrc || this.videoTrack?.ssrc || 1;
    void this.videoTransceiver.receiver.sendRtcpPLI(ssrc).catch(() => {});
  }

  /** Fail everything that waits for the device, which can no longer answer. */
  private rejectPending(err: Error): void {
    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pendingRpcs.clear();
    this.macroDoneWaiter?.reject(err);
    this.macroDoneWaiter = null;
    for (const waiter of this.frameWaiters) waiter.reject(err);
    this.frameWaiters.clear();
  }

  private notifyDisconnect(reason: string): void {
    if (this.closed || this.disconnectNotified) return;
    this.disconnectNotified = true;
    this.rejectPending(new Error(`session disconnected: ${reason}`));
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

    if (this.closed || this.disconnectNotified) {
      throw new Error("session is disconnected");
    }

    let waiter!: FrameWaiter;
    const framePromise = new Promise<Buffer>((resolve, reject) => {
      waiter = { resolve, reject };
      this.frameWaiters.add(waiter);
    });

    this.requestKeyframe();
    const pliTimer = setInterval(() => this.requestKeyframe(), 300);
    try {
      return await this.withTimeout(framePromise, timeoutMs, `${KEYFRAME_WAIT_LABEL} (check HDMI signal)`);
    } catch (err) {
      if (isCaptureTimeout(err) && !this.isPeerUp()) {
        throw new Error("WebRTC session disconnected while waiting for keyframe");
      }
      throw err;
    } finally {
      clearInterval(pliTimer);
      this.frameWaiters.delete(waiter);
    }
  }

  /** Capture the screen as 8-bit luma at its display size. */
  async captureLuma(
    timeoutMs = 12_000,
    fresh = false,
  ): Promise<{ width: number; height: number; luma: Uint8Array }> {
    const vs = await this.rpc<VideoState>("getVideoState", undefined, Math.min(timeoutMs, 5000));
    if (!vs?.ready) {
      throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
    }
    return decodeAnnexBToLuma(await this.captureKeyframe(timeoutMs, fresh), vs.width, vs.height);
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
    if (this.reorderTimer) {
      clearInterval(this.reorderTimer);
      this.reorderTimer = null;
    }
    this.videoListeners.clear();
    this.disconnectListeners.clear();
    this.ledListeners.clear();
    this.rejectPending(new Error("session closed"));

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
