import assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  UsageError,
  comboNeedsLayout,
  parseArgs,
  parseDurationMs,
  parseGlobalArgs,
  readPassword,
  resolveOs,
  resolveTarget,
} from "../src/cli-common.js";
import { splitDelta } from "../src/cli-input.js";
import { finishCommand } from "../src/cli-transfer.js";
import { MacroStep, combosToMacroSteps, getCharStroke } from "../src/hid.js";
import { encodeOpticalPayload, renderOpticalGridToLuma } from "../src/optical.js";
import { JetKvmProxyServer, ProxyServerOptions, ProxyUpstreamSession } from "../src/proxy.js";
import { createPushPlan } from "../src/transfer.js";
import { H264AccessUnit, encodePng } from "../src/video.js";
import { encodePcmKeyframe } from "./h264-fixture.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const has = (cmd: string, arg: string) => {
  try {
    execFileSync(cmd, [arg], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const python = has("python3", "--version");
const ffmpeg = has("ffmpeg", "-version");

let tmp = "";
/** The shipped bundle if JKVM_TEST_BUNDLE names it, otherwise one built from the current source. */
let bundle = process.env.JKVM_TEST_BUNDLE ?? "";
const file = (name: string) => path.join(tmp, name);

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jetkvm-cli-"));
  if (!bundle) {
    bundle = file("jetkvm.mjs");
    execFileSync(process.execPath, [path.join(pkgRoot, "build-bundle.mjs"), bundle], { stdio: "ignore" });
  }
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Result {
  code: number | null;
  out: string;
  err: string;
}
type Env = Record<string, string>;

function start(args: string[], env: Env = {}): { child: ChildProcess; result: Promise<Result>; out: () => string } {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("JKVM_")));
  const child = spawn(process.execPath, [bundle, ...args], {
    env: { ...clean, JKVM_CONFIG: file("no-profiles.json"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let [out, err] = ["", ""];
  child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
  child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
  const result = new Promise<Result>((resolve) => child.on("close", (code) => resolve({ code, out, err })));
  return { child, result, out: () => out };
}

function cli(args: string[], opts: { env?: Env; input?: string | Buffer } = {}): Promise<Result> {
  const { child, result } = start(args, opts.env);
  child.stdin!.end(opts.input ?? "");
  return result;
}

async function ok(args: string[], opts: { env?: Env; input?: string | Buffer } = {}): Promise<Result> {
  const res = await cli(args, opts);
  assert.equal(res.code, 0, `${args.join(" ")}\n${res.err}`);
  return res;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const okJson = async (...args: Parameters<typeof ok>): Promise<any> => JSON.parse((await ok(...args)).out);

const CHARS = new Map<string, string>();
for (const ch of [..."\n\t", ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i))]) {
  const s = getCharStroke(ch, "en-US")!;
  CHARS.set(`${s.modifier}:${s.key}`, ch);
}
/** The text that a macro types on a US keyboard; other keys show as <usage ID>. */
const typedText = (steps: MacroStep[]) =>
  steps
    .filter((s) => s.keys.length > 0 || s.modifier > 0)
    .map((s) => CHARS.get(`${s.modifier}:${s.keys[0]}`) ?? `<${s.modifier}:${s.keys[0] ?? ""}>`)
    .join("");

describe("CLI argument parsing", () => {
  it("splits large movements into reports of at most 127 that add up", () => {
    assert.deepEqual(splitDelta(300, -200), [
      { dx: 100, dy: -67 },
      { dx: 100, dy: -66 },
      { dx: 100, dy: -67 },
    ]);
    for (const [dx, dy] of [[0, 0], [127, -127], [128, 0], [-1000, 999], [-32767, 5]]) {
      const parts = splitDelta(dx, dy);
      assert.ok(parts.every((p) => Math.abs(p.dx) <= 127 && Math.abs(p.dy) <= 127));
      assert.deepEqual([parts.reduce((a, p) => a + p.dx, 0), parts.reduce((a, p) => a + p.dy, 0)], [dx, dy]);
    }
  });

  it("parses flags, negative numbers and --, without echoing values in errors", () => {
    const spec = { values: { button: "b", dx: "" }, bools: { norm: "n" }, negativeNumbers: true };
    const p = parseArgs("t", ["-5", "-b", "left", "--dx=-3", "-n", "--", "-x"], spec);
    assert.deepEqual(p.pos, ["-5", "-x"]);
    assert.deepEqual([p.str("button"), p.str("dx"), p.has("norm")], ["left", "-3", true]);
    assert.throws(() => parseArgs("t", ["--pasword=hunter2"], spec), (e: Error) => !e.message.includes("hunter2"));
    assert.throws(() => parseArgs("t", ["--dx", "--norm"], spec), /requires a value/);
    assert.throws(() => parseArgs("t", ["--constructor"], spec), /Unknown t flag/);
    assert.equal(parseDurationMs("1.5s"), 1500);
    assert.throws(() => parseDurationMs("9999h"), /too long/);
    const { g, rest } = parseGlobalArgs(["type", "--no-proxy", "--host=h", "--", "--json"]);
    assert.deepEqual([g.direct, g.host, g.json, rest], [true, "h", false, ["type", "--", "--json"]]);
  });

  it("resolves devices so that credentials only go to their own device", () => {
    const saved = { ...process.env };
    try {
      process.env.JKVM_CONFIG = file("resolve.json");
      const devices = {
        a: { name: "a", host: "http://a", deviceId: "ID-A", targetOs: "windows", passwordFile: file("pw-a"), tokenFile: "/token-a" },
        b: { name: "b", host: "http://b" },
      };
      fs.writeFileSync(process.env.JKVM_CONFIG, JSON.stringify({ version: 1, defaultDevice: "a", devices }));
      fs.writeFileSync(file("pw-a"), "password-of-a\n");
      const use = (args: string[], env: Env) => {
        for (const k of Object.keys(process.env)) if (/^JKVM_(?!CONFIG)/.test(k)) delete process.env[k];
        Object.assign(process.env, env);
        const { g } = parseGlobalArgs(args);
        return { g, t: resolveTarget(g) };
      };
      const resolve = (args: string[], env: Env = {}) => {
        const { t } = use(args, env);
        return [t.baseUrl, t.lockKey, t.profile?.name];
      };
      assert.deepEqual(resolve([]), ["http://a", "device:ID-A", "a"]);
      assert.deepEqual(resolve(["--device", "b"]), ["http://b", "http://b", "b"]);
      assert.throws(() => resolve(["--device", "a", "--host", "10.0.0.9"]), (e: Error) => e instanceof UsageError && /--device-id/.test(e.message));
      for (const same of ["http://a", "a", "HTTP://A:80/"]) {
        assert.deepEqual(resolve(["--device", "a", "--host", same]), ["http://a", "device:ID-A", "a"]);
        assert.deepEqual(resolve([], { JKVM_DEVICE: "a", JKVM_HOST: same }), ["http://a", "device:ID-A", "a"]);
      }
      assert.deepEqual(resolve([], { JKVM_HOST: "http://x" }), ["http://x", "http://x", undefined]);
      assert.deepEqual(resolve(["--device", "b"], { JKVM_HOST: "http://x" }), ["http://b", "http://b", "b"]);
      // A profile from JKVM_DEVICE is dropped as a whole for any other address.
      for (const [args, env] of [
        [["--host", "http://x"], { JKVM_DEVICE: "a" }],
        [[], { JKVM_DEVICE: "a", JKVM_HOST: "http://x" }],
        [["--host", "http://x"], { JKVM_DEVICE: "a", JKVM_HOST: "http://a" }],
      ] as Array<[string[], Env]>) {
        assert.deepEqual(resolve(args, env), ["http://x", "http://x", undefined]);
        const { g, t } = use(args, env);
        assert.deepEqual([t.deviceId, readPassword(t), resolveOs(g, undefined)], [undefined, "", "linux"]);
      }
      const own = use([], { JKVM_DEVICE: "a" });
      assert.deepEqual([readPassword(own.t), resolveOs(own.g, undefined)], ["password-of-a", "windows"]);
      for (const empty of ["", " "]) {
        assert.throws(() => resolve(["--host", empty], { JKVM_DEVICE: "a" }), (e: Error) => e instanceof UsageError);
        assert.deepEqual(resolve([], { JKVM_DEVICE: "a", JKVM_HOST: empty }), ["http://a", "device:ID-A", "a"]);
      }
      assert.throws(() => resolve(["--device", "zzz"]), /Unknown device "zzz" \(known: a, b\)/);
    } finally {
      process.env = saved;
    }
  });

  it("uses the device's key positions in combos", () => {
    const de = { name: "de-DE", chars: new Map([["z", [{ modifier: 0, key: 0x1c }]], ["ê", [{ modifier: 0, key: 1 }, { modifier: 0, key: 2 }]]]) };
    assert.deepEqual(combosToMacroSteps(["ctrl+z"], de)[0], { modifier: 1, keys: [0x1c], delayMs: 50 });
    assert.throws(() => combosToMacroSteps(["ctrl+ê"], de), /Unknown key/);
    assert.deepEqual(["kp+", "ctrl+KP+", "enter", "+", "ctrl++", "a+kp+"].map(comboNeedsLayout), [false, false, false, true, true, true]);
  });
});

describe("CLI bundle offline", () => {
  it("shows help", async () => {
    const { out } = await ok(["--help"]);
    for (const cmd of [
      "record", "cancel", "paste-utf8", "type-ko", "mouse drag", "mouse rel", "wake", "jiggler", "push", "pull-text",
      "pull-optical", "device", "wol", "media push", "media upload", "mount-storage",
    ]) {
      assert.ok(out.includes(cmd), cmd);
    }
  });

  it("manages device profiles without storing credentials", async () => {
    const config = file("profiles.json");
    const env = { JKVM_CONFIG: config };
    const secretFile = file("pw");
    fs.writeFileSync(secretFile, "s3cret-pw\n");
    await ok(
      ["device", "add", "lab", "--host", "http://10.0.0.5", "--device-id", "abc", "--os", "win", "--password-file", secretFile, "--default"],
      { env },
    );
    const list = await okJson(["device", "list"], { env });
    assert.deepEqual([list.defaultDevice, list.devices.length], ["lab", 1]);
    const shown = await okJson(["device", "show", "lab"], { env });
    assert.deepEqual([shown.targetOs, shown.passwordFile, shown.default], ["windows", secretFile, true]);

    for (const bad of [
      ["--password", "hunter2"],
      ["--password=hunter2"],
      ["--password-file", "hunter2"],
      ["--token", "hunter2"],
    ]) {
      const res = await cli(["device", "add", "x", "--host", "http://h", ...bad], { env });
      assert.equal(res.code, 2, bad.join(" "));
      assert.ok(!(res.out + res.err).includes("hunter2"), res.err);
    }
    const raw = fs.readFileSync(config, "utf8");
    assert.ok(!raw.includes("s3cret-pw") && !raw.includes("hunter2"));

    // The profile's OS is the default for commands.
    assert.equal((await okJson(["paste-utf8", "가", "--dry-run"], { env })).os, "windows");
    await ok(["device", "remove", "lab"], { env });
    assert.deepEqual((await okJson(["device", "list"], { env })).devices, []);
    assert.equal((await cli(["device", "show", "lab"], { env })).code, 1);
  });

  it("plans push, paste-utf8 and type-ko without a connection", async () => {
    const src = file("push.bin");
    const data = Buffer.from("hello push\n".repeat(20));
    fs.writeFileSync(src, data);
    for (const target of ["linux", "macos", "windows"]) {
      const plan = await okJson(["push", "--file", src, "--dest", "out.bin", "--os", target, "--compress", "none", "--chunk-size", "100", "--dry-run"]);
      assert.equal(plan.expectedMarker, `JK_PUSH_OK:${sha256(data)}`);
      assert.equal(plan.chunks.length, plan.totalChunks);
      assert.ok(plan.totalChunks > 1);

      const text = "안녕하세요 🎉";
      const paste = await okJson(["paste-utf8", text, "--os", target, "--dry-run"]);
      assert.equal(paste.sha256, sha256(text));
      assert.ok(paste.commands.every((c: string) => /^[\x20-\x7e]+$/.test(c)));
      assert.ok(paste.commands[0].includes(Buffer.from(text).toString("base64")));
    }
    const only = await okJson(["push", "--file", src, "--dest", "o", "--chunk-size", "20", "--compress", "none", "--only-chunks", "2,0,2", "--dry-run"]);
    assert.deepEqual(only.chunks.map((c: { index: number }) => c.index), [0, 2]);
    const staged = await okJson(["push", "--file", src, "--dest", "o", "--staging-dir", "/var/tmp", "--dry-run"]);
    assert.equal(staged.initCommand, `mkdir -p -m 700 '/var/tmp'/jk_${staged.transferId}`);
    assert.equal((await cli(["push", "--file", src, "--dest", "o", "--staging-dir", "/a\nid", "--dry-run"])).code, 2);

    const ko = await okJson(["type-ko", "한글 ok, 끝", "--auto-toggle", "--os", "windows", "--enter", "--dry-run"]);
    assert.equal(ko.ascii, "gksrmf ok, Rmx");
    assert.equal(ko.toggle.selected, "Hangeul");
    assert.deepEqual(ko.actions, [
      { toggle: "Hangeul" }, { keys: "gksrmf" }, { toggle: "Hangeul" }, { keys: " ok, " }, { toggle: "Hangeul" }, { keys: "Rmx" }, { keys: "\n" },
    ]);
    // A space does not need a toggle, and the final newline of a file is not an Enter.
    const stdin = await okJson(["type-ko", "--stdin", "--auto-toggle", "--start-hangul", "--dry-run"], { input: "가 나\n" });
    assert.deepEqual([stdin.actions, stdin.endsInHangul], [[{ keys: "rk sk" }], true]);
  });

  it("keeps the pushed chunks when finalizing fails", { skip: process.platform === "win32" }, () => {
    const data = Buffer.from("payload ".repeat(50));
    const dest = file("pushed.bin");
    const plan = createPushPlan(data, { destPath: dest, os: process.platform === "darwin" ? "macos" : "linux", chunkSize: 20 });
    const staging = `/tmp/jk_${plan.transferId}`;
    const sh = (cmd: string) => {
      try {
        return execFileSync("bash", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      } catch (err) {
        return String((err as { stdout: string }).stdout);
      }
    };
    try {
      sh(plan.initCommand);
      for (const c of plan.chunks.slice(1)) sh(c.command);
      assert.match(sh(finishCommand(plan, true)), /JK_PUSH_FAIL/);
      assert.ok(fs.existsSync(staging));
      sh(plan.chunks[0].command);
      assert.equal(sh(finishCommand(plan, true)).trim(), `JK_PUSH_OK:${plan.sha256}`);
      assert.deepEqual(fs.readFileSync(dest), data);
      assert.ok(!fs.existsSync(staging));
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it("round-trips pull-text through real python3", { skip: !python }, async () => {
    const src = file("log.txt");
    const content = "첫 줄\nsecond | line\n\n끝\n";
    fs.writeFileSync(src, content);
    const run = async (...flags: string[]) => {
      const { out } = await ok(["pull-text", "emit", "--path", src, "--os", "linux", ...flags]);
      return execFileSync("sh", ["-c", out], { encoding: "utf8" });
    };
    const outFile = file("log.out");
    const good = await okJson(["pull-text", "verify", "--stdin", "-o", outFile], { input: await run() });
    assert.equal(good.ok, true);
    assert.equal(fs.readFileSync(outFile, "utf8"), content);

    const part = await okJson(["pull-text", "verify", "--start", "2", "-o", outFile], { input: await run("--start", "2", "--count", "2") });
    assert.equal(part.ok, true);
    assert.equal(fs.readFileSync(outFile, "utf8"), "second | line\n\n");

    fs.writeFileSync(src, Buffer.from([0, 255, 10, 13, 9]));
    await ok(["pull-text", "verify", "--base64", "-o", outFile], { input: await run("--base64") });
    assert.deepEqual([...fs.readFileSync(outFile)], [0, 255, 10, 13, 9]);

    fs.writeFileSync(src, content);
    const captured = file("captured.txt");
    fs.writeFileSync(captured, (await run()).replace("second", "sec0nd"));
    const missing = file("never.txt");
    const bad = await cli(["pull-text", "verify", "--input", captured, "-o", missing]);
    assert.equal(bad.code, 1);
    assert.deepEqual(JSON.parse(bad.out).missingLines, [2]);
    assert.ok(!fs.existsSync(missing));
  });

  it("decodes optical frames from an image, and from the emitted encoder", async () => {
    const data = Buffer.from("optical payload 광학");
    const png = (grid: Uint8Array) => {
      const { width, height, luma } = renderOpticalGridToLuma(grid, 48, 28, { canvasWidth: 800, canvasHeight: 450 });
      return encodePng(width, height, Uint8Array.from({ length: luma.length * 3 }, (_, i) => luma[Math.floor(i / 3)]));
    };
    const image = file("frame.png");
    const out = file("frame.out");
    fs.writeFileSync(image, png(encodeOpticalPayload(data).frames[0]));
    const res = await okJson(["pull-optical", "decode-image", image, "-o", out]);
    assert.deepEqual([res.complete, res.sha256], [true, sha256(data)]);
    assert.deepEqual(fs.readFileSync(out), data);

    const html = await ok(["pull-optical", "emit-encoder", "--mode", "html"]);
    assert.match(html.out, /^<!doctype html>[\s\S]*<\/html>\s*$/);
    const ps = file("enc.ps1");
    await ok(["pull-optical", "emit-encoder", "--mode", "ansi", "--os", "windows", "-o", ps]);
    assert.match(fs.readFileSync(ps, "utf8"), /PowerShell/);

    if (python) {
      const enc = file("enc.py");
      await ok(["pull-optical", "emit-encoder", "--mode", "ansi", "--os", "linux", "-o", enc]);
      const screen = execFileSync("python3", [enc, "--base64", data.toString("base64")], { input: "q\n", encoding: "utf8" });
      const rows = screen.split("\n").slice(2, 30).map((line) => [...line.matchAll(/\x1b\[4([07])m {2}/g)].slice(2, 50));
      const grid = Uint8Array.from(rows.flatMap((r) => r.map((m) => (m[1] === "0" ? 1 : 0))));
      assert.equal(grid.length, 48 * 28);
      fs.writeFileSync(image, png(grid));
      assert.equal((await okJson(["pull-optical", "decode-image", image])).sha256, sha256(data));
    }
  });

  it("rejects bad arguments with exit code 2 before connecting", async () => {
    const h = ["--host", "http://127.0.0.1:1"];
    const cases = [
      ...["0", "-1", "21", "x", "1.5"].map((c) => ["mouse", "click", "100", "100", "-c", c]),
      ["mouse", "click", "1"],
      ["mouse", "click", "1", "2", "-b", "none"],
      ["mouse", "rel", "1", "x"],
      ["mouse", "fly", "1", "1"],
      ["media", "mount-url", "ftp://x", "BAD"],
      ["media", "mount-url", "ftp://x/a.iso"],
      ["media", "mount-url", "http://x/a.iso", "cdrom"],
      ["media", "delete", "../x"],
      ["media", "download", "file:///etc/passwd", "x"],
      ["wol", "send", "not-a-mac"],
      ["wol", "send", "aa:bb-cc:dd:ee:ff"],
      ["wol", "set", '[{"name":"x","macAddress":"zz"}]'],
      ["jiggler", "config", "--jitter", "101"],
      ["wait", "--area", "nowhere"],
      ["record"],
      ["snap", "--region", "0,0,64,64"],
      ["snap", "--http"],
      ["type", "-l", "en-US", "한글"],
      ["type", "-l", "xx-XX", "a"],
      ["type", "--protocol", "typetext", "-l", "en-US", "a"],
      ["type", "--fix-capslock", "--strict-capslock", "a"],
      ["type", "--speed", "warp", "a"],
      ["key", "-l", "en-US", "ctrl+nokey"],
      ["key", "nokey"],
      ["key", "constructor"],
      ["wake", "--host", ""],
      ["type-ko", "🎉"],
      ["push", "--file", "/nonexistent", "--dest", "x"],
      ["pull-optical", "emit-encoder", "--mode", "pdf"],
      ["pull-optical", "capture", "-o", "x", "--cols", "3"],
      ["device", "add", "x"],
      ["bogus"],
    ];
    const results = await Promise.all(cases.map((args) => cli([...args, ...(args[0] === "device" ? [] : h)])));
    results.forEach((res, i) => assert.equal(res.code, 2, `${cases[i].join(" ")}: ${res.err}`));
    assert.equal((await cli(["info"])).code, 2);
  });
});

function createUpstream() {
  const log = {
    macros: [] as MacroStep[][],
    pointer: [] as Array<[number, number, number]>,
    rel: [] as Array<[number, number, number]>,
    wheel: [] as Array<[number, number]>,
    rpc: [] as Array<{ method: string; params?: Record<string, unknown> }>,
    typed: [] as string[],
    cancels: 0,
  };
  const state = {
    capsLock: false,
    stuckCaps: false,
    frame: encodePcmKeyframe(320, 192, () => 40),
    rpc: {} as Record<string, (params?: Record<string, unknown>) => unknown>,
    onText: undefined as ((text: string) => void) | undefined,
  };
  const listeners = new Set<(au: H264AccessUnit) => void>();
  const timer = setInterval(() => {
    const [, sps, pps, idr] = state.frame.toString("latin1").split("\0\0\0\x01").map((n) => Buffer.from(n, "latin1"));
    if (state.frame.length < 200_000) {
      for (const l of listeners) l({ sps, pps, nals: [idr], isKeyframe: true, annexB: state.frame });
    }
  }, 40);
  const session: ProxyUpstreamSession = {
    async rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      log.rpc.push({ method, params });
      if (state.rpc[method]) return (await state.rpc[method](params)) as T;
      if (method === "getVideoState") return { ready: true, width: 320, height: 192, fps: 30 } as T;
      if (method === "getKeyboardLayout") return "en-US" as T;
      return null as T;
    },
    async sendMacro(steps) {
      log.macros.push(steps);
      if (steps[0].keys[0] === 0x39 && !state.stuckCaps) state.capsLock = !state.capsLock;
      state.onText?.(typedText(steps));
    },
    async sendTypeText(text) {
      log.typed.push(text);
    },
    cancelMacro: () => void log.cancels++,
    sendRelativeMouse: (dx, dy, b = 0) => void log.rel.push([dx, dy, b]),
    sendWheelHid: (dy, dx = 0) => void log.wheel.push([dy, dx]),
    getLedState: async () => ({
      raw: 0, numLock: false, capsLock: state.capsLock, scrollLock: false, compose: false, kana: false, shift: false,
    }),
    sendPointer: (x, y, b) => void log.pointer.push([x, y, b]),
    sendKeyboardReport() {},
    captureKeyframe: async () => state.frame,
    requestKeyframe() {},
    onVideoFrame(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    onDisconnect: () => () => {},
    isConnected: () => true,
    close: async () => clearInterval(timer),
  };
  return { session, log, state };
}

describe("CLI bundle through a proxy", () => {
  let counter = 0;

  async function withProxy(
    fn: (ctx: ReturnType<typeof createUpstream> & { host: string[]; url: string; texts: () => string[] }) => Promise<void>,
    opts: Partial<ProxyServerOptions> = {},
  ): Promise<void> {
    const upstream = createUpstream();
    // Commands find the proxy through its registry file, by this URL. Nothing listens on it.
    const url = `http://127.0.0.1:1/${process.pid}-${Date.now()}-${++counter}`;
    const server = new JetKvmProxyServer({ baseUrl: url, idleTimeoutMs: 0, sessionFactory: async () => upstream.session, ...opts });
    await server.start();
    try {
      await fn({ ...upstream, host: ["--host", url], url, texts: () => upstream.log.macros.map(typedText) });
    } finally {
      await server.stop();
    }
  }

  it("cancels, moves, drags and scrolls", async () => {
    await withProxy(async ({ host, log }) => {
      assert.deepEqual(await okJson(["cancel", ...host]), { cancelled: true });
      assert.equal(log.cancels, 1);

      await ok(["mouse", "rel", "300", "-200", ...host]);
      assert.deepEqual(log.rel, [[100, -67, 0], [100, -66, 0], [100, -67, 0]]);
      log.rel.length = 0;
      await ok(["mouse", "rel", "-5", "5", "-b", "left", ...host]);
      assert.deepEqual(log.rel, [[-5, 5, 1], [0, 0, 0]]);

      await ok(["mouse", "scroll", "200", "--dx", "-150", ...host]);
      assert.deepEqual(log.wheel, [[100, -75], [100, -75]]);
      log.wheel.length = 0;
      await ok(["mouse", "scroll", "-3", "--repeat", "2", ...host]);
      assert.deepEqual(log.wheel, [[-3, 0], [-3, 0]]);

      const res = await okJson(["mouse", "drag", "0", "0", "320", "192", "-b", "back", "--steps", "4", "--step-delay", "1", "--json", ...host]);
      assert.deepEqual(res, { ok: true });
      assert.deepEqual(log.pointer.map((p) => p[2]), [0, 8, 8, 8, 8, 8, 8, 0]);
      assert.deepEqual([log.pointer[0], log.pointer.at(-1)], [[0, 0, 0], [32767, 32767, 0]]);

      log.pointer.length = 0;
      await ok(["mouse", "click", "-n", "-c", "2", "-b", "right", "1", "0", ...host]);
      await ok(["mouse", "down", "0", "0", ...host]);
      await ok(["mouse", "up", "0", "0", ...host]);
      assert.deepEqual(log.pointer.map((p) => p[2]), [2, 0, 2, 0, 0, 1, 0]);
    });
  });

  it("wakes, jiggles, and sends WOL and display commands", async () => {
    await withProxy(async ({ host, log, state }) => {
      const sent = (method: string) => log.rpc.filter((c) => c.method === method).map((c) => c.params);
      await ok(["wake", ...host]);
      assert.equal(sent("wakeHost").length, 1);

      const config = { inactivity_limit_seconds: 60, jitter_percentage: 25, schedule_cron_tab: "0 * * * * *", timezone: "UTC" };
      state.rpc.getJigglerState = () => true;
      state.rpc.getJigglerConfig = () => config;
      assert.deepEqual(await okJson(["jiggler", "status", ...host]), { enabled: true, config });
      await ok(["jiggler", "off", ...host]);
      assert.deepEqual(sent("setJigglerState"), [{ enabled: false }]);
      await ok(["jiggler", "config", "--inactivity", "20", ...host]);
      assert.deepEqual(sent("setJigglerConfig"), [{ jigglerConfig: { ...config, inactivity_limit_seconds: 20 } }]);

      await ok(["wol", "send", "AA-bb-cc-dd-ee-ff", ...host]);
      assert.deepEqual(sent("sendWOLMagicPacket"), [{ macAddress: "AA-bb-cc-dd-ee-ff" }]);
      const devices = [{ name: "pc", macAddress: "aa:bb:cc:dd:ee:ff" }];
      await ok(["wol", "set", JSON.stringify(devices), ...host]);
      assert.deepEqual(sent("setWakeOnLanDevices"), [{ params: { devices } }]);

      state.rpc.getKeyboardTargetSystem = () => {
        throw new Error("RPC error (-32601): Method not found");
      };
      const info = await okJson(["info", ...host]);
      assert.deepEqual(info.getKeyboardTargetSystem, { error: "RPC error (-32601): Method not found" });
      // An answer of null is not an error.
      assert.deepEqual([info.getVirtualMediaState, info.getVideoState.ready], [null, true]);

      state.rpc.getStorageSpace = state.rpc.listStorageFiles = () => {
        throw new Error("RPC error (-32603): no TF card");
      };
      const error = "RPC error (-32603): no TF card";
      assert.deepEqual(await okJson(["media", "status", ...host]), { mounted: null, space: { error }, files: { error } });
    });
  });

  it("records the screen, and remuxes to MP4", async () => {
    await withProxy(async ({ host }) => {
      const raw = file("rec.h264");
      const res = await okJson(["record", "-o", raw, "--duration", "300ms", ...host]);
      assert.ok(res.frameCount >= 2);
      assert.equal(fs.statSync(raw).size, res.bytes);
      if (ffmpeg) {
        const mp4 = file("rec.mp4");
        const res2 = await okJson(["record", "-o", mp4, "--duration", "300ms", ...host]);
        assert.equal(res2.format, "mp4");
        assert.equal(fs.readFileSync(mp4).toString("latin1", 4, 8), "ftyp");
      }
      assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.includes(".part.")), []);

      // Ctrl-C ends the recording early but keeps it.
      const early = start(["record", "-o", file("early.h264"), "--duration", "60s", ...host]);
      await new Promise((r) => setTimeout(r, 1000));
      early.child.kill("SIGINT");
      const done = await early.result;
      assert.equal(done.code, 0, done.err);
      assert.ok(JSON.parse(done.out).frameCount > 0);

      // The proxy got a time limit, so it does not record forever if the command is killed.
      const seen: unknown[] = [];
      const original = JetKvmProxyServer.prototype as unknown as { startRecorder: (file: string, ms: number) => void };
      const { startRecorder } = original;
      original.startRecorder = function (out, ms) {
        seen.push(ms);
        startRecorder.call(this, out, ms);
      };
      try {
        await ok(["record", "-o", raw, "--duration", "200ms", ...host]);
      } finally {
        original.startRecorder = startRecorder;
      }
      assert.deepEqual(seen, [5200]);
    });
  });

  it("waits for a region to settle, and takes snapshots", async () => {
    await withProxy(async ({ host, state }) => {
      const wait = start(["wait", file("w.png"), "--area", "left", "--settle", "200ms", "--interval", "30ms", "-t", "15s", "--json", ...host]);
      await new Promise((r) => setTimeout(r, 1200));
      state.frame = encodePcmKeyframe(320, 192, (x) => (x < 160 ? 200 : 40));
      const res = await wait.result;
      assert.equal(res.code, 0, res.err);
      assert.deepEqual(JSON.parse(res.out), { path: file("w.png"), width: 320, height: 192, diff: "1.0000" });
      assert.equal((await ok(["snap", file("s.png"), ...host])).out, `${file("s.png")} 320x192\n`);
    });
  });

  it("types with CapsLock handling, protocols and the device's layout", async () => {
    await withProxy(async ({ host, log, state, texts }) => {
      await ok(["type", "-e", "Hi\\n", ...host]);
      assert.deepEqual(texts(), ["Hi\n"]);
      assert.deepEqual(log.macros[0].slice(0, 2).map((s) => s.delayMs), [20, 20]);
      await ok(["type", "a", "--speed", "turbo", "--hold", "7", ...host]);
      assert.deepEqual(log.macros[1].map((s) => s.delayMs), [7, 6]);
      await ok(["type", "한글", "--protocol", "typetext", ...host]);
      assert.deepEqual(log.typed, ["한글"]);
      log.macros.length = 0;
      await ok(["type", "--enter", "a\\n", ...host]);
      await ok(["type", "-e", "b\\n", "--enter", ...host]);
      await ok(["type", "", "--enter", ...host]);
      assert.deepEqual(texts(), ["a\\n\n", "b\n\n", "\n"]);
      await ok(["type", "c", "--enter", "--protocol", "typetext", ...host]);
      assert.equal(log.typed.at(-1), "c\n");

      log.macros.length = 0;
      state.capsLock = true;
      assert.match((await ok(["type", "a", ...host])).err, /CapsLock is on/);
      assert.equal((await ok(["type", "a", "--ignore-capslock", ...host])).err, "");
      const strict = await cli(["type", "b", "--strict-capslock", ...host]);
      assert.equal(strict.code, 1);
      assert.deepEqual(texts(), ["a", "a"]);
      await ok(["type", "c", "--fix-capslock", ...host]);
      assert.deepEqual(texts().slice(2), ["<0:57>", "c"]);
      state.capsLock = state.stuckCaps = true;
      assert.equal((await cli(["type", "d", "--fix-capslock", ...host])).code, 1);
      assert.ok(!texts().includes("d"));
      state.capsLock = state.stuckCaps = false;

      // Never fall back to en-US silently.
      log.macros.length = 0;
      state.rpc.getKeyboardLayout = () => "de_DE";
      state.rpc.getKeyboardLayoutData = () => ({ chars: { z: [{ key: "KeyY" }] } });
      await ok(["type", "z", ...host]);
      await ok(["key", "ctrl+z", "enter", "RightAlt", ...host]);
      assert.deepEqual(log.macros.map((m) => m[0].keys), [[0x1c], [0x1c]]);
      state.rpc.getKeyboardLayoutData = () => null;
      const failed = await cli(["type", "z", ...host]);
      assert.equal(failed.code, 1);
      assert.match(failed.err, /de-DE/);
      await ok(["key", "Hangeul", ...host]);
      assert.equal(log.macros.at(-1)![0].keys[0], 0x90);
    });
  });

  it("types Korean and pastes UTF-8", async () => {
    await withProxy(async ({ host, texts, log }) => {
      const res = await okJson(["type-ko", "한a", "--os", "linux", "--auto-toggle", ...host]);
      assert.equal(res.toggles, 2);
      assert.deepEqual(texts(), ["<2:44>gks<2:44>a"]);
      log.macros.length = 0;
      await ok(["paste-utf8", "--stdin", "--os", "macos", "--paste", ...host], { input: "클립보드" });
      const typed = texts();
      assert.match(typed[0], new RegExp(`${Buffer.from("클립보드").toString("base64")}.*pbcopy\n$`));
      assert.deepEqual(log.macros[1][0], { modifier: 8, keys: [0x19], delayMs: 50 });
    });
  });

  it("pushes a file, resumes it, and stops on CapsLock", async () => {
    await withProxy(async ({ host, texts, log, state }) => {
      const src = file("p.bin");
      const data = Buffer.from(Array.from({ length: 90 }, (_, i) => i));
      fs.writeFileSync(src, data);
      const resume = file("resume.json");
      const args = ["push", "--file", src, "--dest", "/tmp/x", "--os", "linux", "--compress", "none", "--chunk-size", "40", "--speed", "turbo", "--resume-file", resume, ...host];

      state.capsLock = true;
      const blocked = await cli(args);
      assert.equal(blocked.code, 1);
      assert.equal(log.macros.length, 0);
      state.capsLock = false;

      const res = await okJson(args);
      assert.deepEqual([res.expectedMarker, res.typedChunks, res.verified], [`JK_PUSH_OK:${sha256(data)}`, [0, 1, 2], false]);
      const plan = createPushPlan(data, { destPath: "/tmp/x", os: "linux", compress: "none", chunkSize: 40 });
      assert.deepEqual(texts(), [plan.initCommand, ...plan.chunks.map((c) => c.command), finishCommand(plan, true)].map((c) => `${c}\n`));

      const saved = JSON.parse(fs.readFileSync(resume, "utf8"));
      assert.deepEqual(saved.completedChunks, [0, 1, 2]);
      fs.writeFileSync(resume, JSON.stringify({ ...saved, completedChunks: [0, 2] }));
      assert.deepEqual((await okJson(args)).typedChunks, [1]);
      assert.deepEqual((await okJson([...args, "--only-chunks", "2"])).typedChunks, [2]);
    });
  });

  it("captures optical frames and requests the ones it missed", async () => {
    await withProxy(async ({ host, state, session }) => {
      const data = Buffer.from(Array.from({ length: 700 }, (_, i) => (i * 7919) % 251));
      const { frames } = encodeOpticalPayload(data, { compress: "none" });
      assert.ok(frames.length > 4);
      let index = 0;
      const requests: number[] = [];
      const show = () => {
        const { luma, width } = renderOpticalGridToLuma(frames[index], 48, 28, { cellPx: 8 });
        state.frame = encodePcmKeyframe(416, 256, (x, y) => luma[y * width + x]);
      };
      state.rpc.getVideoState = () => ({ ready: true, width: 416, height: 256, fps: 30 });
      state.onText = (text) => {
        const line = text.trim();
        if (line === "n") {
          index = (index + (index === 1 ? 2 : 1)) % frames.length; // Frame 2 gets lost.
        } else {
          index = Number(line);
          requests.push(index);
        }
        show();
      };
      show();
      const out = file("optical.out");
      const res = await okJson(["pull-optical", "capture", "-o", out, "--interval", "10", "--timeout", "60s", ...host]);
      assert.deepEqual([res.sha256, res.totalFrames, res.arqRequests], [sha256(data), frames.length, 1]);
      assert.deepEqual(requests, [2]);
      assert.deepEqual(fs.readFileSync(out), data);

      // The device types the keys but does not confirm them, or drops them: the screen decides what is next.
      const { sendMacro } = session;
      const limits: Array<number | undefined> = [];
      const unconfirmed = (typed: boolean) => async (steps: MacroStep[], isPaste: boolean, timeoutMs?: number) => {
        limits.push(timeoutMs);
        if (typed || limits.length % 2 === 0) await sendMacro.call(session, steps, isPaste, timeoutMs);
        throw new Error(`timed out (${timeoutMs}ms): waiting for keyboard macro completion`);
      };
      for (const typed of [true, false]) {
        session.sendMacro = unconfirmed(typed);
        index = 0;
        show();
        const again = await okJson(["pull-optical", "capture", "-o", out, "--interval", "10", "--timeout", "60s", ...host]);
        assert.equal(again.sha256, sha256(data));
      }
      assert.ok(limits.length > 0 && limits.every((ms) => ms === 5000), String(limits));

      // A lost connection is still final.
      session.sendMacro = async () => {
        throw new Error("session disconnected: ICE state: failed");
      };
      index = 0;
      show();
      const gone = await cli(["pull-optical", "capture", "-o", file("never.out"), "--interval", "10", "--timeout", "60s", ...host]);
      assert.equal(gone.code, 1);
      assert.match(gone.err, /session disconnected: ICE state: failed/);
      session.sendMacro = sendMacro;

      state.onText = undefined;
      const stuck = await cli(["pull-optical", "capture", "-o", file("never.out"), "--interval", "10", "--max-arq", "1", ...host]);
      assert.equal(stuck.code, 1);
      assert.match(stuck.err, /Gave up after 1 frame requests/);
      assert.ok(!fs.existsSync(file("never.out")));

      // A lost connection ends the capture at once instead of at the timeout.
      let captures = 0;
      session.captureKeyframe = async () => {
        captures++;
        throw new Error("session is disconnected");
      };
      const lost = await cli(["pull-optical", "capture", "-o", file("never.out"), "--interval", "10", "--timeout", "60s", ...host]);
      assert.equal(lost.code, 1);
      assert.match(lost.err, /Optical capture failed: session is disconnected/);
      assert.equal(captures, 1);
    });
  });

  it("mounts local files until the hold ends or Ctrl-C, and leaves other media alone", async () => {
    await withProxy(async ({ host, log, state }) => {
      const dir = file("iso");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "읽기.txt"), "hello");
      let mounted: { url?: string; filename?: string } | null = null;
      let magic = "";
      state.rpc.mountWithHTTP = async (params) => {
        const res = await fetch(String(params!.url), { headers: { Range: "bytes=32769-32773" } });
        magic = await res.text();
        mounted = { url: String(params!.url) };
      };
      state.rpc.getVirtualMediaState = () => mounted;
      state.rpc.unmountImage = () => void (mounted = null);
      const lines = (out: string) => out.trim().split("\n").map((l) => JSON.parse(l));

      const held = lines((await ok(["media", "push", dir, "--hold", "100ms", ...host])).out);
      assert.equal(magic, "CD001");
      assert.deepEqual([held[0].mode, held[0].files, held[1]], ["CDROM", 1, { unmounted: true, requests: 1 }]);
      assert.equal(mounted, null);
      await assert.rejects(fetch(held[0].mounted));

      const run = start(["media", "push", dir, "--mode", "Disk", ...host]);
      while (!run.out().includes("\n")) await new Promise((r) => setTimeout(r, 20));
      run.child.kill("SIGTERM");
      const stopped = await run.result;
      assert.equal(stopped.code, 0, stopped.err);
      assert.equal(lines(stopped.out)[1].unmounted, true);

      const unmounts = () => log.rpc.filter((c) => c.method === "unmountImage").length;
      const before = unmounts();
      // Media from storage has no URL.
      for (const other of [{ url: "http://someone/else.iso" }, { filename: "a.img" }, null]) {
        const swapped = start(["media", "push", dir, "--hold", "500ms", ...host]);
        while (!swapped.out().includes("\n")) await new Promise((r) => setTimeout(r, 20));
        mounted = other;
        assert.equal(lines((await swapped.result).out)[1].unmounted, false);
        assert.equal(mounted, other);
      }
      const unknown = start(["media", "push", dir, "--hold", "500ms", ...host]);
      while (!unknown.out().includes("\n")) await new Promise((r) => setTimeout(r, 20));
      state.rpc.getVirtualMediaState = () => {
        throw new Error("state unavailable");
      };
      const failed = await unknown.result;
      assert.equal(failed.code, 1);
      assert.match(failed.err, /Could not unmount the image \(.*state unavailable/);
      state.rpc.mountWithHTTP = () => {
        throw new Error("another virtual media is already mounted");
      };
      assert.equal((await cli(["media", "push", dir, "--hold", "1s", ...host])).code, 1);
      assert.equal(unmounts(), before);

      state.rpc.checkMountUrl = () => ({ usable: false, reason: "no Range support" });
      assert.match((await cli(["media", "mount-url", "http://x/a.iso", "Disk", ...host])).err, /no Range support/);
      await ok(["media", "mount-storage", "a.img", "Disk", ...host]);
      assert.deepEqual(log.rpc.at(-1), { method: "mountWithStorage", params: { filename: "a.img", mode: "Disk" } });
    });
  });

  it("finds the proxy by device ID from a profile, without showing its token", async () => {
    const deviceId = `cli-test-${process.pid}`;
    await withProxy(
      async ({ log }) => {
        const env = { JKVM_CONFIG: file("by-id.json") };
        await ok(["device", "add", "lab", "--host", "http://127.0.0.2:1", "--device-id", deviceId], { env });
        const res = await ok(["wake", "--device", "lab", "-v"], { env });
        assert.match(res.err, /routing via local proxy/);
        assert.ok(!res.err.includes("token"));
        assert.ok(log.rpc.some((c) => c.method === "wakeHost"));
      },
      { deviceId },
    );
  });
});

describe("CLI bundle over the HTTP API", () => {
  it("uses the token for RPC, screenshots and uploads, and never shows secrets", async () => {
    const TOKEN = "jk_test_token_123456";
    const PASSWORD = "pass-word-987";
    const seen: Array<{ url: string; auth?: string; cookie?: string; body: Buffer }> = [];
    // SOF0: 8 bit, 32 high, 64 wide.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 32, 0, 64, 1, 1, 0x11, 0, 0xff, 0xd9]);
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      seen.push({ url: req.url!, auth: req.headers.authorization, cookie: req.headers.cookie, body });
      if (req.url === "/auth/login-local") {
        const good = JSON.parse(body.toString()).password === PASSWORD;
        res.writeHead(good ? 200 : 401, { "Set-Cookie": "authToken=cookie1; Path=/" }).end(good ? "{}" : `bad: ${body}`);
      } else if (req.url!.startsWith("/storage/upload")) {
        res.end("{}");
      } else if (req.url!.startsWith("/api/screenshot")) {
        res.writeHead(200, { "Content-Type": "image/jpeg" }).end(jpeg);
      } else {
        const { id, method } = JSON.parse(body.toString());
        const results: Record<string, unknown> = {
          getDeviceID: "abc",
          startStorageFileUpload: { alreadyUploadedBytes: 4, dataChannel: "upload_1" },
        };
        const known = Object.hasOwn(results, method) || method === "wakeHost";
        const reply = known ? { result: results[method] ?? null } : { error: { code: -32601, message: `no ${req.headers.authorization}` } };
        res.end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const host = ["--host", `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
    const tokenFile = file("token");
    const passwordFile = file("password");
    fs.writeFileSync(tokenFile, `${TOKEN}\n`);
    fs.writeFileSync(passwordFile, `${PASSWORD}\n`);
    const env = { JKVM_TOKEN_FILE: tokenFile, JKVM_PASSWORD_FILE: passwordFile };
    try {
      await ok(["wake", ...host, "--token", TOKEN]);
      assert.equal(seen.at(-1)!.auth, `Bearer ${TOKEN}`);
      const info = await ok(["info", ...host], { env });
      assert.equal(JSON.parse(info.out).getDeviceID, "abc");
      assert.ok(!info.out.includes(TOKEN));
      const failed = await cli(["rpc", "nope", ...host, "-v"], { env });
      assert.equal(failed.code, 1);
      assert.ok(!(failed.out + failed.err).includes(TOKEN));

      const shot = file("shot.jpg");
      assert.equal((await ok(["snap", "--http", "--region", "0,0,64,32", shot, ...host], { env })).out, `${shot} 64x32\n`);
      assert.equal(seen.at(-1)!.url, "/api/screenshot?region=0,0,64,32");
      assert.match((await ok(["snap", "--http", shot, ...host], { env })).err, /capped at 1280x720/);

      const src = file("disk.img");
      fs.writeFileSync(src, "0123456789");
      const up = await okJson(["media", "upload", src, ...host], { env });
      assert.deepEqual([up.bytesSent, up.resumedFrom], [6, 4]);
      const upload = seen.at(-1)!;
      assert.deepEqual([upload.url, upload.cookie, upload.body.toString()], ["/storage/upload?uploadId=upload_1", "authToken=cookie1", "456789"]);

      const wrong = file("wrong");
      fs.writeFileSync(wrong, "wrong-secret-1");
      const denied = await cli(["media", "upload", src, ...host], { env: { ...env, JKVM_PASSWORD_FILE: wrong } });
      assert.equal(denied.code, 1);
      assert.match(denied.err, /401/);
      assert.ok(!denied.err.includes("wrong-secret-1"));
    } finally {
      server.close();
    }
  });
});
