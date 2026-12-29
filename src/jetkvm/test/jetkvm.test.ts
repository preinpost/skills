import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MOD_LALT,
  MOD_LCTRL,
  MOD_LMETA,
  MOD_LSHIFT,
  MOD_RALT,
  MOD_RCTRL,
  KeyboardLedState,
  MacroStep,
  buildDynamicKeymapFromLayoutData,
  combosToMacroSteps,
  decodeKeyboardLedState,
  decodeMacroState,
  encodeCancelMacroReport,
  encodeKeyboardReport,
  encodeMacroReport,
  encodePointerReport,
  encodeRelativeMouseReport,
  encodeTypeTextMessages,
  encodeWheelReport,
  expandEscapes,
  mouseButtonMask,
  parseKeyCombo,
  splitUtf8ByByteLimit,
  textToMacroSteps,
} from "../src/hid.js";
import { acquireDeviceLock, hostHash, normalizeLockKey } from "../src/lock.js";
import {
  JetKvmProxyServer,
  ProxyClient,
  ProxyServerOptions,
  ProxyUpstreamSession,
  discoverRunningProxy,
  proxyRegistryPath,
} from "../src/proxy.js";
import {
  JetKvmSession,
  formatFetchError,
  isMacroTimeout,
  loginLocal,
  macroRunTimeoutMs,
  normalizeLedState,
} from "../src/session.js";
import {
  H264AccessUnit,
  H264Depacketizer,
  H264Recorder,
  ScreenSettleTracker,
  buildAvcc,
  cropPng,
  decodeAnnexBToLuma,
  decodeAnnexBToThumb,
  decodePng,
  encodePng,
  nalsToAvccSample,
  resolveCropRect,
  sampleThumb,
  seqDiff,
  thumbDiffFraction,
} from "../src/video.js";
import { renderViewerHtml } from "../src/viewer.js";
import { captureBudgetMs, waitForScreenChange } from "../src/wait.js";
import WebSocket from "ws";
import { encodePcmKeyframe } from "./h264-fixture.js";

describe("HID encoding", () => {
  it("expands only \\n, \\t, \\\\ with expandEscapes", () => {
    assert.equal(expandEscapes("C:\\Users\\new\\tline\\\\end"), "C:\\Users\new\tline\\end");
  });

  it("maps US and UK layouts accurately", () => {
    const usSteps = textToMacroSteps('aA@"\n', "en-US", 20);
    assert.equal(usSteps.length, 10);
    assert.deepEqual(usSteps[0], { modifier: 0, keys: [0x04], delayMs: 20 }); // a
    assert.deepEqual(usSteps[2], { modifier: MOD_LSHIFT, keys: [0x04], delayMs: 20 }); // A
    assert.deepEqual(usSteps[4], { modifier: MOD_LSHIFT, keys: [0x1f], delayMs: 20 }); // @ (US)
    assert.deepEqual(usSteps[6], { modifier: MOD_LSHIFT, keys: [0x34], delayMs: 20 }); // " (US)
    assert.deepEqual(usSteps[8], { modifier: 0, keys: [0x28], delayMs: 20 }); // Enter

    const ukSteps = textToMacroSteps('@"', "en-UK", 20);
    assert.deepEqual(ukSteps[0], { modifier: MOD_LSHIFT, keys: [0x34], delayMs: 20 }); // @ (UK)
    assert.deepEqual(ukSteps[2], { modifier: MOD_LSHIFT, keys: [0x1f], delayMs: 20 }); // " (UK)
  });

  it("parses key combos and encodes macro report binary", () => {
    const combo = parseKeyCombo("ctrl+alt+Delete", "en-US");
    assert.equal(combo.modifier, MOD_LCTRL | MOD_LALT);
    assert.deepEqual(combo.keys, [0x4c]);

    const steps = combosToMacroSteps(["ctrl+c"], "en-US", 50);
    const pkt = encodeMacroReport(steps, false);
    assert.equal(pkt.length, 6 + steps.length * 9);
    assert.equal(pkt[0], 0x07);
    assert.equal(pkt[1], 0x00);
    assert.equal(pkt.readUInt32BE(2), 2);
    assert.equal(pkt[6], MOD_LCTRL);
    assert.equal(pkt[7], 0x06); // c
    assert.equal(pkt.readUInt16BE(13), 50);
  });

  it("encodes absolute pointer coordinates clamped to 0..32767", () => {
    const pkt = encodePointerReport(16384, 50000, 1);
    assert.equal(pkt[0], 0x03);
    assert.equal(pkt.readInt32BE(1), 16384);
    assert.equal(pkt.readInt32BE(5), 32767);
    assert.equal(pkt[9], 1);
  });

  it("encodes 8-byte keyboard report binary", () => {
    const pkt = encodeKeyboardReport(MOD_LCTRL, [0x06, 0x04]);
    assert.equal(pkt.length, 8);
    assert.deepEqual([...pkt], [0x02, MOD_LCTRL, 0x06, 0x04, 0, 0, 0, 0]);
  });

  it("encodes wheel and relative mouse reports as clamped int8", () => {
    assert.deepEqual([...encodeWheelReport(-1)], [0x04, 0xff, 0]);
    assert.deepEqual([...encodeWheelReport(3, -2)], [0x04, 3, 0xfe]);
    assert.deepEqual([...encodeWheelReport(1000, -1000)], [0x04, 0x7f, 0x81]);
    assert.deepEqual([...encodeRelativeMouseReport(5, -5)], [0x06, 5, 0xfb, 0]);
    assert.deepEqual([...encodeRelativeMouseReport(-300, 300, 0x1f)], [0x06, 0x81, 0x7f, 0x1f]);
  });

  it("writes the macro run ID and encodes cancel", () => {
    const steps: MacroStep[] = [{ modifier: 0, keys: [4], delayMs: 20 }];
    assert.equal(encodeMacroReport(steps)[1], 1);
    assert.equal(encodeMacroReport(steps, true)[1], 1);
    assert.equal(encodeMacroReport(steps, false)[1], 0);
    assert.equal(encodeMacroReport(steps, 200)[1], 200);
    assert.equal(encodeMacroReport(steps, 0x1ff)[1], 0xff);
    assert.deepEqual([...encodeCancelMacroReport()], [0x08]);
  });

  it("splits UTF-8 text only between code points", () => {
    const text = "a한🎉é끝";
    for (let limit = 4; limit <= 14; limit++) {
      const pieces = splitUtf8ByByteLimit(text, limit);
      assert.equal(pieces.join(""), text);
      for (const piece of pieces) {
        assert.ok(Buffer.byteLength(piece) <= limit);
        assert.equal(Buffer.from(piece).toString("utf8"), piece);
      }
    }
    assert.deepEqual(splitUtf8ByByteLimit("한글", 3), ["한", "글"]);
    assert.deepEqual(splitUtf8ByByteLimit("", 10), []);
    assert.throws(() => splitUtf8ByByteLimit("🎉", 3), RangeError);
  });

  it("encodes TypeText messages with flags, delay and run ID", () => {
    assert.deepEqual(encodeTypeTextMessages(""), []);
    const [single] = encodeTypeTextMessages("한", { run: 9, delayMs: 0x0102 });
    assert.deepEqual([...single.payloads[0]], [0x0a, 0x07, 9, 1, 2, 0xed, 0x95, 0x9c]);

    const [run] = encodeTypeTextMessages("가나다", { maxChunkBytes: 4 });
    assert.deepEqual(run.payloads.map((p) => p[1]), [0x03, 0x01, 0x05]);
    assert.deepEqual(run.payloads.map((p) => p.subarray(5).toString("utf8")), ["가", "나", "다"]);

    const [typed] = encodeTypeTextMessages("x".repeat(5000), { paste: false });
    assert.deepEqual(typed.payloads.map((p) => p[1]), [0x02, 0x04]);
    assert.ok(typed.payloads.every((p) => p.length - 5 <= 4096)); // Mini ring size

    // The device sees each run alone, so a CR LF or a combining mark must not straddle two runs.
    const normalized = encodeTypeTextMessages("a\r\nbe\u0301", { maxRunBytes: 2 });
    assert.deepEqual(normalized.map((r) => r.payloads[0].subarray(5).toString("utf8")), ["a\n", "b", "é"]);
  });

  it("splits text above the Mini paste limit into runs with wrapping IDs", () => {
    const text = "한글🎉".repeat(15_000); // 150,000 bytes
    const runs = encodeTypeTextMessages(text, { run: 254 });
    assert.deepEqual(runs.map((r) => r.run), [254, 255, 1]);
    let joined = "";
    for (const { run, payloads } of runs) {
      let bytes = 0;
      payloads.forEach((p, i) => {
        assert.equal(p[2], run);
        assert.equal(p[1], 1 | (i === 0 ? 2 : 0) | (i === payloads.length - 1 ? 4 : 0));
        assert.ok(p.length - 5 <= 12 * 1024);
        bytes += p.length - 5;
        joined += new TextDecoder("utf-8", { fatal: true }).decode(p.subarray(5));
      });
      assert.ok(bytes <= 60 * 1024);
    }
    assert.equal(joined, text);
  });

  it("decodes keyboard LED and macro state messages", () => {
    assert.deepEqual(decodeKeyboardLedState(Buffer.from([0x32, 0x42])), {
      raw: 0x42,
      numLock: false,
      capsLock: true,
      scrollLock: false,
      compose: false,
      kana: false,
      shift: true,
    });
    const led = decodeKeyboardLedState(Buffer.from([0x32, 0x1d]));
    assert.ok(led?.numLock && led.scrollLock && led.compose && led.kana && !led.capsLock && !led.shift);
    assert.equal(decodeKeyboardLedState(Buffer.from([0x32])), null);
    assert.equal(decodeKeyboardLedState(Buffer.from([0x33, 1])), null);

    assert.deepEqual(decodeMacroState(Buffer.from([0x34, 1, 7])), { running: true, run: 7 });
    assert.deepEqual(decodeMacroState(Buffer.from([0x34, 0, 7])), { running: false, run: 7 });
    assert.equal(decodeMacroState(Buffer.from([0x34, 1])), null);
  });

  it("supports Korean, media and modifier-only keys", () => {
    for (const [name, code] of [["Hangeul", 0x90], ["Lang1", 0x90], ["Hanja", 0x91], ["Power", 0x66], ["VolUp", 0x80]] as const) {
      assert.deepEqual(parseKeyCombo(name), { modifier: 0, keys: [code] });
    }
    for (const [name, modifier] of [
      ["RightAlt", MOD_RALT],
      ["AltRight", MOD_RALT],
      ["LeftAlt", MOD_LALT],
      ["RightCtrl", MOD_RCTRL],
      ["LeftMeta", MOD_LMETA],
      ["Super", MOD_LMETA],
      ["Ctrl+Shift", MOD_LCTRL | MOD_LSHIFT],
    ] as const) {
      assert.deepEqual(parseKeyCombo(name), { modifier, keys: [] });
    }
    assert.deepEqual(combosToMacroSteps(["RightAlt"], "en-US", 70), [
      { modifier: MOD_RALT, keys: [], delayMs: 70 },
      { modifier: 0, keys: [], delayMs: 30 },
    ]);
  });

  it("parses the keypad plus, and does not take object properties for keys", () => {
    for (const combo of ["kp+", "KP+"]) assert.deepEqual(parseKeyCombo(combo), { modifier: 0, keys: [0x57] });
    assert.deepEqual(parseKeyCombo("ctrl+kp+"), { modifier: MOD_LCTRL, keys: [0x57] });
    assert.deepEqual(parseKeyCombo("kp++a"), { modifier: 0, keys: [0x57, 0x04] });
    assert.deepEqual(parseKeyCombo("ctrl++"), parseKeyCombo("ctrl+shift+="));
    for (const bad of ["constructor", "toString", "ctrl+valueOf", "__proto__", "kp+a"]) {
      assert.throws(() => parseKeyCombo(bad), /Unknown key token/, bad);
    }
  });

  it("maps five mouse buttons and their aliases", () => {
    const masks: Array<[number, string[]]> = [
      [0, ["none", "release"]],
      [1, ["left", "L", "1"]],
      [2, ["right", "r", "2"]],
      [4, ["middle", "m", "3"]],
      [8, ["back", "x1", "4"]],
      [16, ["Forward", "x2", "5"]],
    ];
    for (const [mask, names] of masks) {
      for (const name of names) assert.equal(mouseButtonMask(name), mask, name);
    }
    assert.throws(() => mouseButtonMask("6"), /Unknown mouse button/);
  });

  it("types with a firmware layout, including dead keys", () => {
    const layout = buildDynamicKeymapFromLayoutData("de-DE", {
      chars: {
        // Format of getKeyboardLayoutData
        z: [{ key: "KeyY" }],
        "@": [{ key: "KeyQ", modifiers: ["AltRight"] }],
        ê: [{ key: "Backquote" }, { key: "KeyE" }],
        "<": [{ key: "IntlBackslash" }],
        // Other accepted forms
        A: { keyCode: 0x04, shift: true },
        "€": { key: "KeyE", altGr: true },
        "{": [{ keyCode: 0x24, modifier: MOD_RALT }],
        // One unknown stroke drops the character
        "?": [{ key: "Backquote" }, { key: "NoSuchKey" }],
        "!": [{ key: "Digit1", modifiers: ["NoSuchModifier"] }],
      },
    });
    const strokes = (text: string) =>
      textToMacroSteps(text, layout)
        .filter((s) => s.keys.length > 0)
        .map((s) => [s.modifier, s.keys[0]]);
    assert.deepEqual(strokes("z@<A€{\n"), [
      [0, 0x1c],
      [MOD_RALT, 0x14],
      [0, 0x64],
      [MOD_LSHIFT, 0x04],
      [MOD_RALT, 0x08],
      [MOD_RALT, 0x24],
      [0, 0x28],
    ]);
    assert.deepEqual(strokes("e\u0302"), [[0, 0x35], [0, 0x08]]); // decomposed input
    assert.equal(textToMacroSteps("ê", layout).length, 4); // each stroke is released
    assert.throws(() => textToMacroSteps("?", layout), /not supported in keyboard layout de-DE/);
    assert.throws(() => textToMacroSteps("!", layout), /not supported/);
    assert.throws(() => buildDynamicKeymapFromLayoutData("x", null), /no "chars" map/);
    assert.throws(() => buildDynamicKeymapFromLayoutData("x", { chars: {} }), /no usable characters/);
  });

  it("applies a custom key hold time", () => {
    const hold = (delayMs: number, holdMs?: number) => textToMacroSteps("a", "en-US", delayMs, { holdMs })[0].delayMs;
    assert.equal(hold(6), 10); // default floor
    assert.equal(hold(6, 6), 6);
    assert.equal(hold(6, 0), 1);
    assert.equal(hold(6, 9999), 2000);
    assert.equal(textToMacroSteps("a", "en-US", 6, { holdMs: 3 })[1].delayMs, 6);
  });
});

describe("H264Depacketizer", () => {
  it("reassembles SPS + PPS (STAP-A) and fragmented IDR (FU-A) into Annex-B", () => {
    const dep = new H264Depacketizer();
    const sps = Buffer.from([0x67, 0x42, 0x00, 0x1f]);
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);

    // Build STAP-A containing SPS + PPS
    const stap = Buffer.concat([
      Buffer.from([0x78]), // NRI=3, type=24 (STAP-A)
      Buffer.from([0x00, sps.length]),
      sps,
      Buffer.from([0x00, pps.length]),
      pps,
    ]);
    assert.equal(dep.pushPacket(stap, false), null);

    // Fragmented IDR across 2 FU-A packets
    const fuStart = Buffer.from([0x7c, 0x85, 0xaa, 0xbb]); // type=28, S=1, orig=5 (IDR)
    const fuEnd = Buffer.from([0x7c, 0x45, 0xcc, 0xdd]); // type=28, E=1, orig=5 (IDR)
    assert.equal(dep.pushPacket(fuStart, false), null);

    const annexB = dep.pushPacket(fuEnd, true);
    assert.ok(annexB !== null);
    const expected = Buffer.concat([
      Buffer.from([0, 0, 0, 1]),
      sps,
      Buffer.from([0, 0, 0, 1]),
      pps,
      Buffer.from([0, 0, 0, 1]),
      Buffer.from([0x65, 0xaa, 0xbb, 0xcc, 0xdd]),
    ]);
    assert.deepEqual(annexB, expected);

    // Subsequent non-IDR P-frame emitted via pushPacketUnit (and ignored by pushPacket)
    const pSlice = Buffer.from([0x41, 0x9a, 0x01, 0x02]);
    const au = dep.pushPacketUnit(pSlice, true);
    assert.ok(au !== null);
    assert.equal(au.isKeyframe, false);
    assert.equal(au.nals.length, 1);
    assert.deepEqual(au.nals[0], pSlice);

    const avcc = buildAvcc(sps, pps);
    assert.equal(avcc.codec, "avc1.42001f");
    assert.equal(avcc.description[0], 1);
    assert.equal(avcc.description[4], 0xff);
    assert.equal(avcc.description[5], 0xe1);

    const sample = nalsToAvccSample(au.nals);
    assert.equal(sample.readUInt32BE(0), pSlice.length);
    assert.deepEqual(sample.subarray(4), pSlice);
  });

  it("drops corrupted frames on RTP sequence loss and recovers on next IDR", () => {
    let losses = 0;
    const dep = new H264Depacketizer(() => {
      losses++;
    });
    const sps = Buffer.from([0x67, 0x42, 0x00, 0x1f]);
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const idr = Buffer.from([0x65, 0xaa, 0xbb]);
    const pSlice = Buffer.from([0x41, 0x11, 0x22]);

    const keys = (units: H264AccessUnit[]) => units.map((u) => u.isKeyframe);
    assert.deepEqual(dep.pushRtpPacket(sps, false, 100, 0), []);
    assert.deepEqual(dep.pushRtpPacket(pps, false, 101, 0), []);
    assert.deepEqual(keys(dep.pushRtpPacket(idr, true, 102, 0)), [true]);

    // 103 and 104 do not arrive. That is a loss only once the reorder window has passed.
    assert.deepEqual(dep.pushRtpPacket(pSlice, true, 105, 10), []);
    assert.deepEqual(dep.pushRtpPacket(pSlice, true, 106, 20), []);
    assert.deepEqual(dep.flushExpired(310), []);
    assert.equal(losses, 0);
    // The P-frames behind the gap are dropped so that the decoder isn't fed broken references.
    assert.deepEqual(dep.flushExpired(311), []);
    assert.equal(losses, 1);
    // Too late: ignored, without asking for another keyframe.
    assert.deepEqual(dep.pushRtpPacket(pSlice, true, 103, 312), []);

    // Next clean IDR recovers the stream
    assert.deepEqual(keys(dep.pushRtpPacket(idr, true, 107, 320)), [true]);
    assert.deepEqual(keys(dep.pushRtpPacket(pSlice, true, 108, 320)), [false]);
    assert.equal(losses, 1);
  });

  it("puts reordered packets back in order, across the sequence wraparound", () => {
    assert.deepEqual([seqDiff(1, 65535), seqDiff(65535, 1), seqDiff(5, 5), seqDiff(32768, 0)], [2, -2, 0, -32768]);
    const sps = Buffer.from([0x67, 0x42, 0x00, 0x1f]);
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const fu = (flags: number, byte: number) => Buffer.from([0x7c, flags | 5, byte]);
    const slice = Buffer.from([0x41, 0x11]);
    const packets: Array<[Buffer, boolean]> = [
      [sps, false], [pps, false], [fu(0x80, 1), false], [fu(0, 2), false], [fu(0, 3), false], [fu(0x40, 4), true], [slice, true],
    ];
    const start = 65533;
    const run = (order: number[]) => {
      let losses = 0;
      const dep = new H264Depacketizer(() => losses++);
      const perPush = order.map((i, n) => dep.pushRtpPacket(...packets[i], (start + i) & 0xffff, n));
      return { losses, perPush, units: perPush.flat() };
    };

    const plain = run([0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(plain.perPush.map((u) => u.length), [0, 0, 0, 0, 0, 1, 1], "in order there is no delay");
    assert.deepEqual(plain.units[0].nals, [Buffer.from([0x65, 1, 2, 3, 4])]);
    for (const order of [[0, 1, 3, 2, 4, 5, 6], [0, 6, 5, 4, 3, 2, 1], [0, 2, 1, 1, 5, 4, 2, 3, 6, 0]]) {
      const { losses, units } = run(order);
      assert.deepEqual([losses, units], [0, plain.units], order.join(" "));
    }
    // One packet can complete two frames.
    assert.equal(run([0, 1, 2, 3, 6, 5, 4]).perPush[6].length, 2);
  });

  it("reports one loss when the reorder buffer is full, and counts empty packets", () => {
    let losses = 0;
    const dep = new H264Depacketizer(() => losses++, { maxReorderPackets: 4 });
    const slice = Buffer.from([0x41, 0x11]);
    dep.pushRtpPacket(slice, true, 0, 0);
    for (const seq of [2, 4, 5, 6]) dep.pushRtpPacket(slice, true, seq, 0);
    assert.equal(losses, 0);
    dep.pushRtpPacket(slice, true, 7, 0);
    assert.equal(losses, 1);
    dep.pushRtpPacket(slice, true, 3, 0);
    // Padding without a payload still takes a number.
    dep.pushRtpPacket(Buffer.alloc(0), false, 8, 0);
    dep.pushRtpPacket(slice, true, 9, 0);
    dep.flushExpired(10_000);
    assert.equal(losses, 1);
  });

  it("holds a dense keyframe behind a gap without giving up by default", () => {
    const count = 376;
    const run = (opts?: { maxReorderPackets: number }) => {
      let losses = 0;
      const dep = new H264Depacketizer(() => losses++, opts);
      dep.pushRtpPacket(Buffer.from([0x67, 0x42, 0x00, 0x1f]), false, 0, 0);
      dep.pushRtpPacket(Buffer.from([0x68, 0xce, 0x3c, 0x80]), false, 1, 0);
      const fu = (i: number) => Buffer.from([0x7c, (i === 0 ? 0x80 : i === count - 1 ? 0x40 : 0) | 5, i & 0xff]);
      // The first packet of the keyframe arrives last, still within the reorder window.
      for (let i = 1; i < count; i++) dep.pushRtpPacket(fu(i), i === count - 1, 2 + i, 100);
      return { units: dep.pushRtpPacket(fu(0), false, 2, 200), losses: () => losses };
    };
    const { units, losses } = run();
    assert.equal(losses(), 0);
    assert.deepEqual(units.map((u) => [u.isKeyframe, u.nals[0].length]), [[true, count + 1]]);

    const small = run({ maxReorderPackets: 64 });
    assert.ok(small.losses() > 0);
    assert.deepEqual(small.units, []);
  });

  it("encodes, decodes, and crops PNGs without ffmpeg", async () => {
    assert.deepEqual(resolveCropRect("top-left", 1920, 1080), { x: 0, y: 0, w: 960, h: 540 });
    assert.deepEqual(resolveCropRect("800x400+10+20", 1920, 1080), { x: 10, y: 20, w: 800, h: 400 });
    assert.throws(() => resolveCropRect("bad-area", 1920, 1080));

    // 4x4 RGB image with distinct pixels per coordinate
    const pixels = new Uint8Array(4 * 4 * 3);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const i = (y * 4 + x) * 3;
        pixels[i] = x * 50;
        pixels[i + 1] = y * 50;
        pixels[i + 2] = 123;
      }
    }
    const png = encodePng(4, 4, pixels, 3);
    const decoded = decodePng(png);
    assert.equal(decoded.width, 4);
    assert.equal(decoded.height, 4);
    assert.deepEqual(decoded.pixels, pixels);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jetkvm-png-test-"));
    try {
      const inFile = path.join(tmpDir, "in.png");
      const outFile = path.join(tmpDir, "out.png");
      fs.writeFileSync(inFile, png);
      await cropPng(inFile, outFile, "bottom-right");
      const cropped = decodePng(fs.readFileSync(outFile));
      assert.equal(cropped.width, 2);
      assert.equal(cropped.height, 2);
      // (2,2) in original -> (0,0) in bottom-right crop
      assert.equal(cropped.pixels[0], 100);
      assert.equal(cropped.pixels[1], 100);
      assert.equal(cropped.pixels[2], 123);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const a = Buffer.from([10, 10, 10, 10]);
    const b = Buffer.from([10, 50, 10, 80]);
    assert.equal(thumbDiffFraction(a, b), 0.5);
  });

  it("extracts luma cropped to the display size", async () => {
    const pixel = (x: number, y: number) => 16 + ((x * 3 + y * 7) % 200);
    const { width, height, luma } = await decodeAnnexBToLuma(encodePcmKeyframe(320, 192, pixel), 318, 180);
    assert.equal(width, 318);
    assert.equal(height, 180);
    const expected = new Uint8Array(318 * 180);
    for (let y = 0; y < 180; y++) for (let x = 0; x < 318; x++) expected[y * 318 + x] = pixel(x, y);
    assert.deepEqual(luma, expected);
  });

  it("isolates thumbnail diffs to the region of interest", async () => {
    const screen = (box?: { x: number; y: number }) =>
      encodePcmKeyframe(320, 192, (x, y) =>
        box && x >= box.x && x < box.x + 40 && y >= box.y && y < box.y + 20 ? 220 : 40,
      );
    const base = screen();
    const clock = screen({ x: 270, y: 150 }); // bottom-right corner
    const dialog = screen({ x: 20, y: 20 });
    const diff = async (a: Buffer, b: Buffer, area?: string) =>
      thumbDiffFraction(await decodeAnnexBToThumb(a, 320, 180, area), await decodeAnnexBToThumb(b, 320, 180, area));

    assert.ok((await diff(base, clock)) > 0);
    for (const area of ["top-left", "160x90+0+0"]) {
      assert.equal(await diff(base, clock, area), 0);
      assert.ok((await diff(base, dialog, area)) > 0);
    }
    assert.equal((await decodeAnnexBToThumb(base, 320, 180, "top-left")).length, 64 * 36);
    await assert.rejects(decodeAnnexBToThumb(base, 320, 180, "160x90+200+0"), /outside image bounds/);
  });

  it("notices thin console text on a 1080p screen, but not a cursor or noise", () => {
    // 5x7 digits with strokes of one pixel, in 8x16 character cells.
    const FONT = ["0e11131519110e", "040c040404040e", "0e11010204081f", "1f02040201110e", "02060a121f0202", "1f101e0101110e", "0608101e11110e", "1f010204080808", "0e11110e11110e", "0e11110f01020c"];
    const console1080 = (lines: string[], ink: number, noise = 0) => (x: number, y: number) => {
      const ch = lines[y >> 4]?.[x >> 3];
      const [cx, cy] = [(x & 7) - 1, (y & 15) - 4];
      const lit =
        ch === "#" ||
        (ch !== undefined && ch !== " " && cx >= 0 && cx < 5 && cy >= 0 && cy < 7 &&
          ((parseInt(FONT[Number(ch)].slice(cy * 2, cy * 2 + 2), 16) >> (4 - cx)) & 1) === 1);
      return (lit ? ink : 20) + (noise ? ((x * 7919 + y * 104729) % (2 * noise + 1)) - noise : 0);
    };
    const thumb = (lines: string[], ink: number, noise?: number) => {
      const pixel = console1080(lines, ink, noise);
      const luma = Uint8Array.from({ length: 1920 * 1080 }, (_, i) => pixel(i % 1920, Math.floor(i / 1920)));
      return sampleThumb(luma, 1920, { x: 0, y: 0, w: 1920, h: 1080 });
    };
    const seq = Array.from({ length: 60 }, (_, i) => String(i + 1));
    const blank = thumb([], 200);
    const text = thumbDiffFraction(blank, thumb(seq, 200));
    assert.ok(text >= 0.01, `seq 1 60: ${text}`);
    assert.equal(thumbDiffFraction(blank, thumb([], 200)), 0);
    assert.equal(thumbDiffFraction(blank, thumb([], 200, 8)), 0);
    const cursor = thumbDiffFraction(blank, thumb(["", "", "#"], 200));
    assert.ok(cursor < 0.002, `cursor: ${cursor}`);
  });

  it("samples a region smaller than the thumbnail", async () => {
    const at = (left: number) => encodePcmKeyframe(64, 32, (x) => (x < 5 ? left : 40));
    const a = await decodeAnnexBToThumb(at(40), 64, 32, "10x10+0+0");
    assert.equal(a.length, 64 * 36);
    assert.equal(thumbDiffFraction(a, await decodeAnnexBToThumb(at(90), 64, 32, "10x10+0+0")), 0.5);
  });

  it("reports a screen as settled only after a change and a quiet period", () => {
    const tracker = new ScreenSettleTracker({ threshold: 0.02, settleMs: 500 });
    const quiet = { changed: false, settled: false, changedAt: null, lastChangeAt: null };
    assert.deepEqual(tracker.update(0, 0), quiet);
    assert.deepEqual(tracker.update(0.01, 5000), quiet);
    assert.deepEqual(tracker.update(0.02, 5100), { changed: true, settled: false, changedAt: 5100, lastChangeAt: 5100 });
    assert.equal(tracker.update(0, 5500).settled, false);
    assert.deepEqual(tracker.update(0.5, 5700), { changed: true, settled: false, changedAt: 5100, lastChangeAt: 5700 });
    assert.equal(tracker.update(0, 6199).settled, false);
    assert.deepEqual(tracker.update(0, 6200), { changed: true, settled: true, changedAt: 5100, lastChangeAt: 5700 });
    assert.equal(tracker.update(0.5, 6300).settled, false);

    const immediate = new ScreenSettleTracker({ threshold: 0.02, settleMs: 0 });
    assert.equal(immediate.update(0, 0).settled, false);
    assert.equal(immediate.update(0.1, 10).settled, true);
  });

  it("records Annex-B from the first keyframe", async () => {
    const start = Buffer.from([0, 0, 0, 1]);
    const sps = Buffer.from([0x67, 0x42, 0x00, 0x1f]);
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const idr = Buffer.from([0x65, 0xaa]);
    const slice = Buffer.from([0x41, 0xbb]);
    const key: H264AccessUnit = {
      nals: [idr],
      sps,
      pps,
      isKeyframe: true,
      annexB: Buffer.concat([start, sps, start, pps, start, idr]),
    };
    const delta: H264AccessUnit = { nals: [slice], sps, pps, isKeyframe: false, annexB: Buffer.concat([start, slice]) };
    const bareKey: H264AccessUnit = { ...key, annexB: Buffer.concat([start, idr]) };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jetkvm-rec-test-"));
    try {
      const outPath = path.join(tmpDir, "out.h264");
      const rec = new H264Recorder(outPath);
      assert.equal(rec.pushUnit(delta, 500), false);
      assert.equal(rec.stats().started, false);
      assert.equal(rec.pushUnit(key, 1000), true);
      assert.equal(rec.pushUnit(delta, 1033), true);
      assert.equal(rec.pushUnit(bareKey, 1066), true);
      const expected = Buffer.concat([key.annexB, delta.annexB, key.annexB]);
      const result = await rec.close();
      assert.deepEqual(result, {
        outPath,
        started: true,
        frameCount: 3,
        keyframeCount: 2,
        bytesWritten: expected.length,
        durationMs: 66,
      });
      assert.deepEqual(fs.readFileSync(outPath), expected);
      assert.equal(rec.pushUnit(key, 2000), false);
      assert.deepEqual(await rec.close(), result);
      assert.throws(() => new H264Recorder(outPath), /already exists/);
      assert.deepEqual(fs.readFileSync(outPath), expected);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Cross-platform lock & loginLocal", () => {
  it("acquires and releases per-device lock cleanly", async () => {
    const key = `http://unit-test-${process.pid}-${Date.now()}`;
    const release = await acquireDeviceLock(key, 1000);
    await assert.rejects(() => acquireDeviceLock(key, 250), /Timed out waiting for device lock/);
    release();
    const release2 = await acquireDeviceLock(key, 1000);
    release2();
  });

  it("only takes over locks of dead processes, and only removes its own", async () => {
    const key = `http://unit-lock-${process.pid}-${Date.now()}`;
    const lockPath = path.join(os.tmpdir(), `jetkvm-${hostHash(key)}.lock`);
    const old = Date.now() - 3_600_000;
    const age = () => fs.utimesSync(lockPath, old / 1000, old / 1000);
    const write = (content: unknown) => {
      fs.writeFileSync(lockPath, typeof content === "string" ? content : JSON.stringify(content));
      age();
    };
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    try {
      // Held by a live process for an hour, without `persistent`.
      write({ pid: process.pid, nonce: "other", createdAt: old });
      await assert.rejects(acquireDeviceLock(key, 200), new RegExp(`held by process ${process.pid}`));
      assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).nonce, "other");

      for (const stale of [{ pid: deadPid, createdAt: Date.now(), persistent: true }, "{broken", "null"]) {
        write(stale);
        (await acquireDeviceLock(key, 1000))();
        assert.equal(fs.existsSync(lockPath), false);
      }
      fs.writeFileSync(lockPath, ""); // Still being written.
      await assert.rejects(acquireDeviceLock(key, 200), /Timed out/);
      fs.unlinkSync(lockPath);

      const release = await acquireDeviceLock(key, 1000);
      const mine = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number; nonce: string };
      assert.match(mine.nonce, /^[0-9a-f]{24}$/);
      const theirs = { ...mine, nonce: "someone-else" };
      write(theirs);
      release();
      assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, "utf8")), theirs);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });

  it("normalizes device and URL lock keys", async () => {
    assert.equal(normalizeLockKey(" device:ABC-123 "), "device:abc-123");
    assert.equal(normalizeLockKey("Device:abc-123"), "device:abc-123");
    assert.equal(normalizeLockKey("HTTP://JetKVM.local//"), "http://jetkvm.local");
    assert.equal(hostHash("device:ABC-123"), hostHash("device:abc-123"));
    assert.notEqual(hostHash("device:abc-123"), hostHash("http://device:abc-123"));
    assert.equal(hostHash("http://JetKVM.local/"), hostHash("http://jetkvm.local"));

    const id = `Unit-${process.pid}-${Date.now()}`;
    const release = await acquireDeviceLock(`device:${id}`, 1000);
    try {
      await assert.rejects(() => acquireDeviceLock(`device:${id.toLowerCase()}`, 200), /Timed out/);
    } finally {
      release();
    }
  });

  it("sends Origin header on /auth/login-local and extracts authToken", async () => {
    let gotOrigin = "";
    const srv = http.createServer((req, res) => {
      if (req.url === "/auth/login-local") {
        gotOrigin = String(req.headers.origin ?? "");
        res.setHeader("Set-Cookie", "authToken=xyz123; Path=/; HttpOnly");
        res.writeHead(200);
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const cookie = await loginLocal(baseUrl, "pw");
      assert.equal(gotOrigin, baseUrl);
      assert.equal(cookie, "authToken=xyz123");
    } finally {
      srv.close();
    }
  });
});

describe("Multiplexing proxy server & fan-out", () => {
  function createMockSession() {
    const videoListeners = new Set<(au: H264AccessUnit) => void>();
    const disconnectListeners = new Set<(reason: string) => void>();
    const keyboardReports: Array<{ modifier: number; keys: number[] }> = [];
    const pointerReports: Array<{ xAbs: number; yAbs: number; buttons: number }> = [];
    const macros: Array<{ steps: MacroStep[]; isPaste: boolean }> = [];
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const typed: Array<{ text: string; opts?: { paste?: boolean; delayMs?: number; timeoutMs?: number } }> = [];
    const relMoves: Array<[number, number, number]> = [];
    const wheels: Array<[number, number]> = [];
    const ledListeners = new Set<(state: KeyboardLedState) => void>();
    const led: KeyboardLedState = {
      raw: 2,
      numLock: false,
      capsLock: true,
      scrollLock: false,
      compose: false,
      kana: false,
      shift: false,
    };
    let pliCount = 0;
    let connected = true;
    const state = {
      cancelCount: 0,
      closeCount: 0,
      frame: Buffer.alloc(0) as Buffer,
      video: { ready: true, width: 1920, height: 1080, fps: 30 },
      /** When set, sendMacro stays pending until releaseMacro or cancelMacro is called. */
      holdMacros: false,
    };
    let rejectHeld: ((err: Error) => void) | null = null;
    let resolveHeld: (() => void) | null = null;

    const session: ProxyUpstreamSession = {
      async rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
        rpcCalls.push({ method, params });
        if (method === "getVideoState") {
          return state.video as T;
        }
        if (method === "getKeyboardLayout") {
          return "en-US" as T;
        }
        return { method } as T;
      },
      async sendMacro(steps, isPaste) {
        macros.push({ steps, isPaste });
        if (state.holdMacros) {
          await new Promise<void>((resolve, reject) => {
            resolveHeld = resolve;
            rejectHeld = reject;
          });
        }
      },
      async sendTypeText(text, opts) {
        typed.push({ text, opts });
      },
      cancelMacro() {
        state.cancelCount++;
        rejectHeld?.(new Error("keyboard macro was cancelled"));
      },
      sendRelativeMouse(dx, dy, buttons = 0) {
        relMoves.push([dx, dy, buttons]);
      },
      sendWheelHid(deltaY, deltaX = 0) {
        wheels.push([deltaY, deltaX]);
      },
      async getLedState() {
        return led;
      },
      onLedState(listener) {
        ledListeners.add(listener);
        return () => ledListeners.delete(listener);
      },
      sendPointer(xAbs, yAbs, buttons) {
        pointerReports.push({ xAbs, yAbs, buttons });
      },
      sendKeyboardReport(modifier, keys) {
        keyboardReports.push({ modifier, keys });
      },
      async captureKeyframe() {
        return state.frame;
      },
      requestKeyframe() {
        pliCount++;
      },
      onVideoFrame(listener) {
        videoListeners.add(listener);
        return () => videoListeners.delete(listener);
      },
      onDisconnect(listener) {
        disconnectListeners.add(listener);
        return () => disconnectListeners.delete(listener);
      },
      isConnected() {
        return connected;
      },
      async close() {
        connected = false;
        state.closeCount++;
      },
    };

    const emitVideo = (au: H264AccessUnit) => {
      for (const l of videoListeners) l(au);
    };
    const emitLed = (next: KeyboardLedState) => {
      for (const l of ledListeners) l(next);
    };
    const triggerDisconnect = (reason = "test disconnect") => {
      connected = false;
      for (const l of [...disconnectListeners]) l(reason);
    };

    return {
      session,
      state,
      led,
      emitVideo,
      emitLed,
      triggerDisconnect,
      releaseMacro: () => resolveHeld?.(),
      keyboardReports,
      pointerReports,
      macros,
      rpcCalls,
      typed,
      relMoves,
      wheels,
      getPliCount: () => pliCount,
    };
  }

  type Mock = ReturnType<typeof createMockSession>;
  let hostCounter = 0;
  const uniqueHost = () => `http://mock-jetkvm-${process.pid}-${Date.now()}-${++hostCounter}.local`;

  /** Run `fn` against a started proxy with a mock upstream. */
  async function withProxy(
    fn: (ctx: {
      mock: Mock;
      server: JetKvmProxyServer;
      client: ProxyClient;
      port: number;
      request: (method: string, route: string, body?: unknown) => Promise<Response>;
      viewer: () => Promise<{ send: (msg: unknown) => void; next: (type: string) => Promise<Record<string, unknown>> }>;
    }) => Promise<void>,
    opts: Partial<ProxyServerOptions> = {},
  ): Promise<void> {
    const mock = createMockSession();
    const server = new JetKvmProxyServer({
      baseUrl: uniqueHost(),
      idleTimeoutMs: 0,
      writeRegistry: false,
      sessionFactory: async () => mock.session,
      ...opts,
    });
    const entry = await server.start();
    const sockets: WebSocket[] = [];
    try {
      await fn({
        mock,
        server,
        client: new ProxyClient(entry),
        port: entry.port,
        request: (method, route, body) =>
          fetch(`http://127.0.0.1:${entry.port}${route}`, {
            method,
            headers: { Authorization: `Bearer ${entry.token}` },
            body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
          }),
        viewer: async () => {
          const ws = new WebSocket(`ws://127.0.0.1:${entry.port}/ws?token=${entry.token}`);
          sockets.push(ws);
          const msgs: Array<Record<string, unknown>> = [];
          ws.on("message", (data, isBinary) => {
            if (!isBinary) msgs.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
          });
          await new Promise<void>((resolve, reject) => {
            ws.once("open", resolve);
            ws.once("error", reject);
          });
          return {
            send: (msg) => ws.send(JSON.stringify(msg)),
            next: async (type) => {
              await until(() => msgs.some((m) => m.type === type), `viewer message "${type}"`);
              return msgs.splice(msgs.findIndex((m) => m.type === type), 1)[0];
            },
          };
        },
      });
    } finally {
      for (const ws of sockets) ws.close();
      await server.stop();
    }
  }

  async function until(cond: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  const key = (code: number): MacroStep[] => [{ modifier: 0, keys: [code], delayMs: 1 }];

  it("multiplexes H.264 video to multiple viewers and arbitrates agent vs human control", async () => {
    const mock = createMockSession();
    const fakeHost = `http://mock-jetkvm-${process.pid}-${Date.now()}.local`;
    const server = new JetKvmProxyServer({
      baseUrl: fakeHost,
      port: 0,
      bind: "127.0.0.1",
      idleTimeoutMs: 0,
      sessionFactory: async () => mock.session,
    });

    const entry = await server.start();
    try {
      // Registry discovery works and does not leak secrets
      const regRaw = fs.readFileSync(proxyRegistryPath(fakeHost), "utf8");
      assert.ok(!regRaw.includes("password"));
      const discovered = await discoverRunningProxy(fakeHost);
      assert.ok(discovered !== null);
      assert.equal(discovered.entry.port, entry.port);

      // Auth is enforced without token
      const unauthRes = await fetch(`http://127.0.0.1:${entry.port}/api/health`);
      assert.equal(unauthRes.status, 401);

      // HTML viewer loads with token
      const htmlRes = await fetch(entry.url);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("VideoDecoder"));

      // Connect two simultaneous WebSocket viewers
      const connectViewer = () =>
        new Promise<{ ws: WebSocket; msgs: Array<string | Buffer> }>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${entry.port}/ws?token=${entry.token}`);
          const msgs: Array<string | Buffer> = [];
          ws.on("message", (data, isBinary) => {
            msgs.push(isBinary ? Buffer.from(data as Buffer) : data.toString("utf8"));
          });
          ws.once("open", () => resolve({ ws, msgs }));
          ws.once("error", reject);
        });

      const v1 = await connectViewer();
      const v2 = await connectViewer();
      await new Promise((r) => setTimeout(r, 50));

      const client = new ProxyClient(entry);
      const health = await client.health();
      assert.equal(health.viewers, 2);
      assert.equal(health.controlMode, "agent");

      // Emit keyframe + delta frame and verify both viewers receive config + binary frames
      const sps = Buffer.from([0x67, 0x42, 0x00, 0x1f]);
      const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
      const idr = Buffer.from([0x65, 0x11, 0x22, 0x33]);
      const pSlice = Buffer.from([0x41, 0x44, 0x55]);
      mock.emitVideo({
        sps,
        pps,
        nals: [idr],
        isKeyframe: true,
        annexB: Buffer.concat([Buffer.from([0, 0, 0, 1]), sps, Buffer.from([0, 0, 0, 1]), pps, Buffer.from([0, 0, 0, 1]), idr]),
      });
      mock.emitVideo({
        sps,
        pps,
        nals: [pSlice],
        isKeyframe: false,
        annexB: Buffer.concat([Buffer.from([0, 0, 0, 1]), pSlice]),
      });
      await new Promise((r) => setTimeout(r, 50));

      for (const v of [v1, v2]) {
        const jsonMsgs = v.msgs.filter((m): m is string => typeof m === "string").map((s) => JSON.parse(s));
        const cfg = jsonMsgs.find((m) => m.type === "config");
        assert.ok(cfg, "viewer should receive avcC config");
        assert.equal(cfg.codec, "avc1.42001f");
        const binMsgs = v.msgs.filter((m): m is Buffer => Buffer.isBuffer(m));
        assert.equal(binMsgs.length, 2);
        assert.equal(binMsgs[0][0], 1); // keyframe flag
        assert.equal(binMsgs[1][0], 0); // delta flag
      }

      // Agent mode: CLI macro succeeds, viewer keyState is ignored
      await client.sendMacro([{ modifier: 0, keys: [0x04], delayMs: 20 }], true);
      assert.equal(mock.macros.length, 1);
      v1.ws.send(JSON.stringify({ type: "keyState", modifier: 0, keys: [0x05] }));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mock.keyboardReports.length, 0);

      // Human takes control: viewer input works, CLI macro gets 409 conflict
      v1.ws.send(JSON.stringify({ type: "setControlMode", mode: "user" }));
      await new Promise((r) => setTimeout(r, 30));
      v1.ws.send(JSON.stringify({ type: "keyState", modifier: MOD_LCTRL, keys: [0x06] }));
      v1.ws.send(JSON.stringify({ type: "pointer", xAbs: 1000, yAbs: 2000, buttons: 1 }));
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(mock.keyboardReports[0], { modifier: MOD_LCTRL, keys: [0x06] });
      assert.deepEqual(mock.pointerReports[0], { xAbs: 1000, yAbs: 2000, buttons: 1 });
      await assert.rejects(() => client.sendMacro([{ modifier: 0, keys: [0x04], delayMs: 20 }], true), /Human currently has control/);

      // Closing all viewers releases stuck keys and returns control to agent
      v1.ws.close();
      v2.ws.close();
      await new Promise((r) => setTimeout(r, 60));
      const healthAfter = await client.health();
      assert.equal(healthAfter.controlMode, "agent");
      assert.deepEqual(mock.keyboardReports[mock.keyboardReports.length - 1], { modifier: 0, keys: [] });

      // Graceful shutdown via HTTP API cleans up registry
      await client.shutdown();
      await server.waitUntilStopped();
      assert.equal(fs.existsSync(proxyRegistryPath(fakeHost)), false);
    } finally {
      await server.stop();
    }
  });

  it("answers 400 to invalid request targets and keeps running", async () => {
    await withProxy(async ({ port, client }) => {
      const raw = (lines: string[]) =>
        new Promise<string>((resolve, reject) => {
          const sock = net.connect(port, "127.0.0.1", () => sock.write(lines.join("\r\n") + "\r\n\r\n"));
          let data = "";
          sock.on("data", (d) => (data += d.toString("latin1")));
          sock.on("close", () => resolve(data));
          sock.on("error", reject);
        });
      const own = `Host: 127.0.0.1:${port}`;
      assert.match(await raw(["GET // HTTP/1.1", own, "Connection: close"]), /^HTTP\/1\.1 400 /);
      const upgrade = [own, "Connection: Upgrade", "Upgrade: websocket"];
      assert.match(await raw(["GET // HTTP/1.1", ...upgrade]), /^HTTP\/1\.1 400 /);
      assert.match(await raw(["GET /ws HTTP/1.1", ...upgrade]), /^HTTP\/1\.1 401 /);
      assert.equal((await client.health()).ok, true);
    });
  });

  /** The status of a request with arbitrary headers, which fetch() does not allow; 101 is an open WebSocket. */
  const statusOf = (port: number, method: string, route: string, headers: Record<string, string>, host = "127.0.0.1") =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ host, port, method, path: route, headers, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
  const WS_HEADERS = {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  };

  it("refuses foreign Host and Origin headers on every route, with or without a token", async () => {
    for (const noToken of [false, true]) {
      await withProxy(
        async ({ port, client, mock }) => {
          const token = (client as unknown as { token: string }).token;
          const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
          const check = async (headers: Record<string, string>, allowed: boolean) => {
            const label = JSON.stringify({ noToken, headers });
            for (const [method, route] of [["GET", "/"], ["GET", "/api/health"], ["POST", "/api/cancel"]]) {
              assert.equal(await statusOf(port, method, route, { ...auth, ...headers }), allowed ? 200 : 403, `${route} ${label}`);
            }
            assert.equal(await statusOf(port, "GET", "/ws", { ...auth, ...WS_HEADERS, ...headers }), allowed ? 101 : 403, `/ws ${label}`);
          };
          for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
            await check({ Host: host }, true);
            await check({ Host: host, Origin: `http://${host}` }, true);
          }
          const cancels = mock.state.cancelCount;
          for (const host of [`evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`, `127.0.0.1.evil.example:${port}`, `x@127.0.0.1:${port}`]) {
            await check({ Host: host }, false);
          }
          for (const origin of ["http://evil.example", "null", `https://127.0.0.1:${port}`, `http://127.0.0.1:${port + 1}`, `http://evil.example:${port}`]) {
            await check({ Host: `127.0.0.1:${port}`, Origin: origin }, false);
          }
          assert.equal(mock.state.cancelCount, cancels);
        },
        { noToken },
      );
    }
  });

  it("accepts the address a client connected to when bound to all interfaces", async (t) => {
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)?.address;
    if (!lan) return t.skip("no external IPv4 interface");
    await withProxy(
      async ({ port }) => {
        assert.equal(await statusOf(port, "GET", "/", { Host: `${lan}:${port}` }, lan), 200);
        assert.equal(await statusOf(port, "GET", "/", { Host: `evil.example:${port}` }, lan), 403);
        assert.equal(await statusOf(port, "GET", "/", { Host: `${lan}:${port}` }), 403);
      },
      { bind: "0.0.0.0", noToken: true },
    );
  });

  it("keeps running after WebSocket messages that are not commands", async () => {
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      await withProxy(async ({ client, viewer }) => {
        const v = await viewer();
        for (const msg of [null, 1, "x", [], true]) {
          v.send(msg);
          assert.match(String((await v.next("error")).message), /JSON objects/);
        }
        v.send({ type: { toString: null } });
        v.send({ type: "setControlMode", mode: "user" });
        v.send({ type: "combo", combos: [{ toString: null }] });
        await v.next("error");
        assert.equal((await client.health()).controlMode, "user");
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(rejections, []);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("splits huge macros, keeps normal ones whole, and answers 413 to oversized bodies", async () => {
    await withProxy(async ({ mock, client, request }) => {
      const steps = textToMacroSteps("abcde".repeat(3000), "en-US", 1);
      assert.equal(steps.length, 30_000);
      assert.ok(JSON.stringify({ steps }).length > 1024 * 1024);
      await client.sendMacro(steps, true);
      assert.ok(mock.macros.every((m) => m.steps.length <= 128 && m.isPaste));
      assert.deepEqual(mock.macros.flatMap((m) => m.steps), steps);

      mock.macros.length = 0;
      await client.sendMacro(steps.slice(0, 1000), true);
      assert.equal(mock.macros.length, 1);

      for (const size of [1.1, 8]) {
        const res = await request("POST", "/api/macro", "x".repeat(size * 1024 * 1024));
        assert.equal(res.status, 413);
        assert.match(((await res.json()) as { error: string }).error, /Payload Too Large/);
      }
      for (const bad of ["{", "null", "[]", "1"]) assert.equal((await request("POST", "/api/macro", bad)).status, 400, bad);
      assert.equal((await client.health()).ok, true);
    });
  });

  it("cancels macros on human takeover and only allows read-only RPCs meanwhile", async () => {
    await withProxy(async ({ mock, client, request, viewer }) => {
      mock.state.holdMacros = true;
      const running = assert.rejects(client.sendMacro(key(4), true), /cancelled/);
      await until(() => mock.macros.length === 1, "macro start");
      await client.setControlMode("user");
      await running;
      assert.equal(mock.state.cancelCount, 1);

      for (const method of ["setEDID", "mountWithHTTP", "wheelReport", "getaway"]) {
        assert.equal((await request("POST", "/api/rpc", { method })).status, 409, method);
        assert.ok(!mock.rpcCalls.some((c) => c.method === method));
      }
      for (const method of ["getVideoState", "listStorageFiles", "checkMountUrl"]) {
        assert.equal((await request("POST", "/api/rpc", { method })).status, 200, method);
      }
      for (const [route, body] of [
        ["/api/type-text", { text: "a" }],
        ["/api/pointer", { actions: [{ xAbs: 1, yAbs: 1, buttons: 0 }] }],
        ["/api/rel-mouse", { actions: [{ dx: 1, dy: 1 }] }],
        ["/api/wheel", { deltaY: 1 }],
      ] as const) {
        assert.equal((await request("POST", route, body)).status, 409, route);
      }
      assert.deepEqual([mock.typed, mock.pointerReports, mock.relMoves, mock.wheels], [[], [], [], []]);

      await client.setControlMode("agent");
      const v = await viewer();
      v.send({ type: "setControlMode", mode: "user" });
      await until(() => mock.state.cancelCount === 2, "cancel on WebSocket takeover");
    });
  });

  it("rejects agent input that was queued when a human took control", async () => {
    await withProxy(async ({ mock, client }) => {
      mock.state.holdMacros = true;
      const cancelled = assert.rejects(client.sendMacro(key(4), true), /cancelled/);
      await until(() => mock.macros.length === 1, "first macro");
      const queued = assert.rejects(client.sendMacro(key(5), true), /Human currently has control/);
      await new Promise((r) => setTimeout(r, 50));
      await client.setControlMode("user");
      await Promise.all([cancelled, queued]);
      assert.equal(mock.macros.length, 1);
    });
  });

  it("drops queued input on cancel or client disconnect, and the rest of a split macro", async () => {
    await withProxy(async ({ mock, client, port, request }) => {
      mock.state.holdMacros = true;
      const first = assert.rejects(client.sendMacro(key(4), true), /cancelled/);
      await until(() => mock.macros.length === 1, "first macro");
      const queued = assert.rejects(client.sendMacro(key(5), true), /Input was cancelled/);
      await new Promise((r) => setTimeout(r, 50));
      await client.cancelMacro();
      await Promise.all([first, queued]);
      assert.equal(mock.macros.length, 1);

      // A request that continues input from before the cancel is refused.
      assert.equal((await request("POST", "/api/macro", { steps: key(6), epoch: 0 })).status, 409);
      assert.equal(mock.macros.length, 1);

      const second = client.sendMacro(key(7), true);
      await until(() => mock.macros.length === 2, "second macro");
      const abort = new AbortController();
      const token = (client as unknown as { token: string }).token;
      const gone = fetch(`http://127.0.0.1:${port}/api/macro`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ steps: key(8) }),
        signal: abort.signal,
      });
      await new Promise((r) => setTimeout(r, 50));
      abort.abort();
      await assert.rejects(gone);
      await new Promise((r) => setTimeout(r, 50));
      mock.releaseMacro();
      await second;
      mock.state.holdMacros = false;
      await client.sendMacro(key(9), true);
      assert.deepEqual(mock.macros.map((m) => m.steps[0].keys[0]), [4, 7, 9]);
    });
  });

  it("reports viewer command errors and runs viewer combos under the command lock", async () => {
    await withProxy(async ({ mock, client, viewer }) => {
      const v = await viewer();
      v.send({ type: "setControlMode", mode: "user" });
      v.send({ type: "paste", text: "한글" });
      assert.match(String((await v.next("error")).message), /not supported in keyboard layout/);
      assert.equal(mock.macros.length, 0);

      mock.state.holdMacros = true;
      v.send({ type: "paste", text: "a" });
      await until(() => mock.macros.length === 1, "paste start");
      assert.equal((await client.health()).agentActivity, "viewer:paste");
      v.send({ type: "combo", combos: ["ctrl+c"] });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(mock.macros.length, 1, "combo must wait for the paste");
      mock.releaseMacro();
      await until(() => mock.macros.length === 2, "combo start");
      assert.equal(mock.macros[1].steps[0].modifier, MOD_LCTRL);

      const before = mock.state.cancelCount;
      v.send({ type: "cancelMacro" });
      assert.match(String((await v.next("error")).message), /cancelled/);
      assert.equal(mock.state.cancelCount, before + 1);
    });
  });

  it("waits for a region to change and settle without blocking other commands", async () => {
    await withProxy(async ({ mock, client, request }) => {
      const screen = (left: number, right: number) =>
        encodePcmKeyframe(320, 192, (x) => (x < 160 ? left : right));
      mock.state.video = { ready: true, width: 320, height: 180, fps: 30 };
      mock.state.frame = screen(40, 40);
      let done = false;
      const waiting = client
        .wait({ waitMs: 10_000, intervalMs: 20, threshold: 0.02, area: "left", settleMs: 300 })
        .finally(() => (done = true));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal((await client.health()).agentActivity, "wait");

      const t0 = Date.now();
      await client.cancelMacro();
      await client.sendMacro(key(4), true);
      assert.ok(Date.now() - t0 < 1000);
      assert.equal(done, false);

      mock.state.frame = screen(40, 200); // outside the region
      await new Promise((r) => setTimeout(r, 450));
      assert.equal(done, false);

      mock.state.frame = screen(120, 200);
      await new Promise((r) => setTimeout(r, 150));
      mock.state.frame = screen(200, 200);
      const lastChange = Date.now();
      const result = await waiting;
      assert.ok(Date.now() - lastChange >= 300, "must stay still for settleMs after the last change");
      assert.deepEqual([result.width, result.height, result.diff], [320, 180, "1.0000"]);
      assert.equal(decodePng(result.png).pixels[0] > 200, true);

      const opts = { waitMs: 100, intervalMs: 20, threshold: 0.02 };
      await assert.rejects(client.wait(opts), /did not change/);
      assert.equal((await request("POST", "/api/wait", { ...opts, area: "nowhere" })).status, 400);

      // Without settleMs the first change is enough.
      const immediate = client.wait({ ...opts, waitMs: 5000 });
      await new Promise((r) => setTimeout(r, 60));
      mock.state.frame = screen(40, 40);
      assert.equal((await immediate).diff, "1.0000");

      // A change to a larger resolution must not cut the image to the old size.
      const resized = client.wait({ ...opts, waitMs: 5000 });
      await new Promise((r) => setTimeout(r, 60));
      mock.state.video = { ready: true, width: 640, height: 360, fps: 30 };
      mock.state.frame = encodePcmKeyframe(640, 368, () => 200);
      const larger = await resized;
      assert.deepEqual([larger.width, larger.height], [640, 360]);
    });
  });

  it("takes a fresh baseline and ends a wait at its deadline", async () => {
    assert.deepEqual([-5, 100, 2000, 60_000].map(captureBudgetMs), [250, 250, 2000, 10_000]);
    await withProxy(async ({ mock, client }) => {
      mock.state.video = { ready: true, width: 32, height: 16, fps: 30 };
      const frame = encodePcmKeyframe(32, 16, () => 90);
      const calls: Array<[number, boolean]> = [];
      let stuck = false;
      mock.session.captureKeyframe = async (timeoutMs = 0, fresh = false) => {
        calls.push([timeoutMs, fresh]);
        if (!stuck) return frame;
        await new Promise((r) => setTimeout(r, timeoutMs));
        throw new Error(`timed out (${timeoutMs}ms): waiting for H.264 keyframe (check HDMI signal)`);
      };
      const timed = async (match: RegExp, intervalMs = 100) => {
        const t0 = Date.now();
        await assert.rejects(client.wait({ waitMs: 600, intervalMs, threshold: 0.01 }), match);
        return Date.now() - t0;
      };

      // Keyframes stop arriving after the baseline.
      setTimeout(() => (stuck = true), 50);
      let ms = await timed(/did not change by >=0.01 within 600ms; the last capture timed out/);
      assert.ok(ms >= 590 && ms < 1300, `${ms}ms`);
      assert.ok(calls.length >= 2 && calls.every(([budget, fresh]) => fresh && budget <= 600), JSON.stringify(calls));

      // Not even a baseline arrives.
      ms = await timed(/timed out \(\d+ms\): waiting for H.264 keyframe/);
      assert.ok(ms < 1300, `${ms}ms`);

      // The interval does not outlast the deadline either.
      stuck = false;
      ms = await timed(/did not change/, 5000);
      assert.ok(ms < 1300, `${ms}ms`);
    });
  });

  it("does not take a lost session for an unchanged screen", async () => {
    let n = 0;
    const session = {
      rpc: async <T>() => null as T,
      captureKeyframe: async () => {
        if (n++ > 0) throw new Error("session disconnected: ICE state: failed");
        return encodePcmKeyframe(32, 16, () => 90);
      },
    };
    await assert.rejects(
      waitForScreenChange(session, { ready: true, width: 32, height: 16, fps: 30 }, { waitMs: 50, intervalMs: 50, threshold: 0.01, settleMs: 0 }),
      /session disconnected/,
    );
  });

  it("records upstream video to a file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jetkvm-proxy-rec-"));
    try {
      await withProxy(async ({ mock, server, client, port }) => {
        const outPath = path.join(tmpDir, "out.h264");
        const annexB = encodePcmKeyframe(32, 16, () => 90);
        const [, sps, pps, idr] = annexB.toString("latin1").split("\0\0\0\x01").map((n) => Buffer.from(n, "latin1"));
        const unit: H264AccessUnit = { sps, pps, nals: [idr], isKeyframe: true, annexB };

        assert.equal((await client.health()).recording, false);
        const pli = mock.getPliCount();
        await client.startRecording(outPath);
        assert.equal(mock.getPliCount(), pli + 1);
        assert.equal((await client.health()).recording, true);
        await assert.rejects(client.startRecording(outPath), /already in progress/);
        mock.emitVideo(unit);
        mock.emitVideo(unit);
        const stats = await client.stopRecording();
        assert.equal(stats.outPath, outPath);
        assert.equal(stats.frameCount, 2);
        assert.equal(stats.bytesWritten, annexB.length * 2);
        assert.deepEqual(fs.readFileSync(outPath), Buffer.concat([annexB, annexB]));
        assert.equal((await client.health()).recording, false);
        await assert.rejects(client.stopRecording(), /No recording is in progress/);

        // An existing file is never touched.
        await assert.rejects(client.startRecording(outPath), /already exists/);
        assert.equal(fs.statSync(outPath).size, annexB.length * 2);
        assert.equal((await client.health()).recording, false);

        const token = (client as unknown as { token: string }).token;
        const crossOrigin = await fetch(`http://127.0.0.1:${port}/api/record/start`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, Origin: "http://evil.example" },
          body: JSON.stringify({ outPath }),
        });
        assert.equal(crossOrigin.status, 403);

        // Without a stop request, the recording ends at its limit and its result stays available once.
        const limited = path.join(tmpDir, "limited.h264");
        await client.startRecording(limited, { maxDurationMs: 100 });
        mock.emitVideo(unit);
        assert.equal((await client.health()).recording, true);
        await until(() => !server.getHealth().recording, "recording limit");
        mock.emitVideo(unit);
        assert.equal(fs.statSync(limited).size, annexB.length);
        assert.equal((await client.stopRecording()).frameCount, 1);
        await assert.rejects(client.stopRecording(), /No recording is in progress/);
        await assert.rejects(client.startRecording(path.join(tmpDir, "x"), { maxDurationMs: -1 }), /positive/);

        // The timer of a stopped recording does not end the next one.
        await client.startRecording(path.join(tmpDir, "one.h264"), { maxDurationMs: 100 });
        await client.stopRecording();
        await client.startRecording(path.join(tmpDir, "two.h264"));
        await new Promise((r) => setTimeout(r, 150));
        assert.equal((await client.health()).recording, true);
        await client.stopRecording();
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not let the viewer token record or shut down", async () => {
    const baseUrl = uniqueHost();
    await withProxy(
      async ({ request, client, server }) => {
        const outPath = path.join(os.tmpdir(), `jetkvm-viewer-token-${process.pid}.h264`);
        const regPath = proxyRegistryPath(baseUrl);
        const { adminToken, token } = JSON.parse(fs.readFileSync(regPath, "utf8")) as { adminToken: string; token: string };
        assert.ok(adminToken && adminToken !== token);
        if (process.platform !== "win32") assert.equal(fs.statSync(regPath).mode & 0o777, 0o600);
        // `request` uses the viewer token.
        for (const route of ["/api/record/start", "/api/record/stop", "/api/shutdown"]) {
          assert.equal((await request("POST", route, { outPath })).status, 403, route);
          assert.equal((await request("POST", `${route}?token=${adminToken}`, { outPath })).status, 403, route);
        }
        assert.equal(fs.existsSync(outPath), false);
        assert.equal((await request("GET", "/api/health")).status, 200);
        const shown = (await (await request("GET", "/")).text()) + JSON.stringify(await client.health()) + server.viewerUrl;
        assert.ok(!shown.includes(adminToken));

        const found = await discoverRunningProxy(baseUrl);
        await found!.client.shutdown();
        await server.waitUntilStopped();
      },
      { baseUrl, writeRegistry: true },
    );
  });

  it("closes a session that finishes connecting after stop()", async () => {
    const first = createMockSession();
    const late = createMockSession();
    let connects = 0;
    let finishConnect!: () => void;
    const gate = new Promise<void>((r) => (finishConnect = r));
    const server = new JetKvmProxyServer({
      baseUrl: uniqueHost(),
      idleTimeoutMs: 0,
      writeRegistry: false,
      sessionFactory: async () => {
        if (++connects === 1) return first.session;
        await gate;
        return late.session;
      },
    });
    await server.start();
    first.triggerDisconnect();
    await until(() => connects === 2, "reconnect");
    await server.stop();
    assert.equal(late.state.closeCount, 0);
    finishConnect();
    await until(() => late.state.closeCount === 1, "late session close");
    assert.equal(server.getHealth().connected, false);
  });

  it("retries the first connection, but not a rejected login", async () => {
    const mock = createMockSession();
    let connects = 0;
    await withProxy(async ({ client }) => assert.equal((await client.health()).connected, true), {
      sessionFactory: async () => {
        if (++connects < 3) throw new Error("ECONNREFUSED 10.0.0.1:40123");
        return mock.session;
      },
    });
    assert.equal(connects, 3);

    for (const [message, retries, expected] of [
      ["login failed (401): Invalid password", 2, 1],
      ["ECONNREFUSED", 0, 1],
      ["ECONNREFUSED", 1, 2],
    ] as const) {
      connects = 0;
      const server = new JetKvmProxyServer({
        baseUrl: uniqueHost(),
        writeRegistry: false,
        initialConnectRetries: retries,
        sessionFactory: async () => {
          connects++;
          throw new Error(message);
        },
      });
      await assert.rejects(server.start(), (err: Error) => err.message === message);
      assert.equal(connects, expected);
    }
  });

  it("registers and discovers a proxy by device ID", async () => {
    const file = (key: string) => path.join(os.tmpdir(), `jetkvm-proxy-${hostHash(key)}.json`);
    assert.equal(proxyRegistryPath("device:MINI-01"), file("device:mini-01"));
    assert.equal(proxyRegistryPath("kvm.local/"), file("http://kvm.local"));

    const baseUrl = uniqueHost();
    const deviceId = `Unit-${process.pid}-${Date.now()}`;
    const lockKeys: Array<string | undefined> = [];
    const mock = createMockSession();
    await withProxy(
      async ({ port }) => {
        for (const [url, id] of [[uniqueHost(), deviceId.toLowerCase()], [baseUrl, deviceId], [baseUrl, undefined]] as const) {
          const found = await discoverRunningProxy(url, id);
          assert.equal(found?.entry.port, port);
          assert.equal(found.entry.deviceId, deviceId);
        }
        assert.equal(await discoverRunningProxy(baseUrl, "another-device"), null);
      },
      {
        baseUrl,
        deviceId,
        writeRegistry: true,
        sessionFactory: async (opts) => {
          lockKeys.push(opts.lockKey);
          return mock.session;
        },
      },
    );
    assert.deepEqual(lockKeys, [`device:${deviceId}`]);
    assert.equal(fs.existsSync(proxyRegistryPath(`device:${deviceId}`)), false);
    assert.equal(fs.existsSync(proxyRegistryPath(baseUrl)), false);
  });

  it("round-trips typed text, relative mouse, wheel and LED state", async () => {
    await withProxy(async ({ mock, client, viewer }) => {
      await client.sendTypeText("안녕 hello", { paste: false, delayMs: 5 });
      assert.equal(mock.typed[0].text, "안녕 hello");
      assert.equal(mock.typed[0].opts?.paste, false);
      assert.equal(mock.typed[0].opts?.delayMs, 5);

      mock.typed.length = 0;
      const long = "가나다\n".repeat(13_000); // 130 kB of UTF-8
      await client.sendTypeText(long);
      assert.equal(mock.typed.length, 3);
      assert.ok(mock.typed.every((t) => Buffer.byteLength(t.text) <= 60 * 1024));
      assert.equal(mock.typed.map((t) => t.text).join(""), long);

      await client.sendRelativeMouseActions([{ dx: 5, dy: -3, buttons: 1, delayMs: 1 }, { dx: 0, dy: 0 }]);
      assert.deepEqual(mock.relMoves, [[5, -3, 1], [0, 0, 0]]);

      await client.sendWheel(-2, 3);
      assert.deepEqual(mock.wheels, [[-2, 3]]);
      delete mock.session.sendWheelHid;
      await client.sendWheel(4);
      assert.deepEqual(mock.rpcCalls.at(-1), { method: "wheelReport", params: { wheelY: 4, wheelX: 0 } });
      await assert.rejects(client.sendWheel(0, 1), /horizontal/);

      assert.deepEqual(await client.getLedState(), mock.led);
      assert.equal((await client.health()).capsLock, true);
      const v = await viewer();
      assert.equal((await v.next("led")).capsLock, true);
      mock.emitLed({ ...mock.led, raw: 0, capsLock: false });
      assert.equal((await v.next("led")).capsLock, false);
      assert.equal((await client.health()).capsLock, false);
    });
  });

  it("releases a held button when mouse actions are cancelled midway", async () => {
    await withProxy(async ({ mock, client }) => {
      const drag = client.sendPointerActions([
        { xAbs: 10, yAbs: 20, buttons: 1, delayMs: 200 },
        { xAbs: 30, yAbs: 40, buttons: 1 },
      ]);
      const failed = assert.rejects(drag, /Input was cancelled/);
      await until(() => mock.pointerReports.length === 1, "drag start");
      await client.cancelMacro();
      await failed;
      assert.deepEqual(mock.pointerReports.at(-1), { xAbs: 10, yAbs: 20, buttons: 0 });
      assert.equal(mock.pointerReports.length, 2);
    });
  });
});

describe("JetKvmSession HID protocol", () => {
  interface Internals {
    hidDc: unknown;
    rpcDc: unknown;
    handleHidMessage(data: Buffer): void;
    handleRpcMessage(data: string): void;
    notifyDisconnect(reason: string): void;
  }

  /** A session with fake data channels, as if already connected. */
  function fakeSession() {
    const Ctor = JetKvmSession as unknown as new (baseUrl: string, verbose: boolean) => JetKvmSession;
    const session = new Ctor("http://kvm.test", false);
    const internals = session as unknown as Internals;
    const sent: Buffer[] = [];
    const rpcs: Array<{ id: number; method: string }> = [];
    internals.hidDc = { readyState: "open", send: (b: Buffer) => sent.push(b), close() {} };
    internals.rpcDc = {
      readyState: "open",
      send: (t: string) => rpcs.push(JSON.parse(t) as { id: number; method: string }),
      close() {},
    };
    const tick = () => new Promise((r) => setImmediate(r));
    const receive = async (...bytes: number[]) => {
      internals.handleHidMessage(Buffer.from(bytes));
      await tick();
    };
    return { session, internals, sent, rpcs, tick, receive };
  }

  const steps = (n: number): MacroStep[] => Array.from({ length: n }, () => ({ modifier: 0, keys: [4], delayMs: 1 }));

  it("sends each macro chunk with a new run ID after the previous run stopped", async () => {
    const { session, sent, receive } = fakeSession();
    const done = session.sendMacro(steps(300), true);
    assert.deepEqual(sent.map((b) => b[1]), [1]);
    await receive(0x34, 1, 1); // running
    await receive(0x34, 0, 9); // another run stopped
    assert.equal(sent.length, 1);
    await receive(0x34, 0, 1);
    assert.deepEqual(sent.map((b) => b[1]), [1, 2]);
    await assert.rejects(session.sendMacro(steps(1)), /still running/);
    await receive(0x34, 0, 0); // older firmware without run IDs
    assert.deepEqual(sent.map((b) => b.readUInt32BE(2)), [128, 128, 44]);
    await receive(0x34, 0, sent[2][1]);
    await done;

    const wrapping = session.sendMacro(steps(129), 255);
    assert.equal(sent.at(-1)![1], 255);
    await receive(0x34, 0, 255);
    assert.equal(sent.at(-1)![1], 1);
    await receive(0x34, 0, 1);
    await wrapping;
  });

  it("sends typed text run by run", async () => {
    const { session, sent, receive, tick } = fakeSession();
    const text = "a".repeat(70 * 1024);
    const done = session.sendTypeText(text, { delayMs: 1 });
    assert.equal(sent.length, 5); // 60 KiB in 12 KiB chunks
    await tick();
    assert.equal(sent.length, 5);
    await receive(0x34, 0, sent[0][2]);
    assert.equal(sent.length, 6);
    assert.notEqual(sent[5][2], sent[0][2]);
    await receive(0x34, 0, sent[5][2]);
    await done;
    assert.equal(Buffer.concat(sent.map((b) => b.subarray(5))).toString(), text);

    sent.length = 0;
    const slow = session.sendTypeText("b".repeat(5000), { paste: false });
    assert.equal(sent.length, 1);
    await receive(0x34, 0, sent[0][2]);
    assert.equal(sent.length, 2);
    await receive(0x34, 0, sent[1][2]);
    await slow;
  });

  it("rejects pending work at once on cancel, disconnect and close", async () => {
    const a = fakeSession();
    const cancelled = assert.rejects(a.session.sendMacro(steps(200)), /cancelled/);
    a.session.cancelMacro();
    await cancelled;
    assert.deepEqual([...a.sent.at(-1)!], [0x08]);
    assert.equal(a.sent.length, 2);

    const lost = [
      assert.rejects(a.session.sendMacro(steps(1)), /disconnected: peer failed/),
      assert.rejects(a.session.rpc("getEDID"), /disconnected: peer failed/),
    ];
    a.internals.notifyDisconnect("peer failed");
    await Promise.all(lost);

    const b = fakeSession();
    const closed = assert.rejects(b.session.sendTypeText("x"), /session closed/);
    await b.session.close();
    await closed;
  });

  it("cancels a macro without a completion report, and lets the next one run", async () => {
    // Bounded by the chunk itself, and an explicit limit is a minimum.
    assert.equal(macroRunTimeoutMs(steps(128)), 128 * 21 + 10_000);
    assert.equal(macroRunTimeoutMs(steps(4), 5000), 5084);
    assert.equal(macroRunTimeoutMs(steps(4), 60_000), 60_000);

    const { session, sent, tick, receive } = fakeSession();
    const { mock } = await import("node:test");
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const lost = assert.rejects(session.sendMacro(steps(4), true, 5000), isMacroTimeout);
      mock.timers.tick(5083);
      await tick();
      assert.equal(sent.length, 1);
      mock.timers.tick(1);
      await lost;
      assert.deepEqual([...sent[1]], [0x08]);
      const next = session.sendMacro(steps(1));
      await receive(0x34, 0, sent[0][1]); // the late report of the first run
      await receive(0x34, 0, sent[2][1]);
      await next;
      assert.equal(sent.length, 3);
    } finally {
      mock.timers.reset();
    }
  });

  it("releases held video packets on a still screen, and names a lost session", async () => {
    const { session, internals } = fakeSession();
    const video = internals as unknown as {
      videoTransceiver: unknown;
      pc: unknown;
      depacketizer: H264Depacketizer;
      reorderTimer: unknown;
      startReorderTimer(): void;
    };
    let plis = 0;
    video.videoTransceiver = { receiver: { sendRtcpPLI: async () => void plis++ } };
    video.pc = { iceConnectionState: "completed", connectionState: "connected", close() {} };
    video.startReorderTimer();
    const idr = Buffer.from([0x65, 0xaa]);
    const packets: Array<[Buffer, boolean, number]> = [
      [Buffer.from([0x67, 0x42, 0x00, 0x1f]), false, 0],
      [Buffer.from([0x68, 0xce, 0x3c, 0x80]), false, 1],
      [idr, true, 3], // 2 is lost
      [idr, true, 4],
    ];
    const frame = session.captureKeyframe(5000, true);
    for (const p of packets) assert.deepEqual(video.depacketizer.pushRtpPacket(...p), []);
    assert.deepEqual((await frame).subarray(-2), idr);
    assert.ok(plis >= 2);

    await assert.rejects(session.captureKeyframe(20, true), /timed out \(20ms\): waiting for H.264 keyframe \(check HDMI/);
    video.pc = { iceConnectionState: "disconnected", connectionState: "disconnected", close() {} };
    await assert.rejects(session.captureKeyframe(20, true), /^Error: WebRTC session disconnected while waiting for keyframe$/);
    await session.close();
    assert.equal(video.reorderTimer, null);
  });

  it("shows why fetch failed", async () => {
    const err = await fetch("http://127.0.0.1:1/").catch((e: unknown) => e);
    assert.match(formatFetchError(err), /^fetch failed \(.+\)$/);
    const cause = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:80"), { code: "ECONNREFUSED" });
    assert.equal(formatFetchError(new TypeError("fetch failed", { cause })), "fetch failed (connect ECONNREFUSED 10.0.0.1:80)");
    const closed = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    assert.equal(formatFetchError(new TypeError("fetch failed", { cause: closed })), "fetch failed (UND_ERR_SOCKET: other side closed)");
    const multi = Object.assign(new AggregateError([cause]), { code: "ECONNREFUSED" });
    assert.equal(formatFetchError(new TypeError("fetch failed", { cause: multi })), "fetch failed (connect ECONNREFUSED 10.0.0.1:80)");
    assert.equal(formatFetchError(new Error("plain")), "plain");
  });

  it("encodes relative mouse and wheel, and tracks LED state", async () => {
    const { session, internals, sent, rpcs, receive } = fakeSession();
    session.sendRelativeMouse(1, -1, 2);
    session.sendWheelHid(-1, 2);
    assert.deepEqual(sent.map((b) => [...b]), [[6, 1, 255, 2], [4, 255, 2]]);

    assert.equal(session.getCachedLedState(), null);
    const queried = session.getLedState();
    assert.equal(rpcs[0].method, "getKeyboardLedState");
    internals.handleRpcMessage(JSON.stringify({ id: rpcs[0].id, result: { caps_lock: true, num_lock: false } }));
    assert.equal((await queried).capsLock, true);

    const seen: number[] = [];
    const off = session.onLedState((s) => seen.push(s.raw));
    await receive(0x32, 5);
    off();
    await receive(0x32, 2);
    assert.deepEqual(seen, [5]);
    assert.equal(session.getCachedLedState()?.capsLock, true);
    assert.equal((await session.getLedState()).raw, 2);
    assert.equal(rpcs.length, 1);

    assert.equal(normalizeLedState(3).numLock, true);
    assert.equal(normalizeLedState({ capsLock: true, scrollLock: true }).raw, 6);
    assert.throws(() => normalizeLedState({}), /Unexpected keyboard LED state/);
  });
});

describe("Viewer page", () => {
  it("has valid script with error toast, CAPS badge and cancel button", () => {
    const html = renderViewerHtml({ host: "http://kvm.test", token: "t", initialControlMode: "agent" });
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    assert.doesNotThrow(() => new Function(script));
    for (const id of ["toast", "capsPill", "cancelBtn"]) {
      assert.ok(html.includes(`id="${id}"`) && script.includes(`getElementById("${id}")`), id);
    }
  });
});
