import fs from "node:fs";
import path from "node:path";
import { TargetOs, normalizeTargetOs } from "./hangul.js";
import {
  DynamicKeymap,
  KeyboardLedState,
  LayoutName,
  MacroStep,
  buildDynamicKeymapFromLayoutData,
  combosToMacroSteps,
  normalizeLayout,
  textToMacroSteps,
} from "./hid.js";
import { JetKvmHttpApiClient, readTokenFromEnv } from "./http-api.js";
import { rgbToLuma } from "./optical.js";
import { DeviceProfile, expandHomePath, loadProfileStore, resolveDeviceKey } from "./profiles.js";
import { ProxyClient, RelativeMouseAction, discoverRunningProxy } from "./proxy.js";
import { JetKvmSession, VideoState, formatFetchError, normalizeBaseUrl } from "./session.js";
import { SPEED_PROFILES, SpeedConfig, normalizeSpeedProfile } from "./transfer.js";
import { decodePng } from "./video.js";

/** A wrong invocation: exit code 2. */
export class UsageError extends Error {}

/** Run argument validation, turning any error it throws into a UsageError. */
export function asUsage<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw err instanceof UsageError ? err : new UsageError(errorMessage(err));
  }
}

export function errorMessage(err: unknown): string {
  return formatFetchError(err);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function note(msg: string): void {
  process.stderr.write(`jetkvm: ${redact(msg)}\n`);
}

export function printJson(value: unknown, pretty = false): void {
  process.stdout.write(JSON.stringify(value, null, pretty ? 2 : undefined) + "\n");
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

const secrets = new Set<string>();

/** Strip every password and token read by this process from text that is about to be shown. */
export function redact(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.replaceAll(secret, "[redacted]");
  return out;
}

function remember<T extends string | undefined>(secret: T): T {
  if (secret) secrets.add(secret);
  return secret;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export function parseDurationMs(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(raw.trim());
  if (!m) throw new UsageError(`Invalid duration "${raw}" (examples: 500ms, 15s, 30m, 1h)`);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? "s").toLowerCase()]!;
  const ms = Math.round(Number(m[1]) * unit);
  if (ms > 2 ** 31 - 1) throw new UsageError(`Duration "${raw}" is too long (at most 24 days)`);
  return ms;
}

export function parseIntArg(raw: string, name: string, min: number, max: number): number {
  const n = /^[+-]?\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  if (!(n >= min && n <= max)) throw new UsageError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

export function parseNumberArg(raw: string, name: string, min = -Infinity, max = Infinity): number {
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n)) throw new UsageError(`${name} must be a number`);
  if (n < min || n > max) throw new UsageError(`${name} must be between ${min} and ${max}`);
  return n;
}

export interface FlagSpec {
  /** Flags that take a value: long name -> one-letter alias (or ""). */
  values?: Record<string, string>;
  /** Flags without a value: long name -> one-letter alias (or ""). */
  bools?: Record<string, string>;
  /** Accept negative numbers as positional arguments. */
  negativeNumbers?: boolean;
}

export class ParsedArgs {
  constructor(
    readonly pos: string[],
    private readonly flags: Map<string, string>,
  ) {}
  has(name: string): boolean {
    return this.flags.has(name);
  }
  str(name: string): string | undefined {
    return this.flags.get(name);
  }
  int(name: string, min: number, max: number): number | undefined;
  int(name: string, min: number, max: number, fallback: number): number;
  int(name: string, min: number, max: number, fallback?: number): number | undefined {
    const raw = this.flags.get(name);
    return raw === undefined ? fallback : parseIntArg(raw, `--${name}`, min, max);
  }
  duration(name: string): number | undefined {
    const raw = this.flags.get(name);
    return raw === undefined ? undefined : parseDurationMs(raw);
  }
  oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
    const raw = this.flags.get(name);
    if (raw === undefined) return fallback;
    if (!(allowed as readonly string[]).includes(raw)) {
      throw new UsageError(`--${name} must be one of: ${allowed.join(", ")}`);
    }
    return raw as T;
  }
}

/** Errors name the flag but never echo a value: a secret may have been passed to the wrong flag. */
export function parseArgs(cmd: string, args: string[], spec: FlagSpec = {}): ParsedArgs {
  const values = spec.values ?? {};
  const bools = spec.bools ?? {};
  const byAlias = (table: Record<string, string>, alias: string) =>
    Object.keys(table).find((name) => table[name] === alias);
  const pos: string[] = [];
  const flags = new Map<string, string>();

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-" || (spec.negativeNumbers && /^-\.?\d/.test(a))) {
      pos.push(a);
      continue;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const shown = eq < 0 ? a : a.slice(0, eq);
    const key = shown.replace(/^--?/, "");
    const long = a.startsWith("--");
    const valueName = long ? (Object.hasOwn(values, key) ? key : undefined) : byAlias(values, key);
    if (valueName !== undefined) {
      if (eq >= 0) {
        flags.set(valueName, a.slice(eq + 1));
        continue;
      }
      const next = args[++i];
      if (next === undefined || next.startsWith("--")) throw new UsageError(`${shown} requires a value`);
      flags.set(valueName, next);
      continue;
    }
    const boolName = long ? (Object.hasOwn(bools, key) ? key : undefined) : byAlias(bools, key);
    if (boolName === undefined) {
      throw new UsageError(`Unknown ${cmd} flag: ${shown} (put -- before text that starts with "-")`);
    }
    if (eq >= 0) throw new UsageError(`${shown} does not take a value`);
    flags.set(boolName, "");
  }
  return new ParsedArgs(pos, flags);
}

export function expectArgs(p: ParsedArgs, min: number, max: number, usage: string): void {
  if (p.pos.length < min || p.pos.length > max) throw new UsageError(`Usage: ${usage}`);
}

export interface Globals {
  host?: string;
  device?: string;
  token?: string;
  timeoutMs: number;
  /** Whether --timeout was given, for commands with a different default. */
  timeoutSet: boolean;
  verbose: boolean;
  /** Bypass a running local proxy. */
  direct: boolean;
  /** Use the Bearer-token HTTP API even when a proxy is running. */
  http: boolean;
  json: boolean;
}

export function parseGlobalArgs(argv: string[]): { g: Globals; rest: string[] } {
  const g: Globals = {
    timeoutMs: 30_000,
    timeoutSet: false,
    verbose: false,
    direct: process.env.JKVM_DIRECT === "1" || process.env.JKVM_DIRECT === "true",
    http: false,
    json: false,
  };
  const setters: Record<string, (v: string) => void> = {
    "--host": (v) => {
      // Usually an unset shell variable; falling back to another device would be wrong.
      if (!v.trim()) throw new UsageError("--host must not be empty");
      g.host = v;
    },
    "--device": (v) => (g.device = v),
    "--token": (v) => (g.token = remember(v)),
    "--timeout": (v) => {
      g.timeoutMs = parseDurationMs(v);
      g.timeoutSet = true;
    },
  };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = a === "-H" ? "--host" : eq < 0 ? a : a.slice(0, eq);
    if (Object.hasOwn(setters, name)) {
      if (eq < 0 && i + 1 >= argv.length) throw new UsageError(`${a} requires a value`);
      setters[name](eq < 0 ? argv[++i] : a.slice(eq + 1));
    } else if (a === "--direct" || a === "--no-proxy") {
      g.direct = true;
    } else if (a === "--http") {
      g.http = true;
    } else if (a === "--json") {
      g.json = true;
    } else if (a === "-v" || a === "--verbose") {
      g.verbose = true;
    } else {
      rest.push(a);
    }
  }
  return { g, rest };
}

// ---------------------------------------------------------------------------
// Device resolution
// ---------------------------------------------------------------------------

/** The address given with --host or JKVM_HOST. */
const givenHost = (g: Globals): string | undefined => g.host || process.env.JKVM_HOST?.trim() || undefined;

/** Whether two addresses are the same URL, ignoring letter case, a default port and trailing slashes. */
function sameBaseUrl(a: string, b: string): boolean {
  const canonical = (raw: string) => {
    const url = normalizeBaseUrl(raw);
    try {
      return new URL(url).href.replace(/\/+$/, "");
    } catch {
      return url;
    }
  };
  return canonical(a) === canonical(b);
}

/**
 * The device profile to use, if any. A profile, and so its credentials, only ever applies to its own host:
 * another --host is an error with --device, and drops a profile that only comes from JKVM_DEVICE, as does
 * another JKVM_HOST. An explicit --device outranks JKVM_HOST.
 */
function resolveProfile(g: Globals): DeviceProfile | undefined {
  const alias = g.device ?? (process.env.JKVM_DEVICE || undefined);
  const host = givenHost(g);
  if (alias === undefined && host) return undefined;
  const store = loadProfileStore();
  const name = alias ?? store.defaultDevice;
  if (name === undefined) return undefined;
  if (!Object.hasOwn(store.devices, name)) {
    throw new UsageError(`Unknown device "${name}" (known: ${Object.keys(store.devices).join(", ") || "none"})`);
  }
  const profile = store.devices[name];
  if (g.device === undefined) return host && !sameBaseUrl(host, profile.host) ? undefined : profile;
  if (g.host && !sameBaseUrl(g.host, profile.host)) {
    throw new UsageError(
      `--host is not the address of device "${name}"; use only one of --device and --host. For another address ` +
        "of the same device, add a second profile with the same --device-id",
    );
  }
  return profile;
}

export interface Target {
  baseUrl: string;
  deviceId?: string;
  lockKey: string;
  profile?: DeviceProfile;
}

export function resolveTarget(g: Globals): Target {
  const profile = resolveProfile(g);
  const host = profile?.host ?? givenHost(g);
  if (!host) {
    throw new UsageError("JKVM_HOST is not set (pass --host URL, or --device NAME, or set JKVM_HOST)");
  }
  const baseUrl = normalizeBaseUrl(host);
  const deviceId = profile?.deviceId?.trim() || undefined;
  return { baseUrl, deviceId, lockKey: resolveDeviceKey({ hostUrl: baseUrl, deviceId }), profile };
}

export function resolveOs(g: Globals, flag: string | undefined): TargetOs {
  if (flag !== undefined) return asUsage(() => normalizeTargetOs(flag));
  return resolveProfile(g)?.targetOs ?? "linux";
}

export function readPassword(target: Target): string {
  if (process.env.JKVM_PASSWORD) return remember(process.env.JKVM_PASSWORD);
  const fromEnv = process.env.JKVM_PASSWORD_FILE;
  const file = fromEnv || target.profile?.passwordFile;
  if (!file) return "";
  try {
    return remember(fs.readFileSync(expandHomePath(file), "utf8").replace(/[\r\n]+$/, ""));
  } catch (err) {
    // The path is not shown: a password may have been put there by mistake.
    const code = (err as NodeJS.ErrnoException).code ?? "unknown error";
    throw new UsageError(
      `Could not read the password file from ${fromEnv ? "JKVM_PASSWORD_FILE" : "the device profile"} (${code})`,
    );
  }
}

function readToken(g: Globals, target: Target): string | undefined {
  // Environment variables outrank the profile.
  const profileFile = process.env.JKVM_TOKEN_FILE ? undefined : target.profile?.tokenFile;
  return remember(asUsage(() => readTokenFromEnv(g.token, profileFile)));
}

export function requireHttpClient(g: Globals): JetKvmHttpApiClient {
  const target = resolveTarget(g);
  const token = readToken(g, target);
  if (!token) throw new UsageError("--http needs an API token (JKVM_TOKEN_FILE, JKVM_TOKEN or --token)");
  return asUsage(() => new JetKvmHttpApiClient(target.baseUrl, token, { timeoutMs: g.timeoutMs }));
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface RpcCaller {
  rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export async function findProxy(g: Globals, target: Target): Promise<ProxyClient | null> {
  if (g.direct) return null;
  const found = await discoverRunningProxy(target.baseUrl, target.deviceId);
  // The entry's URL holds the proxy token, so only show the address.
  if (found && g.verbose) note(`routing via local proxy on ${found.entry.bind}:${found.entry.port}`);
  return found?.client ?? null;
}

export async function openSession(
  g: Globals,
  target: Target,
  opts: { video?: boolean; timeoutMs?: number; lockKey?: string } = {},
): Promise<JetKvmSession> {
  return JetKvmSession.connect({
    baseUrl: target.baseUrl,
    password: readPassword(target),
    video: opts.video ?? false,
    timeoutMs: opts.timeoutMs ?? g.timeoutMs,
    verbose: g.verbose,
    lockKey: opts.lockKey ?? target.lockKey,
  });
}

/** Run plain RPC calls over: --http, else a running proxy, else the HTTP API if there is a token, else WebRTC. */
export async function withRpc<T>(g: Globals, fn: (client: RpcCaller, session?: JetKvmSession) => Promise<T>): Promise<T> {
  if (g.http) return fn(requireHttpClient(g));
  const target = resolveTarget(g);
  const proxy = await findProxy(g, target);
  if (proxy) return fn(proxy);
  if (readToken(g, target)) return fn(requireHttpClient(g));
  const session = await openSession(g, target);
  try {
    return await fn(session, session);
  } finally {
    await session.close();
  }
}

export interface PointerAction {
  xAbs: number;
  yAbs: number;
  buttons: number;
  delayMs: number;
}

/** Input and capture over either a running proxy or a direct WebRTC session. */
export interface Kvm extends RpcCaller {
  readonly viaProxy: boolean;
  /** `timeoutMs` is a minimum per run (default: --timeout if given, else by the length of the run). */
  macro(steps: MacroStep[], isPaste: boolean, label: string, timeoutMs?: number): Promise<void>;
  typeText(text: string, delayMs: number): Promise<void>;
  pointer(actions: PointerAction[]): Promise<void>;
  relMouse(actions: RelativeMouseAction[]): Promise<void>;
  wheel(deltaY: number, deltaX: number): Promise<void>;
  led(): Promise<KeyboardLedState>;
  luma(timeoutMs: number): Promise<{ width: number; height: number; luma: Uint8Array }>;
}

/** Reports without a reply need a moment to leave before the session closes. */
const FLUSH_MS = 60;

const givenTimeoutMs = (g: Globals): number | undefined => (g.timeoutSet ? g.timeoutMs : undefined);

function proxyKvm(proxy: ProxyClient, g: Globals): Kvm {
  const total = (actions: Array<{ delayMs?: number }>) =>
    g.timeoutMs + actions.reduce((acc, a) => acc + (a.delayMs ?? 0) + 5, 0);
  return {
    viaProxy: true,
    rpc: (method, params, timeoutMs) => proxy.rpc(method, params, timeoutMs),
    macro: (steps, isPaste, label, timeoutMs = givenTimeoutMs(g)) => proxy.sendMacro(steps, isPaste, timeoutMs, label),
    typeText: (text, delayMs) => proxy.sendTypeText(text, { delayMs, timeoutMs: g.timeoutMs }),
    pointer: (actions) => proxy.sendPointerActions(actions, total(actions)),
    relMouse: (actions) => proxy.sendRelativeMouseActions(actions, total(actions)),
    wheel: (dy, dx) => proxy.sendWheel(dy, dx, g.timeoutMs),
    led: () => proxy.getLedState(),
    async luma(timeoutMs) {
      const { width, height, pixels, bpp } = decodePng((await proxy.snap({ fresh: true, timeoutMs })).png);
      return { width, height, luma: rgbToLuma(pixels, width, height, bpp) };
    },
  };
}

function directKvm(session: JetKvmSession, g: Globals): Kvm {
  return {
    viaProxy: false,
    rpc: (method, params, timeoutMs) => session.rpc(method, params, timeoutMs),
    macro: (steps, isPaste, _label, timeoutMs = givenTimeoutMs(g)) => session.sendMacro(steps, isPaste, timeoutMs),
    typeText: (text, delayMs) => session.sendTypeText(text, { delayMs, timeoutMs: g.timeoutMs }),
    async pointer(actions) {
      for (const a of actions) {
        session.sendPointer(a.xAbs, a.yAbs, a.buttons);
        await sleep(a.delayMs);
      }
      await sleep(FLUSH_MS);
    },
    async relMouse(actions) {
      for (const a of actions) {
        session.sendRelativeMouse(a.dx, a.dy, a.buttons ?? 0);
        await sleep(a.delayMs ?? 0);
      }
      await sleep(FLUSH_MS);
    },
    async wheel(dy, dx) {
      session.sendWheelHid(dy, dx);
      await sleep(FLUSH_MS);
    },
    led: () => session.getLedState(),
    luma: (timeoutMs) => session.captureLuma(timeoutMs, true),
  };
}

export async function withKvm<T>(g: Globals, fn: (kvm: Kvm) => Promise<T>, opts: { video?: boolean } = {}): Promise<T> {
  const target = resolveTarget(g);
  const proxy = await findProxy(g, target);
  if (proxy) return fn(proxyKvm(proxy, g));
  const session = await openSession(g, target, opts);
  try {
    return await fn(directKvm(session, g));
  } finally {
    await session.close();
  }
}

export async function requireVideo(client: RpcCaller): Promise<VideoState> {
  const vs = await client.rpc<VideoState>("getVideoState");
  if (!vs?.ready) throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
  return vs;
}

export const isUnknownMethod = (err: unknown): boolean => /-32601|method not found/i.test(errorMessage(err));

// ---------------------------------------------------------------------------
// Keyboard: layout, speed, CapsLock
// ---------------------------------------------------------------------------

export type Layout = LayoutName | DynamicKeymap;

const canonicalLayout = (raw: string): string => raw.trim().replace("_", "-");

function builtinLayout(raw: string): LayoutName | undefined {
  try {
    return normalizeLayout(canonicalLayout(raw));
  } catch {
    return undefined;
  }
}

/**
 * The layout to type with: -l, JKVM_LAYOUT, the profile, then the one set on the device. Layouts other than
 * en-US and en-UK need the key data of the device, which it only gives for its current layout.
 */
export async function resolveLayout(g: Globals, client: RpcCaller, flag?: string): Promise<Layout> {
  if (flag !== undefined) return asUsage(() => normalizeLayout(flag));
  const wanted = process.env.JKVM_LAYOUT || resolveProfile(g)?.keyboardLayout;
  const builtin = wanted ? builtinLayout(wanted) : undefined;
  if (builtin) return builtin;

  let active: string;
  try {
    active = canonicalLayout(String((await client.rpc("getKeyboardLayout")) ?? ""));
  } catch (err) {
    if (wanted) throw err;
    if (!isUnknownMethod(err)) note(`could not read the keyboard layout (${errorMessage(err)}); using en-US`);
    return "en-US";
  }
  if (wanted && canonicalLayout(wanted).toLowerCase() !== active.toLowerCase()) {
    throw new Error(`Keyboard layout ${wanted} is configured, but the device is set to ${active || "none"}`);
  }
  const activeBuiltin = builtinLayout(active);
  if (activeBuiltin) return activeBuiltin;
  try {
    return buildDynamicKeymapFromLayoutData(active, await client.rpc("getKeyboardLayoutData"));
  } catch (err) {
    throw new Error(
      `Could not load the device's keyboard layout ${active} (${errorMessage(err)}); ` +
        "pass -l en-US only if the target really uses it",
    );
  }
}

export function resolveSpeed(p: ParsedArgs): SpeedConfig {
  return SPEED_PROFILES[asUsage(() => normalizeSpeedProfile(p.str("speed")))];
}

export type CapsPolicy = "warn" | "abort" | "ignore" | "fix";

export const CAPS_FLAGS = { "ignore-capslock": "", "strict-capslock": "", "fix-capslock": "" };

export function capsPolicy(p: ParsedArgs, fallback: CapsPolicy): CapsPolicy {
  const given = Object.keys(CAPS_FLAGS).filter((f) => p.has(f));
  if (given.length > 1) throw new UsageError(`Use only one of ${given.map((f) => `--${f}`).join(", ")}`);
  return ({ "ignore-capslock": "ignore", "strict-capslock": "abort", "fix-capslock": "fix" } as const)[
    given[0] as keyof typeof CAPS_FLAGS
  ] ?? fallback;
}

/** Check CapsLock before typing. Under "abort" and "fix", nothing may be typed while it is known to be on. */
export async function guardCapsLock(kvm: Kvm, policy: CapsPolicy): Promise<void> {
  if (policy === "ignore") return;
  let on: boolean;
  try {
    on = (await kvm.led()).capsLock;
  } catch (err) {
    note(`warning: could not read the CapsLock state (${errorMessage(err)}); continuing`);
    return;
  }
  if (!on) return;
  if (policy === "warn") {
    note("warning: CapsLock is on, so letters will have the wrong case (--fix-capslock turns it off)");
    return;
  }
  if (policy === "abort") {
    throw new Error("CapsLock is on; nothing was typed (use --fix-capslock, or --ignore-capslock to type anyway)");
  }
  await kvm.macro(combosToMacroSteps(["CapsLock"], "en-US", 120), false, "key CapsLock");
  for (let i = 0; i < 10; i++) {
    await sleep(100);
    if (!(await kvm.led()).capsLock) {
      note("CapsLock was on and has been turned off");
      return;
    }
  }
  throw new Error("CapsLock is still on after pressing it; nothing was typed");
}

export function speedSteps(text: string, layout: Layout, speed: SpeedConfig): MacroStep[] {
  return textToMacroSteps(text, layout, speed.delayMs, { holdMs: speed.holdMs });
}

/** Fail before typing anything if the layout lacks a character of `lines`. */
export function assertTypable(lines: string[], layout: Layout): void {
  textToMacroSteps([...new Set(lines.flatMap((l) => [...l]))].join(""), layout);
}

/** Type a command line and press Enter. */
export async function typeLine(
  kvm: Kvm,
  line: string,
  layout: Layout,
  speed: SpeedConfig,
  label: string,
  timeoutMs?: number,
): Promise<void> {
  await kvm.macro(speedSteps(`${line}\n`, layout, speed), true, label, timeoutMs);
  await sleep(speed.chunkDelayMs);
}

/** Whether a combo contains a character key, whose position depends on the layout. */
export function comboNeedsLayout(combo: string): boolean {
  if (/(^|\+)kp\+$/i.test(combo)) return comboNeedsLayout(combo.slice(0, -3).replace(/\+$/, ""));
  return combo.endsWith("+") || combo.split("+").some((part) => [...part].length === 1);
}

// ---------------------------------------------------------------------------
// Files, text input and signals
// ---------------------------------------------------------------------------

export async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export function readInputFile(filePath: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    throw new UsageError(`Cannot read ${filePath} (${(err as NodeJS.ErrnoException).code ?? errorMessage(err)})`);
  }
}

export function writeOutputFile(filePath: string, data: Buffer | string): void {
  ensureParentDir(filePath);
  fs.writeFileSync(filePath, data);
}

export function ensureParentDir(filePath: string): void {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
}

/** Exactly one of: one positional argument, --file PATH, --stdin. */
export async function readTextInput(p: ParsedArgs, usage: string): Promise<{ text: string; fromFile: boolean }> {
  const sources = [p.pos.length > 0, p.has("file"), p.has("stdin")].filter(Boolean).length;
  if (sources !== 1 || p.pos.length > 1) throw new UsageError(`Usage: ${usage}`);
  if (p.pos.length === 1) return { text: p.pos[0], fromFile: false };
  const data = p.has("file") ? readInputFile(p.str("file")!) : await readStdin();
  try {
    return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data), fromFile: true };
  } catch {
    throw new UsageError("Input is not valid UTF-8 text");
  }
}

/** While armed, SIGINT/SIGTERM end `wait` instead of the process; a second signal exits at once. */
export function armSignals(): { fired: () => boolean; wait: (ms?: number) => Promise<void>; dispose: () => void } {
  let fired = false;
  let wake: (() => void) | undefined;
  const onSignal = () => {
    if (fired) process.exit(130);
    fired = true;
    wake?.();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return {
    fired: () => fired,
    wait: (ms) =>
      new Promise<void>((resolve) => {
        if (fired) return resolve();
        const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    dispose: () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    },
  };
}
