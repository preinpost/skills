import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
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
  ProxyUpstreamSession,
  discoverRunningProxy,
  proxyRegistryPath,
} from "../src/proxy.js";
import { loginLocal } from "../src/session.js";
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
  thumbDiffFraction,
} from "../src/video.js";
import WebSocket from "ws";

/** Encode a gray image as one baseline H.264 IDR frame of raw (I_PCM) macroblocks. Dimensions are multiples of 16. */
function encodePcmKeyframe(width: number, height: number, lumaAt: (x: number, y: number) => number): Buffer {
  class Bits {
    readonly bytes: number[] = [];
    private count = 0;
    u(n: number, value: number): this {
      for (let i = n - 1; i >= 0; i--) {
        if (this.count % 8 === 0) this.bytes.push(0);
        this.bytes[this.bytes.length - 1] |= ((value >> i) & 1) << (7 - (this.count % 8));
        this.count++;
      }
      return this;
    }
    ue(value: number): this {
      const len = 32 - Math.clz32(value + 1);
      return this.u(len - 1, 0).u(len, value + 1);
    }
    align(): this {
      while (this.count % 8 !== 0) this.u(1, 0);
      return this;
    }
  }
  const mbW = width / 16;
  const mbH = height / 16;
  const sps = new Bits().u(8, 0x67).u(8, 66).u(8, 0xc0).u(8, 30);
  sps.ue(0).ue(0).ue(2).ue(1).u(1, 0).ue(mbW - 1).ue(mbH - 1).u(1, 1).u(1, 1).u(1, 0).u(1, 0).u(1, 1).align();
  const pps = new Bits().u(8, 0x68);
  pps.ue(0).ue(0).u(2, 0).ue(0).ue(0).ue(0).u(3, 0).ue(0).ue(0).ue(0).u(1, 1).u(2, 0).u(1, 1).align();
  const idr = new Bits().u(8, 0x65);
  idr.ue(0).ue(7).ue(0).u(4, 0).ue(0).u(2, 0).ue(0).ue(1);
  for (let mb = 0; mb < mbW * mbH; mb++) {
    const x0 = (mb % mbW) * 16;
    const y0 = Math.floor(mb / mbW) * 16;
    idr.ue(25).align();
    for (let i = 0; i < 256; i++) idr.u(8, lumaAt(x0 + (i % 16), y0 + (i >> 4)));
    for (let i = 0; i < 128; i++) idr.u(8, 128);
  }
  idr.u(1, 1).align();
  return Buffer.concat([sps, pps, idr].flatMap((b) => [Buffer.from([0, 0, 0, 1]), Buffer.from(b.bytes)]));
}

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

    assert.equal(dep.pushPacketUnit(sps, false, 100), null);
    assert.equal(dep.pushPacketUnit(pps, false, 101), null);
    const first = dep.pushPacketUnit(idr, true, 102);
    assert.ok(first?.isKeyframe);

    // Jump seq 102 -> 105 (packets 103 & 104 lost!)
    assert.equal(dep.pushPacketUnit(pSlice, true, 105), null);
    assert.equal(losses, 1);

    // Subsequent P-frame before IDR is also dropped so decoder isn't fed broken references
    assert.equal(dep.pushPacketUnit(pSlice, true, 106), null);

    // Next clean IDR recovers the stream
    const recovered = dep.pushPacketUnit(idr, true, 107);
    assert.ok(recovered?.isKeyframe);
    const nextP = dep.pushPacketUnit(pSlice, true, 108);
    assert.ok(nextP && !nextP.isKeyframe);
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
    let pliCount = 0;
    let connected = true;

    const session: ProxyUpstreamSession = {
      async rpc<T = unknown>(method: string): Promise<T> {
        if (method === "getVideoState") {
          return { ready: true, width: 1920, height: 1080, fps: 30 } as T;
        }
        if (method === "getKeyboardLayout") {
          return "en-US" as T;
        }
        return { method } as T;
      },
      async sendMacro(steps, isPaste) {
        macros.push({ steps, isPaste });
      },
      sendPointer(xAbs, yAbs, buttons) {
        pointerReports.push({ xAbs, yAbs, buttons });
      },
      sendKeyboardReport(modifier, keys) {
        keyboardReports.push({ modifier, keys });
      },
      async captureKeyframe() {
        return Buffer.alloc(0);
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
      },
    };

    const emitVideo = (au: H264AccessUnit) => {
      for (const l of videoListeners) l(au);
    };

    return { session, emitVideo, keyboardReports, pointerReports, macros, getPliCount: () => pliCount };
  }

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
});
