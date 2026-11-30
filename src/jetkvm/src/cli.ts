#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LayoutName,
  combosToMacroSteps,
  expandEscapes,
  mouseButtonMask,
  normalizeLayout,
  textToMacroSteps,
} from "./hid.js";
import { JetKvmSession, VideoState, fetchDeviceStatus, normalizeBaseUrl } from "./session.js";
import { cropPng, decodeAnnexBToPng, decodeAnnexBToThumb, thumbDiffFraction } from "./video.js";

class UsageError extends Error {}

function parseDurationMs(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/i.exec(raw.trim());
  if (!m) throw new UsageError(`Invalid duration "${raw}" (examples: 500ms, 15s, 2m)`);
  const n = Number(m[1]);
  const unit = (m[2] ?? "s").toLowerCase();
  if (unit === "ms") return Math.round(n);
  if (unit === "m") return Math.round(n * 60_000);
  return Math.round(n * 1000);
}

function readPasswordFromEnv(): string {
  if (process.env.JKVM_PASSWORD) return process.env.JKVM_PASSWORD;
  const file = process.env.JKVM_PASSWORD_FILE;
  if (!file) return "";
  if (!fs.existsSync(file)) {
    throw new UsageError(`JKVM_PASSWORD_FILE not found: ${file}`);
  }
  return fs.readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
}

function usage(): string {
  return `Usage:
  node scripts/jetkvm.mjs [--host URL] [--timeout 30s] [-v] <command> [args...]

Commands:
  status                         Fast HTTP probe (/device/status); does not kick WebRTC sessions
  info                           Full device/video/USB/layout/media JSON status
  snap [out.png]                 Capture native PNG (default: <tmpdir>/jetkvm-latest.png)
  crop <in.png> <out.png> <area> Crop PNG locally (top-left|top-right|bottom-left|bottom-right|top|bottom|left|right|center|WxH+X+Y)
  wait [out.png] [-t 60s] [--interval 1s] [--threshold 0.01]
                                 Wait until screen changes by >threshold and save PNG
  type [-e] [-d MS] [-l LAYOUT] 'text'
                                 Type text via device-side keyboard macro (-e expands \\n, \\t, \\\\)
  key [--hold MS] [-l LAYOUT] combo...
                                 Press key combos (e.g. ctrl+c, ctrl+alt+delete, enter, f12)
  mouse move [-n] X Y            Move absolute pointer (pixels, or 0..1 with -n/--norm)
  mouse click [-n] [-b left|right|middle] [-c 1] X Y
  mouse scroll DY                Scroll wheel (positive up, negative down)
  display [status|presets|set PRESET|HEX|reset]
  media status|mount-url [-m CDROM|Disk] URL|unmount
  rpc METHOD [JSON]              Raw JSON-RPC 2.0 call

Environment (zero stored credentials):
  JKVM_HOST           Device URL (or pass --host URL)
  JKVM_PASSWORD_FILE  Path to ephemeral secret file (e.g. from request_secret delivery="file")
  JKVM_PASSWORD       Optional in-memory env var if no secret file is used
  JKVM_LAYOUT         Keyboard layout override (en-US or en-UK)
`;
}

interface GlobalOpts {
  host: string;
  timeoutMs: number;
  verbose: boolean;
  rest: string[];
}

function parseGlobalArgs(argv: string[]): GlobalOpts {
  let host = process.env.JKVM_HOST ?? "";
  let timeoutMs = 30_000;
  let verbose = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--host" || a === "-H") {
      if (i + 1 >= argv.length) throw new UsageError(`${a} requires a URL`);
      host = argv[++i];
    } else if (a.startsWith("--host=")) {
      host = a.slice("--host=".length);
    } else if (a === "--timeout") {
      if (i + 1 >= argv.length) throw new UsageError("--timeout requires a duration");
      timeoutMs = parseDurationMs(argv[++i]);
    } else if (a.startsWith("--timeout=")) {
      timeoutMs = parseDurationMs(a.slice("--timeout=".length));
    } else if (a === "-v" || a === "--verbose") {
      verbose = true;
    } else {
      rest.push(a);
    }
  }
  return { host, timeoutMs, verbose, rest };
}

function requireHost(host: string): string {
  if (!host.trim()) {
    throw new UsageError("JKVM_HOST is not set (pass --host URL or set JKVM_HOST)");
  }
  return normalizeBaseUrl(host);
}

async function resolveLayout(session: JetKvmSession, cliLayout?: string): Promise<LayoutName> {
  if (cliLayout) return normalizeLayout(cliLayout);
  if (process.env.JKVM_LAYOUT) return normalizeLayout(process.env.JKVM_LAYOUT);
  try {
    const devLayout = await session.rpc<string>("getKeyboardLayout");
    return normalizeLayout(devLayout);
  } catch {
    return "en-US";
  }
}

async function cmdStatus(host: string, timeoutMs: number): Promise<void> {
  const baseUrl = requireHost(host);
  const status = await fetchDeviceStatus(baseUrl, Math.min(timeoutMs, 8000));
  process.stdout.write(JSON.stringify(status) + "\n");
}

async function cmdInfo(host: string, timeoutMs: number, verbose: boolean): Promise<void> {
  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    const methods = [
      "getDeviceID",
      "getLocalVersion",
      "getVideoState",
      "getUSBState",
      "getUsbDevices",
      "getKeyboardLayout",
      "getKeyboardLedState",
      "getVirtualMediaState",
    ];
    const result: Record<string, unknown> = {};
    for (const m of methods) {
      try {
        result[m] = await session.rpc(m);
      } catch (err) {
        result[m] = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally {
    await session.close();
  }
}

async function cmdSnap(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  let outPath = path.join(os.tmpdir(), "jetkvm-latest.png");
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-o" || a === "--output") {
      if (i + 1 >= args.length) throw new UsageError(`${a} requires a file path`);
      outPath = args[++i];
    } else if (!a.startsWith("-")) {
      outPath = a;
    } else {
      throw new UsageError(`Unknown snap flag: ${a}`);
    }
  }

  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: true,
    timeoutMs,
    verbose,
  });
  try {
    const vs = await session.rpc<VideoState>("getVideoState");
    if (!vs?.ready) {
      throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
    }
    const annexB = await session.captureKeyframe(Math.min(timeoutMs, 12_000));
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    const dims = await decodeAnnexBToPng(annexB, outPath, vs.width, vs.height);
    process.stdout.write(`${outPath} ${dims.width || vs.width}x${dims.height || vs.height}\n`);
  } finally {
    await session.close();
  }
}

async function cmdCrop(args: string[]): Promise<void> {
  if (args.length < 3) {
    throw new UsageError("Usage: crop <in.png> <out.png> <preset|WxH+X+Y>");
  }
  const [inPath, outPath, area] = args;
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  await cropPng(inPath, outPath, area);
  process.stdout.write(`${outPath}\n`);
}

async function cmdWait(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  let outPath = path.join(os.tmpdir(), "jetkvm-wait.png");
  let waitMs = 60_000;
  let intervalMs = 1000;
  let threshold = 0.01;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-o" || a === "--output") {
      outPath = args[++i] ?? "";
    } else if (a === "-t" || a === "--wait") {
      waitMs = parseDurationMs(args[++i] ?? "");
    } else if (a === "--interval") {
      intervalMs = parseDurationMs(args[++i] ?? "");
    } else if (a === "--threshold") {
      threshold = Number(args[++i]);
      if (Number.isNaN(threshold) || threshold < 0 || threshold > 1) {
        throw new UsageError("--threshold must be between 0 and 1");
      }
    } else if (!a.startsWith("-")) {
      outPath = a;
    } else {
      throw new UsageError(`Unknown wait flag: ${a}`);
    }
  }

  const effectiveTimeout = Math.max(timeoutMs, waitMs + 15_000);
  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: true,
    timeoutMs: effectiveTimeout,
    verbose,
  });
  try {
    const vs = await session.rpc<VideoState>("getVideoState");
    if (!vs?.ready) {
      throw new Error(`No HDMI signal detected (video state: ${JSON.stringify(vs)})`);
    }
    const baseFrame = await session.captureKeyframe(10_000);
    const baseThumb = await decodeAnnexBToThumb(baseFrame, vs.width, vs.height);
    const deadline = Date.now() + waitMs;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const nextFrame = await session.captureKeyframe(10_000, true);
      const nextThumb = await decodeAnnexBToThumb(nextFrame, vs.width, vs.height);
      const diff = thumbDiffFraction(baseThumb, nextThumb);
      if (diff > threshold) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        await decodeAnnexBToPng(nextFrame, outPath, vs.width, vs.height);
        process.stdout.write(`${outPath} ${vs.width}x${vs.height} diff=${diff.toFixed(4)}\n`);
        return;
      }
    }
    throw new Error(`Screen did not change by >${threshold} within ${waitMs}ms`);
  } finally {
    await session.close();
  }
}

async function cmdType(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  let escapes = false;
  let delayMs = 20;
  let layoutFlag: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a === "-e" || a === "--escapes") {
      escapes = true;
    } else if (a === "-d" || a === "--delay") {
      delayMs = Number(args[++i]);
      if (!Number.isFinite(delayMs) || delayMs < 0) throw new UsageError("Invalid --delay");
    } else if (a === "-l" || a === "--layout") {
      layoutFlag = args[++i];
    } else if (a.startsWith("-")) {
      throw new UsageError(`Unknown type flag: ${a}`);
    } else {
      positional.push(a);
    }
  }

  if (positional.length !== 1) {
    throw new UsageError("Usage: type [-e] [-d MS] [-l LAYOUT] 'text'");
  }
  const text = escapes ? expandEscapes(positional[0]) : positional[0];
  // Validate early if layout explicitly supplied
  if (layoutFlag) {
    textToMacroSteps(text, normalizeLayout(layoutFlag), delayMs);
  }

  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    const layout = await resolveLayout(session, layoutFlag);
    const steps = textToMacroSteps(text, layout, delayMs);
    if (steps.length > 0) {
      await session.sendMacro(steps, true, timeoutMs);
    }
  } finally {
    await session.close();
  }
}

async function cmdKey(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  let holdMs = 50;
  let layoutFlag: string | undefined;
  const combos: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      combos.push(...args.slice(i + 1));
      break;
    }
    if (a === "--hold") {
      holdMs = Number(args[++i]);
      if (!Number.isFinite(holdMs) || holdMs < 0) throw new UsageError("Invalid --hold");
    } else if (a === "-l" || a === "--layout") {
      layoutFlag = args[++i];
    } else if (a.startsWith("-")) {
      throw new UsageError(`Unknown key flag: ${a}`);
    } else {
      combos.push(a);
    }
  }

  if (combos.length === 0) {
    throw new UsageError("Usage: key [--hold MS] [-l LAYOUT] combo...");
  }
  if (layoutFlag) {
    combosToMacroSteps(combos, normalizeLayout(layoutFlag), holdMs);
  }

  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    const layout = await resolveLayout(session, layoutFlag);
    const steps = combosToMacroSteps(combos, layout, holdMs);
    await session.sendMacro(steps, false, timeoutMs);
  } finally {
    await session.close();
  }
}

async function cmdMouse(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  const sub = args[0];
  if (!sub) throw new UsageError("Usage: mouse move|click|scroll ...");

  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    if (sub === "scroll") {
      const dy = Number(args[1]);
      if (!Number.isFinite(dy)) throw new UsageError("Usage: mouse scroll DY");
      await session.rpc("wheelReport", { wheelY: Math.round(dy), wheelX: 0 });
      return;
    }

    let norm = false;
    let button = "left";
    let count = 1;
    const coords: number[] = [];

    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === "-n" || a === "--norm") {
        norm = true;
      } else if (a === "-b" || a === "--button") {
        button = args[++i] ?? "left";
      } else if (a === "-c" || a === "--count") {
        count = Number(args[++i]);
      } else {
        const n = Number(a);
        if (!Number.isFinite(n)) throw new UsageError(`Invalid mouse argument: ${a}`);
        coords.push(n);
      }
    }

    if (coords.length !== 2) {
      throw new UsageError(`Usage: mouse ${sub} [-n] X Y`);
    }

    let xAbs: number;
    let yAbs: number;
    if (norm) {
      xAbs = coords[0] * 32767;
      yAbs = coords[1] * 32767;
    } else {
      const vs = await session.rpc<VideoState>("getVideoState");
      if (!vs?.width || !vs?.height) {
        throw new Error("Video resolution unavailable; pass --norm with 0..1 coordinates");
      }
      xAbs = (coords[0] / vs.width) * 32767;
      yAbs = (coords[1] / vs.height) * 32767;
    }

    if (sub === "move") {
      session.sendPointer(xAbs, yAbs, 0);
      await new Promise((r) => setTimeout(r, 40));
    } else if (sub === "click") {
      const mask = mouseButtonMask(button);
      for (let i = 0; i < count; i++) {
        session.sendPointer(xAbs, yAbs, mask);
        await new Promise((r) => setTimeout(r, 40));
        session.sendPointer(xAbs, yAbs, 0);
        await new Promise((r) => setTimeout(r, 60));
      }
    } else {
      throw new UsageError(`Unknown mouse subcommand: ${sub}`);
    }
  } finally {
    await session.close();
  }
}

async function cmdDisplay(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  const sub = args[0] ?? "status";
  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    if (sub === "status") {
      const [video, edid, presets] = await Promise.all([
        session.rpc<VideoState>("getVideoState"),
        session.rpc<string>("getEDID"),
        session.rpc<Array<{ name: string; edid: string }>>("getEDIDPresets").catch(() => []),
      ]);
      const match = presets.find((p) => p.edid.toLowerCase() === edid.toLowerCase());
      process.stdout.write(JSON.stringify({ video, preset: match?.name ?? "Custom", edid }, null, 2) + "\n");
    } else if (sub === "presets") {
      const presets = await session.rpc<Array<{ name: string; edid: string }>>("getEDIDPresets");
      process.stdout.write(JSON.stringify(presets, null, 2) + "\n");
    } else if (sub === "reset") {
      const presets = await session.rpc<Array<{ name: string; edid: string }>>("getEDIDPresets");
      const def = presets.find((p) => p.name.toLowerCase().includes("default")) ?? presets[0];
      if (!def) throw new Error("No EDID presets available");
      await session.rpc("setEDID", { edid: def.edid });
      process.stdout.write(JSON.stringify({ preset: def.name }) + "\n");
    } else if (sub === "set") {
      const target = args[1];
      if (!target) throw new UsageError("Usage: display set <PRESET|HEX>");
      let hex = target;
      if (!/^[0-9a-fA-F]{256,}$/.test(target)) {
        const presets = await session.rpc<Array<{ name: string; edid: string }>>("getEDIDPresets");
        const match = presets.find((p) => p.name.toLowerCase() === target.toLowerCase());
        if (!match) {
          throw new UsageError(`Unknown EDID preset "${target}". Available: ${presets.map((p) => p.name).join(", ")}`);
        }
        hex = match.edid;
      }
      await session.rpc("setEDID", { edid: hex });
      process.stdout.write(JSON.stringify({ ok: true }) + "\n");
    } else {
      throw new UsageError(`Unknown display subcommand: ${sub}`);
    }
  } finally {
    await session.close();
  }
}

async function cmdMedia(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  const sub = args[0] ?? "status";
  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    if (sub === "status") {
      const [mounted, space, files] = await Promise.all([
        session.rpc("getVirtualMediaState"),
        session.rpc("getStorageSpace").catch(() => null),
        session.rpc("listStorageFiles").catch(() => null),
      ]);
      process.stdout.write(JSON.stringify({ mounted, space, files }, null, 2) + "\n");
    } else if (sub === "mount-url") {
      let mode = "CDROM";
      let url = "";
      for (let i = 1; i < args.length; i++) {
        if (args[i] === "-m" || args[i] === "--mode") {
          mode = args[++i] ?? "CDROM";
        } else {
          url = args[i];
        }
      }
      if (!url) throw new UsageError("Usage: media mount-url [-m CDROM|Disk] URL");
      await session.rpc("checkMountUrl", { url });
      await session.rpc("mountWithHTTP", { url, mode });
      process.stdout.write(JSON.stringify({ mounted: url, mode }) + "\n");
    } else if (sub === "unmount") {
      await session.rpc("unmountImage");
      process.stdout.write(JSON.stringify({ unmounted: true }) + "\n");
    } else {
      throw new UsageError(`Unknown media subcommand: ${sub}`);
    }
  } finally {
    await session.close();
  }
}

async function cmdRpc(host: string, args: string[], timeoutMs: number, verbose: boolean): Promise<void> {
  const method = args[0];
  if (!method) throw new UsageError("Usage: rpc METHOD [JSON_PARAMS]");
  let params: Record<string, unknown> | undefined;
  if (args[1]) {
    try {
      params = JSON.parse(args[1]) as Record<string, unknown>;
    } catch {
      throw new UsageError("RPC params must be valid JSON");
    }
  }
  const baseUrl = requireHost(host);
  const session = await JetKvmSession.connect({
    baseUrl,
    password: readPasswordFromEnv(),
    video: false,
    timeoutMs,
    verbose,
  });
  try {
    const res = await session.rpc(method, params, timeoutMs);
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  } finally {
    await session.close();
  }
}

async function main(): Promise<void> {
  const { host, timeoutMs, verbose, rest } = parseGlobalArgs(process.argv.slice(2));
  const cmd = rest[0];
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(usage());
    return;
  }
  const args = rest.slice(1);

  switch (cmd) {
    case "status":
      await cmdStatus(host, timeoutMs);
      break;
    case "info":
      await cmdInfo(host, timeoutMs, verbose);
      break;
    case "snap":
    case "snapshot":
      await cmdSnap(host, args, timeoutMs, verbose);
      break;
    case "crop":
      await cmdCrop(args);
      break;
    case "wait":
    case "wait-screen":
      await cmdWait(host, args, timeoutMs, verbose);
      break;
    case "type":
      await cmdType(host, args, timeoutMs, verbose);
      break;
    case "key":
      await cmdKey(host, args, timeoutMs, verbose);
      break;
    case "mouse":
      await cmdMouse(host, args, timeoutMs, verbose);
      break;
    case "display":
      await cmdDisplay(host, args, timeoutMs, verbose);
      break;
    case "media":
      await cmdMedia(host, args, timeoutMs, verbose);
      break;
    case "rpc":
      await cmdRpc(host, args, timeoutMs, verbose);
      break;
    default:
      throw new UsageError(`Unknown command "${cmd}"`);
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`jetkvm: ${msg}\n`);
    process.exit(err instanceof UsageError ? 2 : 1);
  });
