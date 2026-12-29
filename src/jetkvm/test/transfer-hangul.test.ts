import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  TargetOs,
  buildClipboardPlan,
  decomposeHangulToQwerty,
  getHangulTogglePreset,
  normalizeTargetOs,
} from "../src/hangul.js";
import { textToMacroSteps } from "../src/hid.js";
import {
  PushPlan,
  PushResumeState,
  SPEED_PROFILES,
  buildPullTextCommand,
  crc32Hex,
  createPushPlan,
  loadPushResumeState,
  normalizeSpeedProfile,
  savePushResumeState,
  sha256Hex,
  sha256Prefix8,
  verifyPullText,
} from "../src/transfer.js";

const ALL_OS: TargetOs[] = ["linux", "macos", "windows"];
const HOST_OS: TargetOs = process.platform === "darwin" ? "macos" : "linux";
const noPosix = process.platform === "win32" ? "needs a POSIX sh" : false;
const noPython =
  noPosix || (spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed");

let tmp = "";
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jk-test-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function sh(script: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", maxBuffer: 1 << 26, ...opts });
  if (r.error) throw r.error;
  return r;
}

/** Commands are typed over HID: one line, en-US characters only. */
function assertTypeable(command: string) {
  assert.doesNotMatch(command, /[\r\n\t]/);
  assert.doesNotThrow(() => textToMacroSteps(command, "en-US"));
}

describe("Hangul decomposition", () => {
  const keys = (s: string) => decomposeHangulToQwerty(s).ascii;

  it("normalizes target OS names and exposes toggle presets", () => {
    const names = ["win", "Windows", "mac", "macos", "darwin", " linux "].map((n) => normalizeTargetOs(n));
    assert.deepEqual(names, ["windows", "windows", "macos", "macos", "macos", "linux"]);
    assert.throws(() => normalizeTargetOs("beos"), /Unsupported target OS "beos"/);
    assert.throws(() => normalizeTargetOs(), /Unsupported target OS/);
    assert.deepEqual(
      ALL_OS.map((o) => getHangulTogglePreset(o)).map((p) => [p.os, p.primary, p.alternatives]),
      [
        ["linux", "Shift+Space", ["Hangeul", "RightAlt"]],
        ["macos", "CapsLock", ["Ctrl+Space"]],
        ["windows", "Hangeul", ["RightAlt"]],
      ],
    );
  });

  it("maps initials, vowels, compound vowels, final clusters and compatibility jamo", () => {
    assert.equal(keys("한글"), "gksrmf");
    assert.equal(keys("닭값"), "ekfrrkqt");
    assert.equal(keys("까따빠싸짜"), "RkEkQkTkWk");
    assert.equal(keys("아애야얘어에여예오요우유으이"), "dkdodidOdjdpdudPdhdydndbdmdl");
    assert.equal(keys("와왜외워웨위의"), "dhkdhodhldnjdnpdnldml");
    assert.equal(
      keys("갃갅갆갉갊갋갌갍갎갏값"),
      ["rt", "sw", "sg", "fr", "fa", "fq", "ft", "fx", "fv", "fg", "qt"].map((f) => `rk${f}`).join(""),
    );
    assert.equal(
      keys("ㄱㄲㄳㄴㄵㄶㄷㄸㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅃㅄㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"),
      "rRrtsswsgeEffrfafqftfxfvfgaqQqttTdwWczxvg",
    );
    assert.equal(keys("ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ"), "koiOjpuPhhkhohlynnjnpnlbmmll");
  });

  it("matches the Unicode NFD order for all 11,172 syllables", () => {
    const L = "r R s e E f a q Q t T d w W c z x v g".split(" ");
    const V = "k o i O j p u P h hk ho hl y n nj np nl b m ml l".split(" ");
    const T = "r R rt s sw sg e f fr fa fq ft fx fv fg a q qt t T d w c z x v g".split(" ");
    let count = 0;
    for (let cp = 0xac00; cp <= 0xd7a3; cp++, count++) {
      const ch = String.fromCharCode(cp);
      const nfd = ch.normalize("NFD");
      const expected =
        L[nfd.charCodeAt(0) - 0x1100] +
        V[nfd.charCodeAt(1) - 0x1161] +
        (nfd.length > 2 ? T[nfd.charCodeAt(2) - 0x11a8] : "");
      assert.equal(keys(ch), expected, ch);
    }
    assert.equal(count, 11172);
  });

  it("groups mixed text into segments and accepts NFD input", () => {
    assert.deepEqual(decomposeHangulToQwerty("Hello 세계!\n"), {
      ascii: "Hello tprP!\n",
      segments: [
        { kind: "ascii", text: "Hello ", keys: "Hello " },
        { kind: "hangul", text: "세계", keys: "tprP" },
        { kind: "ascii", text: "!\n", keys: "!\n" },
      ],
    });
    assert.deepEqual(decomposeHangulToQwerty(""), { ascii: "", segments: [] });
    assert.equal(keys("한글".normalize("NFD")), "gksrmf");
  });

  it("rejects characters that cannot be typed", () => {
    assert.throws(() => keys("漢"), /漢.*U\+6F22/);
    assert.throws(() => keys("a😀"), /😀.*U\+1F600/);
    assert.throws(() => keys("あ"), /あ.*U\+3042/);
    assert.throws(() => keys("\x1b"), /U\+001B/);
  });
});

describe("Clipboard plan", () => {
  const nasty = "한글 😀 'q' \"d\" $HOME `id` \\n !! %PATH%\r\n둘째 줄\n";

  it("builds a single ASCII command for each OS", () => {
    const b64 = Buffer.from(nasty).toString("base64");
    for (const target of ALL_OS) {
      const plan = buildClipboardPlan(nasty, target);
      assert.equal(plan.commands.length, 1);
      assert.ok(plan.commands[0].includes(`'${b64}'`));
      assertTypeable(plan.commands[0]);
      assert.equal(plan.pasteCombo, target === "macos" ? "Meta+v" : "Ctrl+v");
      assert.equal(plan.byteLength, Buffer.byteLength(nasty));
      assert.equal(plan.sha256, sha256Hex(nasty));
    }
    assert.match(buildClipboardPlan("x", "macos").commands[0], /base64 -D \|.* pbcopy$/);
    assert.match(
      buildClipboardPlan("x", "linux").commands[0],
      /base64 -d.*wl-copy.*xclip -selection clipboard.*xsel -b/,
    );
    assert.equal(
      buildClipboardPlan("x", "windows").commands[0],
      "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('eA==')) | Set-Clipboard",
    );
  });

  it("splits long text into bounded chunks", () => {
    const text = nasty.repeat(100);
    const b64 = Buffer.from(text).toString("base64");
    for (const target of ALL_OS) {
      const { commands } = buildClipboardPlan(text, target, { chunkSize: 500 });
      assert.equal(commands.length, Math.ceil(b64.length / 500) + 1);
      const parts = commands.slice(0, -1).map((c) => /'([^']*)'$/.exec(c)![1]);
      assert.equal(parts.join(""), b64);
      for (const c of commands) {
        assertTypeable(c);
        assert.ok(c.length < 700);
      }
    }
    assert.equal(buildClipboardPlan("a".repeat(1536), "linux").commands.length, 1);
    assert.equal(buildClipboardPlan("a".repeat(1537), "linux").commands.length, 3);
    assert.throws(() => buildClipboardPlan("x", "linux", { chunkSize: 0 }), /chunkSize/);
  });

  it("delivers exact bytes to the clipboard tool when run by sh", { skip: noPosix }, () => {
    // Stub tools on an otherwise empty PATH, so the real clipboard is never touched.
    const makeBin = (name: string, tools: Record<string, string>) => {
      const bin = path.join(tmp, name);
      fs.mkdirSync(bin);
      for (const [tool, body] of Object.entries(tools)) {
        fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      for (const real of ["base64", "cat"]) {
        fs.symlinkSync(sh(`command -v ${real}`).stdout.trim(), path.join(bin, real));
      }
      return bin;
    };
    const out = path.join(tmp, "clip.out");
    const run = (target: TargetOs, bin: string, text: string, chunkSize?: number) => {
      fs.rmSync(out, { force: true });
      return sh(buildClipboardPlan(text, target, { chunkSize }).commands.join("\n"), {
        env: { PATH: bin, OUT: out },
      });
    };
    const store = 'cat > "$OUT"';
    const setups: Array<[TargetOs, string]> = [
      ["linux", makeBin("bin-wayland", { "wl-copy": store })],
      // wl-copy is installed but fails, as in an X11 session.
      ["linux", makeBin("bin-x11", { "wl-copy": "exit 1", xclip: store })],
      ["linux", makeBin("bin-xsel", { xsel: store })],
    ];
    if (HOST_OS === "macos") setups.push(["macos", makeBin("bin-mac", { pbcopy: store })]);
    for (const [target, bin] of setups) {
      for (const [text, size] of [[nasty, undefined], [nasty.repeat(100), 500]] as const) {
        const r = run(target, bin, text, size);
        assert.equal(r.status, 0, `${bin}: ${r.stderr}`);
        assert.equal(fs.readFileSync(out, "utf8"), text);
      }
    }
    const none = makeBin("bin-none", {});
    for (const size of [undefined, 10]) {
      const r = run("linux", none, nasty, size);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /need wl-copy, xclip or xsel/);
    }
  });
});

describe("Push plan", () => {
  const text = Buffer.from("로그 line with 'quotes' and $vars\n".repeat(400));
  const binary = randomBytes(5000);

  it("computes checksums and speed profiles", () => {
    assert.equal(crc32Hex("123456789"), "cbf43926");
    assert.equal(crc32Hex(""), "00000000");
    assert.equal(sha256Prefix8("abc"), "ba7816bf");
    assert.equal(normalizeSpeedProfile(), "safe");
    assert.equal(normalizeSpeedProfile(" TURBO "), "turbo");
    assert.throws(() => normalizeSpeedProfile("warp"), /Unsupported speed profile/);
    assert.deepEqual(SPEED_PROFILES, {
      safe: { name: "safe", delayMs: 20, holdMs: 20, chunkDelayMs: 150 },
      fast: { name: "fast", delayMs: 10, holdMs: 10, chunkDelayMs: 80 },
      turbo: { name: "turbo", delayMs: 6, holdMs: 6, chunkDelayMs: 50 },
    });
  });

  it("selects compression automatically and chunks losslessly", () => {
    const decode = (p: PushPlan) => Buffer.from(p.chunks.map((c) => c.data).join(""), "base64");
    for (const target of ALL_OS) {
      const t = createPushPlan(text, { destPath: "a", os: target, chunkSize: 100 });
      const b = createPushPlan(binary, { destPath: "a", os: target, chunkSize: 100 });
      assert.equal(t.compressed, true);
      assert.equal(b.compressed, false);
      assert.deepEqual(gunzipSync(decode(t)), text);
      assert.deepEqual(decode(b), binary);
      assert.equal(b.rawBytes, 5000);
      assert.equal(b.encodedBytes, 6668);
      b.chunks.forEach((c, i) => {
        assert.equal(c.index, i);
        assert.equal(c.crc32, crc32Hex(c.data));
      });
      for (const p of [t, b]) {
        [p.initCommand, ...p.chunks.map((c) => c.command), p.finalizeCommand, p.cleanupCommand].forEach(assertTypeable);
      }
      const [safe, fast, turbo] = (["safe", "fast", "turbo"] as const).map((s) => b.estimatedSeconds(s));
      assert.ok(safe > fast && fast > turbo);
      // Measured on a Mini 0.5.26: about 55, 40 and 21 ms per character, plus the overhead per report and line.
      const chars = [b.initCommand, ...b.chunks.map((c) => c.command), b.finalizeCommand, b.cleanupCommand].join("\n").length + 1;
      [[safe, 55], [fast, 40], [turbo, 21]].forEach(([s, ms]) => {
        assert.ok(s >= (chars * ms) / 1000 && s < (chars * (ms + 5)) / 1000, `${s}s for ${chars} characters`);
      });
    }
    assert.equal(createPushPlan(text, { destPath: "a", os: "linux", compress: "none" }).compressed, false);
    assert.equal(createPushPlan(binary, { destPath: "a", os: "linux", compress: "gzip" }).compressed, true);
  });

  it("generates OS-specific commands with safe quoting", () => {
    const dest = "/tmp/it's $(id) `x`";
    const make = (target: TargetOs, compress: "gzip" | "none" = "gzip") =>
      createPushPlan(Buffer.from("hi"), { destPath: dest, os: target, compress, transferId: "T1" });
    const linux = make("linux");
    assert.equal(linux.chunks[0].command, `printf '%s' '${linux.chunks[0].data}' > /tmp/jk_T1/c0000`);
    assert.ok(linux.finalizeCommand.includes("'/tmp/it'\\''s $(id) `x`'"));
    assert.match(linux.finalizeCommand, /base64 -d \| gzip -d.*sha256sum.*JK_PUSH_OK:/);
    assert.match(make("macos").finalizeCommand, /base64 -D \| gzip -d.*shasum -a 256.*JK_PUSH_OK:/);
    assert.doesNotMatch(make("macos", "none").finalizeCommand, /gzip/);
    const win = make("windows");
    assert.equal(
      win.chunks[0].command,
      `[IO.File]::WriteAllText("$env:TEMP\\jk_T1\\c0000",'${win.chunks[0].data}')`,
    );
    assert.ok(win.finalizeCommand.includes("'/tmp/it''s $(id) `x`'"));
    assert.match(win.finalizeCommand, /FromBase64String.*GZipStream.*Get-FileHash -Algorithm SHA256.*JK_PUSH_OK:/);
    assert.doesNotMatch(make("windows", "none").finalizeCommand, /GZipStream/);

    for (const target of ALL_OS) {
      for (const bad of ["a\nid", "a\rid", "a\0", "a\tb", ""]) {
        assert.throws(() => createPushPlan(text, { destPath: bad, os: target }), /destPath/);
      }
      assertTypeable(createPushPlan(text, { destPath: "/tmp/한글 ‘x’.txt", os: target }).finalizeCommand);
    }
    assert.throws(() => createPushPlan(text, { destPath: "a", os: "linux", transferId: "../x" }), /transferId/);
    assert.throws(() => createPushPlan(text, { destPath: "a", os: "linux", chunkSize: 0 }), /chunkSize/);
  });

  it("stages chunks in another directory", () => {
    const make = (target: TargetOs, stagingDir?: string) =>
      createPushPlan(Buffer.from("hi"), { destPath: "/tmp/x", os: target, stagingDir, transferId: "T1" });
    assert.equal(make("linux", "/var/tmp/").initCommand, "mkdir -p -m 700 '/var/tmp'/jk_T1");
    assert.equal(make("macos", "~/a b").cleanupCommand, `rm -rf "$HOME"/'a b'/jk_T1`);
    assert.equal(make("linux", "~").initCommand, `mkdir -p -m 700 "$HOME"/jk_T1`);
    assert.equal(make("linux", "/").initCommand, "mkdir -p -m 700 /jk_T1");
    assert.equal(make("windows", "D:\\it's $x`\\").initCommand, "[void][IO.Directory]::CreateDirectory(\"D:\\it's `$x``\\jk_T1\")");
    assert.match(make("windows", "\\\\srv\\share").chunks[0].command, /WriteAllText\("\\\\srv\\share\\jk_T1\\c0000"/);
    for (const [target, dir] of [["linux", "/tmp/한글"], ["macos", "/tmp/한글"], ["windows", "C:\\한글"]] as Array<[TargetOs, string]>) {
      const plan = make(target, dir);
      [plan.initCommand, plan.chunks[0].command, plan.finalizeCommand, plan.cleanupCommand].forEach(assertTypeable);
    }
    for (const target of ALL_OS) {
      const root = target === "windows" ? "C:\\" : "/";
      for (const bad of [`${root}a\nid`, `${root}a\r`, `${root}a\0`, `${root}a\tb`, "", "relative", "-rf", "$env:TEMP"]) {
        assert.throws(() => make(target, bad), /stagingDir/, JSON.stringify(bad));
      }
    }
    // Another directory is another transfer, so a resume file cannot skip chunks that are not there.
    const id = (stagingDir?: string) => createPushPlan(binary, { destPath: "a", os: "linux", stagingDir }).transferId;
    assert.equal(new Set([id(), id("/var/tmp"), id("/opt")]).size, 3);
  });

  it("round-trips a file through another staging directory", { skip: noPosix }, () => {
    for (const name of ["it's $(touch pwned2) \"q\"", "한글 폴더"]) {
      const stagingDir = path.join(tmp, name);
      const destPath = path.join(tmp, "staged.bin");
      const plan = createPushPlan(binary, { destPath, os: HOST_OS, chunkSize: 2048, stagingDir });
      const r = sh([plan.initCommand, ...plan.chunks.map((c) => c.command), plan.finalizeCommand].join("\n"), { cwd: tmp });
      assert.deepEqual([r.stderr, r.stdout], ["", `JK_PUSH_OK:${plan.sha256}\n`]);
      assert.deepEqual(fs.readdirSync(stagingDir), [`jk_${plan.transferId}`]);
      assert.equal(sh(plan.cleanupCommand).status, 0);
      assert.deepEqual(fs.readdirSync(stagingDir), []);
    }
    assert.equal(fs.existsSync(path.join(tmp, "pwned2")), false);
  });

  it("keeps chunk names in glob order beyond 10,000 chunks", () => {
    const plan = createPushPlan(randomBytes(9000), { destPath: "a", os: "linux", chunkSize: 1 });
    assert.equal(plan.chunks.length, 12000);
    const names = plan.chunks.map((c) => /c\d+$/.exec(c.command)![0]);
    assert.deepEqual([...names].sort(), names);
  });

  it("round-trips files through a real sh", { skip: noPosix }, () => {
    const cases: Array<[Buffer, string]> = [
      [text, path.join(tmp, "plain.txt")],
      [binary, path.join(tmp, "it's a $(touch pwned) `touch pwned` \"q\".bin")],
      [binary, path.join(tmp, "한글 파일.bin")],
      [Buffer.alloc(0), path.join(tmp, "empty")],
      [binary, "-dash.bin"],
    ];
    for (const [data, destPath] of cases) {
      const plan = createPushPlan(data, { destPath, os: HOST_OS, chunkSize: 512 });
      const dir = `/tmp/jk_${plan.transferId}`;
      try {
        const r = sh([plan.initCommand, ...plan.chunks.map((c) => c.command), plan.finalizeCommand].join("\n"), {
          cwd: tmp,
        });
        assert.equal(r.stderr, "");
        assert.equal(r.stdout, `JK_PUSH_OK:${plan.sha256}\n`);
        assert.equal(sha256Hex(fs.readFileSync(path.resolve(tmp, destPath))), sha256Hex(data));
        assert.equal(sh(plan.cleanupCommand).status, 0);
        assert.equal(fs.existsSync(dir), false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    assert.equal(fs.existsSync(path.join(tmp, "pwned")), false);
  });

  it("detects damage without touching the destination, then resumes", { skip: noPosix }, () => {
    const destPath = path.join(tmp, "resume.bin");
    fs.writeFileSync(destPath, "previous");
    const opts = { destPath, os: HOST_OS, chunkSize: 512 };
    const plan = createPushPlan(binary, opts);
    const statePath = path.join(tmp, "state", "nested", "push.json");
    try {
      // Chunk 3 is lost and chunk 5 has one wrong character.
      const damaged = plan.chunks[5].data.replace(/^./, (c) => (c === "A" ? "B" : "A"));
      const typed = plan.chunks
        .filter((c) => c.index !== 3)
        .map((c) => (c.index === 5 ? c.command.replace(c.data, damaged) : c.command));
      const bad = sh([plan.initCommand, ...typed, plan.finalizeCommand].join("\n"));
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /^JK_PUSH_FAIL:[0-9a-f]{64}\n$/);
      assert.equal(fs.readFileSync(destPath, "utf8"), "previous");

      assert.equal(loadPushResumeState(statePath), null);
      const state: PushResumeState = {
        transferId: plan.transferId,
        destPath,
        os: plan.os,
        sha256: plan.sha256,
        compressed: plan.compressed,
        chunkSize: plan.chunkSize,
        totalChunks: plan.chunks.length,
        completedChunks: plan.chunks.map((c) => c.index).filter((i) => i !== 3 && i !== 5),
        updatedAt: new Date().toISOString(),
      };
      savePushResumeState(statePath, { ...state, completedChunks: [] });
      savePushResumeState(statePath, state);
      const loaded = loadPushResumeState(statePath);
      assert.deepEqual(loaded, state);
      assert.deepEqual(fs.readdirSync(path.dirname(statePath)), ["push.json"]);

      const again = createPushPlan(binary, opts);
      assert.equal(again.transferId, loaded!.transferId);
      const pending = again.chunks.filter((c) => !loaded!.completedChunks.includes(c.index));
      assert.deepEqual(pending.map((c) => c.index), [3, 5]);
      const good = sh([again.initCommand, ...pending.map((c) => c.command), again.finalizeCommand].join("\n"));
      assert.equal(good.stdout, `JK_PUSH_OK:${plan.sha256}\n`);
      assert.deepEqual(fs.readFileSync(destPath), binary);

      for (const broken of ["{broken", "{}", "null"]) {
        fs.writeFileSync(statePath, broken);
        assert.equal(loadPushResumeState(statePath), null);
      }
    } finally {
      sh(plan.cleanupCommand);
    }
  });

  it("does not report success when the destination cannot be written", { skip: noPosix }, () => {
    const plan = createPushPlan(binary, { destPath: path.join(tmp, "no-such-dir", "x"), os: HOST_OS });
    try {
      const r = sh([plan.initCommand, ...plan.chunks.map((c) => c.command), plan.finalizeCommand].join("\n"));
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.stdout, /JK_PUSH_OK/);
    } finally {
      sh(plan.cleanupCommand);
    }
  });
});

describe("Pull text", () => {
  const record = (n: number, content: string) => `JK|${n}|${sha256Prefix8(content)}|${content}`;
  const capture = (lines: string[], start = 1) =>
    [...lines.map((l, i) => record(start + i, l)), `JK|END|${lines.length}|${sha256Prefix8(lines.join("\n"))}`].join("\n");

  it("builds one-line typeable commands and validates options", () => {
    for (const target of ALL_OS) {
      for (const base64 of [false, true]) {
        const cmd = buildPullTextCommand({ sourcePath: "/tmp/한글 it's.log", os: target, startLine: 3, lineCount: 4, base64 });
        assertTypeable(cmd);
        assert.match(cmd, target === "windows" ? /System\.Security\.Cryptography\.SHA256/ : /^python3 .*hashlib\.sha256/);
      }
      assert.throws(() => buildPullTextCommand({ sourcePath: "a\nb", os: target }), /sourcePath/);
      assert.throws(() => buildPullTextCommand({ sourcePath: "a", os: target, startLine: 0 }), /startLine/);
      assert.throws(() => buildPullTextCommand({ sourcePath: "a", os: target, lineCount: 0 }), /lineCount/);
    }
  });

  it("round-trips text and binary files through real python3", { skip: noPython }, () => {
    const lines = ["first O0 l1", "", "  indented | pipe|", "한글 로그 😀", "trailing  ", ...Array.from({ length: 50 }, (_, i) => `row ${i}`)];
    const file = path.join(tmp, "it's $(id) 로그.txt");
    const pull = (o: { startLine?: number; lineCount?: number; base64?: boolean } = {}) => {
      // LC_ALL=C: output must not depend on the target's locale.
      const r = sh(buildPullTextCommand({ sourcePath: file, os: HOST_OS, ...o }), { env: { ...process.env, LC_ALL: "C" } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    for (const eol of ["\n", "\r\n"]) {
      fs.writeFileSync(file, lines.join(eol) + eol);
      const res = verifyPullText(`$ python3 ...\n${pull()}$ `);
      assert.equal(res.ok, true);
      assert.equal(res.totalExpected, lines.length);
      assert.equal(res.endHashMatched, true);
      assert.deepEqual([res.invalidLines, res.missingLines], [[], []]);
      assert.equal(res.reconstructed, lines.join("\n"));
    }
    for (const opts of [{}, { startLine: 3 }]) {
      const part = verifyPullText(pull({ startLine: 3, lineCount: 4 }), opts);
      assert.equal(part.ok, true);
      assert.deepEqual(Object.keys(part.lines), ["3", "4", "5", "6"]);
      assert.equal(part.reconstructed, lines.slice(2, 6).join("\n"));
    }

    for (const data of [randomBytes(3000), randomBytes(57), Buffer.alloc(0)]) {
      fs.writeFileSync(file, data);
      const out = pull({ base64: true });
      assert.ok(out.split("\n").every((l) => l.length <= 76 + 20));
      const res = verifyPullText(out, { base64: true });
      assert.equal(res.ok, true);
      assert.deepEqual(Buffer.from(res.reconstructed, "base64"), data);
    }
  });

  it("detects a single misread character and accepts a repeated capture", () => {
    const good = capture(["alpha", "ERROR O-ring", "omega"]);
    const bad = good.replace("O-ring", "0-ring");
    const res = verifyPullText(bad);
    assert.equal(res.ok, false);
    assert.equal(res.invalidLines.length, 1);
    assert.deepEqual(
      [res.invalidLines[0].lineNo, res.invalidLines[0].expectedHash, res.invalidLines[0].actualHash],
      [2, sha256Prefix8("ERROR O-ring"), sha256Prefix8("ERROR 0-ring")],
    );
    assert.deepEqual(res.missingLines, [2]);
    assert.equal(res.endHashMatched, false);
    for (const merged of [`${bad}\n${good}`, `${good}\n${bad}`]) {
      const r = verifyPullText(merged);
      assert.equal(r.ok, true);
      assert.deepEqual(r.invalidLines, []);
      assert.equal(r.reconstructed, "alpha\nERROR O-ring\nomega");
    }
  });

  it("reports missing lines, truncated captures and total mismatches", () => {
    const rows = capture(["a", "b", "c", "d", "e"]).split("\n");
    const without = (...idx: number[]) => rows.filter((_, i) => !idx.includes(i)).join("\n");
    assert.deepEqual(verifyPullText(without(2)).missingLines, [3]);
    assert.deepEqual(verifyPullText(without(0, 4)).missingLines, [1, 5]);
    assert.equal(verifyPullText(without(2)).ok, false);

    // No END record: complete only if the caller knows the total.
    const noEnd = verifyPullText(without(5));
    assert.equal(noEnd.ok, false);
    assert.equal(noEnd.endHashMatched, undefined);
    assert.equal(verifyPullText(without(5), { expectedTotalLines: 5 }).ok, true);
    assert.deepEqual(verifyPullText(without(4, 5), { expectedTotalLines: 5 }).missingLines, [5]);
    assert.equal(verifyPullText(rows.join("\n"), { expectedTotalLines: 6 }).ok, false);
    assert.equal(verifyPullText("").ok, false);

    const ranged = capture(["x", "y", "z"], 10).split("\n").slice(1).join("\n");
    assert.deepEqual(verifyPullText(ranged, { startLine: 10 }).missingLines, [10]);
    assert.equal(verifyPullText(capture(["not base64!"]), { base64: true }).ok, false);
  });
});
