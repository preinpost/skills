import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MOD_LALT,
  MOD_LCTRL,
  MOD_LSHIFT,
  combosToMacroSteps,
  encodeMacroReport,
  encodePointerReport,
  expandEscapes,
  parseKeyCombo,
  textToMacroSteps,
} from "../src/hid.js";
import { acquireDeviceLock } from "../src/lock.js";
import { loginLocal } from "../src/session.js";
import {
  H264Depacketizer,
  cropPng,
  decodePng,
  encodePng,
  resolveCropRect,
  thumbDiffFraction,
} from "../src/video.js";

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
