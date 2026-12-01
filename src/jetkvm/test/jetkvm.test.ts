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
  MacroStep,
  combosToMacroSteps,
  encodeKeyboardReport,
  encodeMacroReport,
  encodePointerReport,
  expandEscapes,
  parseKeyCombo,
  textToMacroSteps,
} from "../src/hid.js";
import { acquireDeviceLock } from "../src/lock.js";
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
  buildAvcc,
  cropPng,
  decodePng,
  encodePng,
  nalsToAvccSample,
  resolveCropRect,
  thumbDiffFraction,
} from "../src/video.js";
import WebSocket from "ws";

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
