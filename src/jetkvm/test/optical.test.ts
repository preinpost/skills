import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import {
  DEFAULT_OPTICAL_GRID,
  OpticalReassembler,
  decodeOpticalFromLuma,
  encodeOpticalPayload,
  generateOpticalAnsiEncoder,
  generateOpticalHtmlEncoder,
  opticalCrc32,
  renderOpticalGridToLuma,
  rgbToLuma,
} from "../src/optical.js";

/** Deterministic PRNG (Mulberry32) so noise tests are reproducible. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic pseudo-random binary payload (incompressible to exercise multi-frame). */
function makeBinaryPayload(length: number, seed: number): Buffer {
  const rng = makeRng(seed);
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    out[i] = Math.floor(rng() * 256);
  }
  return out;
}

function boxBlur3x3(src: Uint8Array, width: number, height: number): Uint8Array {
  const dst = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let count = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const rowOff = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          sum += src[rowOff + nx];
          count++;
        }
      }
      dst[y * width + x] = Math.round(sum / count);
    }
  }
  return dst;
}

function addUniformNoise(src: Uint8Array, amplitude: number, seed: number): Uint8Array {
  const rng = makeRng(seed);
  const dst = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const delta = Math.round((rng() * 2 - 1) * amplitude);
    const v = src[i] + delta;
    dst[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return dst;
}

function bilinearResize(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH);
  const xScale = srcW / dstW;
  const yScale = srcH / dstH;
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.max(0, Math.min(srcH - 1, (dy + 0.5) * yScale - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    for (let dx = 0; dx < dstW; dx++) {
      const sx = Math.max(0, Math.min(srcW - 1, (dx + 0.5) * xScale - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;

      const v00 = src[y0 * srcW + x0];
      const v10 = src[y0 * srcW + x1];
      const v01 = src[y1 * srcW + x0];
      const v11 = src[y1 * srcW + x1];
      const top = v00 + (v10 - v00) * fx;
      const bot = v01 + (v11 - v01) * fx;
      dst[dy * dstW + dx] = Math.round(top + (bot - top) * fy);
    }
  }
  return dst;
}

/** Draw a simulated top header bar across the canvas. */
function drawHeaderBar(luma: Uint8Array, width: number, barHeight: number): void {
  for (let y = 0; y < barHeight; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      // Dark header bar with light stripe accents simulating window chrome / status bar
      luma[rowOff + x] = y >= 14 && y <= 24 && x % 40 < 20 ? 210 : 38;
    }
  }
}

/** Locate the first data cell index for a given grid (matching optical.ts layout). */
function firstDataCellIndex(cols: number, rows: number): number {
  const calStart = Math.floor((cols - 8) / 2);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const inTL = r < 6 && c < 6;
      const inTR = r < 6 && c >= cols - 6;
      const inBL = r >= rows - 6 && c < 6;
      const inBR = r >= rows - 6 && c >= cols - 6;
      if (inTL || inTR || inBL || inBR) continue;
      if (r === 0 && c >= calStart && c < calStart + 8) continue;
      return r * cols + c;
    }
  }
  throw new Error("No data cell found");
}

describe("Optical 2D frame codec", () => {
  it("computes standard IEEE CRC32 check value", () => {
    assert.equal(opticalCrc32(Buffer.from("123456789", "ascii")), 0xcbf43926);
  });

  it("round-trips small text, empty buffer, and 2 KiB multi-frame binary payload with SHA-256 match", () => {
    // Small text (auto-compress or raw)
    const text = Buffer.from("JetKVM optical test payload: 안녕하세요! ".repeat(4), "utf8");
    const encText = encodeOpticalPayload(text);
    const reasmText = new OpticalReassembler();
    for (const grid of encText.frames) {
      const rendered = renderOpticalGridToLuma(grid, encText.cols, encText.rows, { cellPx: 8 });
      const decoded = decodeOpticalFromLuma(rendered.luma, rendered.width, rendered.height, {
        cols: encText.cols,
        rows: encText.rows,
      });
      assert.ok(decoded !== null, "expected text frame to decode");
      const res = reasmText.addFrame(decoded);
      assert.equal(res.accepted, true);
      assert.equal(res.duplicate, false);
    }
    assert.equal(reasmText.isComplete(), true);
    const outText = reasmText.assemble();
    assert.equal(outText.sha256, encText.sha256);
    assert.deepEqual(outText.data, text);

    // 2 KiB incompressible binary across multiple frames + RGB->luma conversion
    const bin = makeBinaryPayload(2048, 0x1234abcd);
    const encBin = encodeOpticalPayload(bin, { compress: "auto" });
    assert.ok(encBin.totalFrames >= 10, `expected >= 10 frames for 2 KiB binary, got ${encBin.totalFrames}`);
    const reasmBin = new OpticalReassembler();

    for (let i = 0; i < encBin.frames.length; i++) {
      const rendered = renderOpticalGridToLuma(encBin.frames[i], encBin.cols, encBin.rows, { cellPx: 6 });
      // Convert grayscale luma to RGBA and back via rgbToLuma
      const rgba = new Uint8Array(rendered.width * rendered.height * 4);
      for (let p = 0; p < rendered.luma.length; p++) {
        const y = rendered.luma[p];
        rgba[p * 4] = y;
        rgba[p * 4 + 1] = y;
        rgba[p * 4 + 2] = y;
        rgba[p * 4 + 3] = 255;
      }
      const roundTrippedLuma = rgbToLuma(rgba, rendered.width, rendered.height, 4);
      const decoded = decodeOpticalFromLuma(roundTrippedLuma, rendered.width, rendered.height);
      assert.ok(decoded !== null, `expected binary frame ${i} to decode`);
      assert.equal(decoded.frameIndex, i);
      assert.equal(decoded.totalFrames, encBin.totalFrames);
      assert.equal(decoded.transferId, encBin.transferId);
      reasmBin.addFrame(decoded);
    }
    const outBin = reasmBin.assemble();
    assert.equal(outBin.sha256, encBin.sha256);
    assert.deepEqual(outBin.data, bin);

    // Empty payload edge case on minimum 24x16 grid
    const empty = Buffer.alloc(0);
    const encEmpty = encodeOpticalPayload(empty, { cols: 24, rows: 16, compress: "none" });
    assert.equal(encEmpty.totalFrames, 1);
    const renEmpty = renderOpticalGridToLuma(encEmpty.frames[0], 24, 16, { cellPx: 8 });
    const decEmpty = decodeOpticalFromLuma(renEmpty.luma, renEmpty.width, renEmpty.height, {
      cols: 24,
      rows: 16,
    });
    assert.ok(decEmpty !== null);
    assert.equal(decEmpty.payload.length, 0);
    const reasmEmpty = new OpticalReassembler();
    reasmEmpty.addFrame(decEmpty);
    assert.deepEqual(reasmEmpty.assemble().data, empty);
  });

  it("survives 1080p off-center canvas, gray bg, header bar, limited range (22..230), 3x3 blur, +-12 noise, and 720p bilinear downscale", () => {
    const payload = makeBinaryPayload(420, 0x99887766);
    const encoded = encodeOpticalPayload(payload, { compress: "none" });
    assert.ok(encoded.totalFrames >= 3);

    const reassembler = new OpticalReassembler();
    for (let i = 0; i < encoded.frames.length; i++) {
      const rendered = renderOpticalGridToLuma(encoded.frames[i], encoded.cols, encoded.rows, {
        cellPx: 10,
        quietCells: 2,
        canvasWidth: 1920,
        canvasHeight: 1080,
        offsetX: 213,
        offsetY: 147,
        bgLuma: 90,
        blackLuma: 22,
        whiteLuma: 230,
      });
      drawHeaderBar(rendered.luma, rendered.width, 48);

      const blurred = boxBlur3x3(rendered.luma, rendered.width, rendered.height);
      const noisy = addUniformNoise(blurred, 12, 1000 + i);
      const scaled720p = bilinearResize(noisy, 1920, 1080, 1280, 720);

      const decoded = decodeOpticalFromLuma(scaled720p, 1280, 720, {
        cols: encoded.cols,
        rows: encoded.rows,
      });
      assert.ok(decoded !== null, `degraded 720p frame ${i} failed to decode`);
      assert.equal(decoded.frameIndex, i);
      assert.equal(decoded.transferId, encoded.transferId);
      const addRes = reassembler.addFrame(decoded);
      assert.equal(addRes.accepted, true);
    }

    const assembled = reassembler.assemble();
    assert.equal(assembled.sha256, encoded.sha256);
    assert.deepEqual(assembled.data, payload);
  });

  it("rejects 1-bit corruption via CRC32 and rejects mixed transferIds in OpticalReassembler", () => {
    const payload = Buffer.from("CRC32 integrity check payload for JetKVM optical channel", "utf8");
    const encoded = encodeOpticalPayload(payload, { compress: "none" });
    const corrupted = new Uint8Array(encoded.frames[0]);

    // Flip 1 bit in the first data cell (inside header)
    const dataCell = firstDataCellIndex(encoded.cols, encoded.rows);
    corrupted[dataCell] ^= 1;

    const renCorrupt = renderOpticalGridToLuma(corrupted, encoded.cols, encoded.rows, { cellPx: 8 });
    assert.equal(decodeOpticalFromLuma(renCorrupt.luma, renCorrupt.width, renCorrupt.height), null);

    // Flip 1 bit inside payload body (byte index 13 = bit 104)
    const layoutCols = encoded.cols;
    const layoutRows = encoded.rows;
    const calStart = Math.floor((layoutCols - 8) / 2);
    const dataIndices: number[] = [];
    for (let r = 0; r < layoutRows; r++) {
      for (let c = 0; c < layoutCols; c++) {
        const inCorner =
          (r < 6 && c < 6) ||
          (r < 6 && c >= layoutCols - 6) ||
          (r >= layoutRows - 6 && c < 6) ||
          (r >= layoutRows - 6 && c >= layoutCols - 6);
        if (inCorner) continue;
        if (r === 0 && c >= calStart && c < calStart + 8) continue;
        dataIndices.push(r * layoutCols + c);
      }
    }
    const bodyCorrupted = new Uint8Array(encoded.frames[0]);
    bodyCorrupted[dataIndices[13 * 8 + 3]] ^= 1;
    const renBodyCorrupt = renderOpticalGridToLuma(bodyCorrupted, layoutCols, layoutRows, { cellPx: 8 });
    assert.equal(decodeOpticalFromLuma(renBodyCorrupt.luma, renBodyCorrupt.width, renBodyCorrupt.height), null);

    // Mix two different transferIds
    const otherPayload = Buffer.from("Completely different payload with different transferId!", "utf8");
    const otherEncoded = encodeOpticalPayload(otherPayload, { compress: "none" });
    assert.notEqual(otherEncoded.transferId, encoded.transferId);

    const renA = renderOpticalGridToLuma(encoded.frames[0], encoded.cols, encoded.rows, { cellPx: 8 });
    const renB = renderOpticalGridToLuma(otherEncoded.frames[0], otherEncoded.cols, otherEncoded.rows, { cellPx: 8 });
    const decA = decodeOpticalFromLuma(renA.luma, renA.width, renA.height);
    const decB = decodeOpticalFromLuma(renB.luma, renB.width, renB.height);
    assert.ok(decA !== null && decB !== null);

    const reassembler = new OpticalReassembler();
    assert.equal(reassembler.addFrame(decA).accepted, true);
    const reject = reassembler.addFrame(decB);
    assert.equal(reject.accepted, false);
    assert.equal(reject.duplicate, false);
    assert.equal(reject.transferId, decA.transferId);
    assert.equal(reject.receivedCount, 1);
  });

  it("tracks missing frames for ARQ retransmission and assembles once filled", () => {
    const sample = encodeOpticalPayload(Buffer.from("x"), { compress: "none" });
    const payload = makeBinaryPayload(sample.bytesPerFrame * 4 + 25, 0x55aa33cc);
    const encoded = encodeOpticalPayload(payload, { compress: "none" });
    assert.equal(encoded.totalFrames, 5);

    const decodedFrames = encoded.frames.map((grid) => {
      const ren = renderOpticalGridToLuma(grid, encoded.cols, encoded.rows, { cellPx: 8 });
      const dec = decodeOpticalFromLuma(ren.luma, ren.width, ren.height);
      assert.ok(dec !== null);
      return dec;
    });

    const reassembler = new OpticalReassembler();
    reassembler.addFrame(decodedFrames[0]);
    reassembler.addFrame(decodedFrames[2]);
    reassembler.addFrame(decodedFrames[4]);

    // Duplicate delivery is flagged safely
    const dup = reassembler.addFrame(decodedFrames[2]);
    assert.equal(dup.accepted, true);
    assert.equal(dup.duplicate, true);
    assert.equal(dup.receivedCount, 3);

    assert.deepEqual(reassembler.getMissingFrames(), [1, 3]);
    assert.equal(reassembler.isComplete(), false);
    assert.throws(() => reassembler.assemble(), /missing frames: \[1, 3\]/);

    // Retransmit missing frames
    reassembler.addFrame(decodedFrames[1]);
    assert.deepEqual(reassembler.getMissingFrames(), [3]);
    reassembler.addFrame(decodedFrames[3]);
    assert.deepEqual(reassembler.getMissingFrames(), []);
    assert.equal(reassembler.isComplete(), true);

    const result = reassembler.assemble();
    assert.equal(result.totalFrames, 5);
    assert.equal(result.sha256, encoded.sha256);
    assert.deepEqual(result.data, payload);
  });

  it("matches HTML JS encoder grids via node:vm and passes Python/PowerShell generator checks", () => {
    const html = generateOpticalHtmlEncoder({ cols: DEFAULT_OPTICAL_GRID.cols, rows: DEFAULT_OPTICAL_GRID.rows });
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match !== null, "expected inline <script> in generated HTML encoder");

    const sandbox: Record<string, unknown> = {
      Uint8Array,
      Uint32Array,
      DataView,
      Math,
      Number,
      String,
      Array,
    };
    vm.createContext(sandbox);
    vm.runInContext(match[1], sandbox);

    const jsEncode = sandbox.encodeOpticalFrames as (
      origData: Uint8Array,
      payloadBytes: Uint8Array,
      compressed: boolean,
      cols: number,
      rows: number,
    ) => {
      transferId: string;
      sha256: string;
      compressed: boolean;
      cols: number;
      rows: number;
      totalFrames: number;
      bytesPerFrame: number;
      frames: Uint8Array[];
    };

    const payload = makeBinaryPayload(350, 0xabcdef01);
    const tsEncoded = encodeOpticalPayload(payload, { compress: "none" });
    const jsInput = new Uint8Array(payload);
    const jsEncoded = jsEncode(jsInput, jsInput, false, tsEncoded.cols, tsEncoded.rows);

    assert.equal(jsEncoded.sha256, tsEncoded.sha256);
    assert.equal(jsEncoded.transferId, tsEncoded.transferId);
    assert.equal(jsEncoded.totalFrames, tsEncoded.totalFrames);
    assert.equal(jsEncoded.bytesPerFrame, tsEncoded.bytesPerFrame);
    for (let i = 0; i < tsEncoded.frames.length; i++) {
      assert.deepEqual(Buffer.from(jsEncoded.frames[i]), Buffer.from(tsEncoded.frames[i]));
    }

    // Verify Python ANSI encoder syntax with py_compile and cross-check its encoded grids
    const pyScript = generateOpticalAnsiEncoder("linux");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jetkvm-optical-"));
    try {
      const pyPath = path.join(tmpDir, "sender.py");
      fs.writeFileSync(pyPath, pyScript, "utf8");
      const compileRes = spawnSync("python3", ["-m", "py_compile", pyPath], { encoding: "utf8" });
      assert.equal(compileRes.status, 0, `py_compile failed: ${compileRes.stderr}`);

      const checkRes = spawnSync(
        "python3",
        [
          "-c",
          `import importlib.util, json, base64
spec = importlib.util.spec_from_file_location("sender", ${JSON.stringify(pyPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
data = base64.b64decode(${JSON.stringify(payload.toString("base64"))})
tid, sha, comp, frames = mod.encode_payload(data, ${tsEncoded.cols}, ${tsEncoded.rows}, "none")
print(json.dumps({"transferId": tid, "sha256": sha, "compressed": comp, "frames": [list(f) for f in frames]}))`,
        ],
        { encoding: "utf8" },
      );
      assert.equal(checkRes.status, 0, `python cross-check failed: ${checkRes.stderr}`);
      const pyOut = JSON.parse(checkRes.stdout) as {
        transferId: string;
        sha256: string;
        compressed: boolean;
        frames: number[][];
      };
      assert.equal(pyOut.sha256, tsEncoded.sha256);
      assert.equal(pyOut.transferId, tsEncoded.transferId);
      assert.equal(pyOut.compressed, false);
      assert.equal(pyOut.frames.length, tsEncoded.frames.length);
      for (let i = 0; i < tsEncoded.frames.length; i++) {
        assert.deepEqual(Buffer.from(pyOut.frames[i]), Buffer.from(tsEncoded.frames[i]));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify PowerShell ANSI generator emits expected structure
    const psScript = generateOpticalAnsiEncoder("windows");
    assert.ok(psScript.includes("Get-OpticalCrc32"));
    assert.ok(psScript.includes("0x4A"));
    assert.ok(psScript.includes("0x4B"));
    assert.equal(crypto.createHash("sha256").update(payload).digest("hex"), tsEncoded.sha256);
  });
});
