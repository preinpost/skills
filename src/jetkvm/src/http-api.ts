import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { expandHomePath } from "./profiles.js";
import { normalizeBaseUrl } from "./session.js";

/** JetKVM Mini rejects larger `POST /api/rpc` bodies. */
export const MINI_API_MAX_BODY_BYTES = 64 * 1024;
/** JSON-RPC error while a person has used the input devices in the last 5 seconds. */
export const ERR_PERSON_CONTROL = -32005;
/** JSON-RPC error when the role of the API token does not allow the method. */
export const ERR_TOKEN_ROLE = -32002;
/** A person can interrupt these midway, so running them again would repeat the input already typed. */
const NOT_REPEATABLE = new Set(["runKeyboardMacro"]);

const SCREENSHOT_MAX_W = 1280;
const SCREENSHOT_MAX_H = 720;
const SCREENSHOT_MIN_SIDE = 32;

/**
 * Resolve the API token: explicit value > JKVM_TOKEN > token file argument > JKVM_TOKEN_FILE.
 * Errors never include the token, nor the path (a token may have been passed there by mistake).
 */
export function readTokenFromEnv(cliToken?: string, tokenFile?: string): string | undefined {
  const clean = (value: string | undefined): string => (value ?? "").replace(/[\r\n]+$/, "");
  const direct = clean(cliToken) || clean(process.env.JKVM_TOKEN);
  if (direct) return direct;

  const file = tokenFile || process.env.JKVM_TOKEN_FILE;
  if (!file) return undefined;
  try {
    return clean(fs.readFileSync(expandHomePath(file), "utf8")) || undefined;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(`Could not read the API token file from ${tokenFile ? "tokenFile" : "JKVM_TOKEN_FILE"} (${code})`);
  }
}

export interface HttpApiClientOptions {
  /** Per HTTP attempt; time spent queued or backing off is not counted. Default 10000. */
  timeoutMs?: number;
  maxBodyBytes?: number;
  /** Retry while a person has control, except for keyboard macros, which may have run in part. Default true. */
  retryOnBusy?: boolean;
  maxBusyRetries?: number;
  busyRetryDelayMs?: number;
}

export class JetKvmRpcError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
    this.name = "JetKvmRpcError";
  }
}

interface RpcEnvelope {
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown } | null;
}

function parseEnvelope(text: string): RpcEnvelope | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export class JetKvmHttpApiClient {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #opts: Required<HttpApiClientOptions>;
  #queue: Promise<unknown> = Promise.resolve();
  #nextId = 1;

  constructor(baseUrl: string, token: string, opts: HttpApiClientOptions = {}) {
    // Checked here because fetch() would quote an invalid header value in its error.
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new Error("API token is empty or contains whitespace or non-ASCII characters");
    }
    this.#baseUrl = normalizeBaseUrl(baseUrl);
    this.#token = token;
    this.#opts = {
      timeoutMs: opts.timeoutMs ?? 10_000,
      maxBodyBytes: opts.maxBodyBytes ?? MINI_API_MAX_BODY_BYTES,
      retryOnBusy: opts.retryOnBusy ?? true,
      maxBusyRetries: opts.maxBusyRetries ?? 5,
      busyRetryDelayMs: opts.busyRetryDelayMs ?? 1200,
    };
  }

  /** Calls run strictly one at a time, in order: the Mini accepts a single request at once. */
  async rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const id = this.#nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", method, params, id });
    const bytes = Buffer.byteLength(body, "utf8");
    if (bytes > this.#opts.maxBodyBytes) {
      throw new Error(`RPC ${method} body is ${bytes} bytes, over the ${this.#opts.maxBodyBytes}-byte device limit`);
    }
    const run = this.#queue.then(() => this.#rpcWithRetry(method, body, timeoutMs ?? this.#opts.timeoutMs));
    this.#queue = run.catch(() => undefined);
    return (await run) as T;
  }

  async #rpcWithRetry(method: string, body: string, timeoutMs: number): Promise<unknown> {
    const repeatable = !NOT_REPEATABLE.has(method);
    const retries = this.#opts.retryOnBusy && repeatable ? this.#opts.maxBusyRetries : 0;
    for (let attempt = 0; ; attempt++) {
      const { res, data } = await this.#request(`RPC ${method}`, "/api/rpc", timeoutMs, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const envelope = parseEnvelope(data.toString("utf8"));
      const error = envelope?.error;
      if (error?.code === ERR_PERSON_CONTROL) {
        if (attempt < retries) {
          await sleep(this.#opts.busyRetryDelayMs);
          continue;
        }
        throw new JetKvmRpcError(
          `RPC ${method} was refused (${ERR_PERSON_CONTROL}) after ${attempt + 1} attempt(s): a person is using ` +
            "the keyboard or mouse. " +
            (repeatable
              ? "Try again once they have been idle for 5 seconds."
              : "Part of the input may have been typed, so check the screen before you send it again."),
          ERR_PERSON_CONTROL,
        );
      }
      if (error) {
        const detail =
          (error.data === undefined ? "" : ` (${JSON.stringify(error.data)})`) +
          (error.code === ERR_TOKEN_ROLE
            ? ". The role of the API token does not allow this call: `view` tokens read state and take screenshots, " +
              "`control` tokens also wake, mount media and switch the jiggler, and `admin` tokens also change " +
              "settings and storage. Use a token with a higher role, or no token but the device password (WebRTC)"
            : "");
        throw new JetKvmRpcError(
          this.#redact(`RPC ${method} failed (${error.code}): ${error.message ?? "unknown error"}${detail}`),
          error.code,
        );
      }
      if (!res.ok) throw this.#httpError(`RPC ${method}`, res, data);
      if (!envelope) throw new Error(`RPC ${method} returned a response that is not JSON-RPC`);
      return envelope.result;
    }
  }

  /**
   * `region` is in pixels of the full screenshot, which is smaller than the screen above 1280x720.
   * The device captures that part again from the source, so the JPEG can be larger than `w`x`h`.
   */
  async screenshot(
    opts: { region?: { x: number; y: number; w: number; h: number }; timeoutMs?: number } = {},
  ): Promise<{ jpeg: Buffer; contentType: string; warning?: string }> {
    const { region } = opts;
    let query = "";
    if (region) {
      const { x, y, w, h } = region;
      if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0) {
        throw new Error("Screenshot region must use integers with x >= 0 and y >= 0");
      }
      if (w < SCREENSHOT_MIN_SIDE || h < SCREENSHOT_MIN_SIDE) {
        throw new Error(`Screenshot region must be at least ${SCREENSHOT_MIN_SIDE}x${SCREENSHOT_MIN_SIDE}`);
      }
      query = `?region=${x},${y},${w},${h}`;
    }
    const { res, data } = await this.#request(
      "Screenshot",
      `/api/screenshot${query}`,
      opts.timeoutMs ?? this.#opts.timeoutMs,
      { method: "GET" },
    );
    if (!res.ok) {
      const err = this.#httpError("Screenshot", res, data);
      if (region && res.status === 400) {
        err.message += ". The region must lie inside the full screenshot, in its pixels (about 1200x670 for a 1080p screen)";
      }
      throw err;
    }
    if (data[0] !== 0xff || data[1] !== 0xd8) throw new Error("Screenshot response is not a JPEG");

    const result = { jpeg: data, contentType: res.headers.get("content-type") ?? "image/jpeg" };
    if (region) return result;
    return {
      ...result,
      warning:
        `Mini screenshots are capped at ${SCREENSHOT_MAX_W}x${SCREENSHOT_MAX_H}; larger sources are scaled in 1/8 ` +
        "steps (1080p to about 1200x670), which can cut up to 14px off the right and bottom edges. A region is " +
        "given in pixels of this scaled image but captured again from the source: a smaller one shows more detail, " +
        "and its JPEG can be larger than the requested size. Do not use pixels of either image as mouse coordinates.",
    };
  }

  async #request(
    label: string,
    urlPath: string,
    timeoutMs: number,
    init: { method: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ res: Response; data: Buffer }> {
    try {
      const res = await fetch(this.#baseUrl + urlPath, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${this.#token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { res, data: Buffer.from(await res.arrayBuffer()) };
    } catch (err: unknown) {
      const { name, message, cause } = err as Error;
      if (name === "TimeoutError") throw new Error(`${label} timed out after ${timeoutMs} ms`);
      const reason = cause instanceof Error && cause.message ? cause.message : message;
      throw new Error(this.#redact(`${label} request failed: ${reason}`));
    }
  }

  #httpError(label: string, res: Response, data: Buffer): Error {
    const hint = res.status === 401 ? " (check the API token)" : "";
    // Redact before truncating, so a token cut in half cannot slip through.
    const body = this.#redact(data.toString("utf8").trim()).slice(0, 300);
    return new Error(`${label} failed: HTTP ${res.status}${hint}${body ? `: ${body}` : ""}`);
  }

  #redact(text: string): string {
    return text.replaceAll(this.#token, "[redacted]");
  }
}

/**
 * Stream a file to `POST /storage/upload` using a local session cookie (`authToken=...`).
 * On the Mini this requires a TF card. `timeoutMs` is an inactivity timeout (default 60000),
 * so large uploads may take as long as they keep moving.
 */
export async function uploadStorageFileHttp(opts: {
  baseUrl: string;
  cookie: string;
  uploadId: string;
  filePath: string;
  /** Resume: skip this many bytes (`alreadyUploadedBytes`), which the device already holds. */
  offset?: number;
  timeoutMs?: number;
  onProgress?: (sent: number, total: number) => void;
}): Promise<{ bytesSent: number }> {
  const base = normalizeBaseUrl(opts.baseUrl);
  const url = new URL(`${base}/storage/upload?uploadId=${encodeURIComponent(opts.uploadId)}`);
  const timeoutMs = opts.timeoutMs ?? 60_000;

  const stat = await fs.promises.stat(opts.filePath);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${opts.filePath}`);
  const offset = opts.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > stat.size) {
    throw new Error(`Cannot resume at byte ${offset} of a ${stat.size}-byte file`);
  }
  const total = stat.size - offset;

  const req = (url.protocol === "https:" ? https : http).request(url, {
    method: "POST",
    headers: {
      Cookie: opts.cookie,
      Origin: url.origin,
      "Content-Type": "application/octet-stream",
      "Content-Length": total,
    },
  });
  req.setTimeout(timeoutMs, () => req.destroy(new Error(`Storage upload stalled for ${timeoutMs} ms`)));

  // Stops the file pump as soon as the request is over, whichever way it ends.
  const stop = new AbortController();
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.once("error", reject);
    req.once("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (body.length < 300) body += chunk;
      });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim().slice(0, 300) }));
    });
  }).finally(() => stop.abort());

  let sent = 0;
  const pump = async (): Promise<void> => {
    // `end` keeps a file that grows meanwhile within the declared Content-Length.
    const chunks = total > 0 ? fs.createReadStream(opts.filePath, { start: offset, end: stat.size - 1, signal: stop.signal }) : [];
    for await (const chunk of chunks as AsyncIterable<Buffer>) {
      const flushed = req.write(chunk);
      sent += chunk.length;
      opts.onProgress?.(offset + sent, stat.size);
      if (!flushed) await once(req, "drain", { signal: stop.signal });
    }
    if (sent !== total) throw new Error(`File shrank during upload: read ${sent} of ${total} bytes`);
    req.end();
  };
  const pumping = pump().catch((err: Error) => {
    // After stop, the response (or request error) already tells the real story.
    if (!stop.signal.aborted) req.destroy(err);
  });

  try {
    const { status, body } = await response;
    if (status < 200 || status >= 300) {
      throw new Error(`Storage upload failed: HTTP ${status}${body ? `: ${body}` : ""}`);
    }
    await pumping;
    if (sent !== total) throw new Error(`Device ended the upload early after ${sent} of ${total} bytes`);
    return { bytesSent: sent };
  } finally {
    await pumping;
    req.destroy();
  }
}
