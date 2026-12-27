import crypto from "node:crypto";
import zlib from "node:zlib";

export interface OpticalGridConfig {
  cols: number;
  rows: number;
}

export const DEFAULT_OPTICAL_GRID: OpticalGridConfig = { cols: 48, rows: 28 };

export const MIN_OPTICAL_COLS = 24;
export const MIN_OPTICAL_ROWS = 16;

const MAGIC_0 = 0x4a; // 'J'
const MAGIC_1 = 0x4b; // 'K'
const FRAME_VERSION = 0x01;
const FLAG_GZIP = 0x01;
const HEADER_BYTES = 12;
const TRAILER_BYTES = 4;
const OVERHEAD_BYTES = HEADER_BYTES + TRAILER_BYTES; // 16 bytes
const FINDER_SIZE = 5;
const FINDER_RESERVE = 6; // 5x5 finder + 1-cell white inner separator
const CAL_PATCH_LEN = 8;
const CAL_PATCH_PATTERN: readonly number[] = [1, 0, 1, 0, 1, 0, 1, 0];

// 5x5 black-white-black bullseye (1 = black, 0 = white)
const FINDER_PATTERN: readonly (readonly number[])[] = [
  [1, 1, 1, 1, 1],
  [1, 0, 0, 0, 1],
  [1, 0, 1, 0, 1],
  [1, 0, 0, 0, 1],
  [1, 1, 1, 1, 1],
];

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export interface EncodedOpticalPayload {
  transferId: string;
  sha256: string;
  compressed: boolean;
  cols: number;
  rows: number;
  totalFrames: number;
  bytesPerFrame: number;
  frames: Uint8Array[];
}

export interface DecodedOpticalFrame {
  transferId: string;
  compressed: boolean;
  frameIndex: number;
  totalFrames: number;
  payload: Buffer;
  cols: number;
  rows: number;
}

interface GridLayout {
  cols: number;
  rows: number;
  calStartCol: number;
  dataIndices: number[];
  bytesPerFrame: number;
}

function resolveGrid(opts?: { cols?: number; rows?: number }): OpticalGridConfig {
  const cols = opts?.cols ?? DEFAULT_OPTICAL_GRID.cols;
  const rows = opts?.rows ?? DEFAULT_OPTICAL_GRID.rows;
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) {
    throw new RangeError(`Grid dimensions must be integers (got ${cols}x${rows})`);
  }
  if (cols < MIN_OPTICAL_COLS || rows < MIN_OPTICAL_ROWS) {
    throw new RangeError(
      `Grid dimensions must be at least ${MIN_OPTICAL_COLS}x${MIN_OPTICAL_ROWS} (got ${cols}x${rows})`,
    );
  }
  return { cols, rows };
}

function buildGridLayout(cols: number, rows: number): GridLayout {
  const calStartCol = Math.floor((cols - CAL_PATCH_LEN) / 2);
  const dataIndices: number[] = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const inTL = r < FINDER_RESERVE && c < FINDER_RESERVE;
      const inTR = r < FINDER_RESERVE && c >= cols - FINDER_RESERVE;
      const inBL = r >= rows - FINDER_RESERVE && c < FINDER_RESERVE;
      const inBR = r >= rows - FINDER_RESERVE && c >= cols - FINDER_RESERVE;
      if (inTL || inTR || inBL || inBR) {
        continue;
      }
      if (r === 0 && c >= calStartCol && c < calStartCol + CAL_PATCH_LEN) {
        continue;
      }
      dataIndices.push(r * cols + c);
    }
  }

  const bytesPerFrame = Math.floor(dataIndices.length / 8) - OVERHEAD_BYTES;
  if (bytesPerFrame <= 0) {
    throw new RangeError(`Grid ${cols}x${rows} does not have enough data capacity`);
  }

  return { cols, rows, calStartCol, dataIndices, bytesPerFrame };
}

function stampFindersAndCalibration(grid: Uint8Array, layout: GridLayout): void {
  const { cols, rows, calStartCol } = layout;
  const origins: [number, number][] = [
    [0, 0],
    [0, cols - FINDER_SIZE],
    [rows - FINDER_SIZE, 0],
    [rows - FINDER_SIZE, cols - FINDER_SIZE],
  ];

  // Ensure 1-cell white inner separators are cleared
  for (let r = 0; r < FINDER_RESERVE; r++) {
    for (let c = 0; c < FINDER_RESERVE; c++) {
      grid[r * cols + c] = 0;
      grid[r * cols + (cols - FINDER_RESERVE + c)] = 0;
      grid[(rows - FINDER_RESERVE + r) * cols + c] = 0;
      grid[(rows - FINDER_RESERVE + r) * cols + (cols - FINDER_RESERVE + c)] = 0;
    }
  }

  for (const [r0, c0] of origins) {
    for (let dr = 0; dr < FINDER_SIZE; dr++) {
      for (let dc = 0; dc < FINDER_SIZE; dc++) {
        grid[(r0 + dr) * cols + (c0 + dc)] = FINDER_PATTERN[dr][dc];
      }
    }
  }

  for (let i = 0; i < CAL_PATCH_LEN; i++) {
    grid[calStartCol + i] = CAL_PATCH_PATTERN[i];
  }
}

/** Standard IEEE 802.3 CRC32 (unsigned 32-bit). */
export function opticalCrc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode arbitrary bytes into one or more 2D monochrome optical barcode grids. */
export function encodeOpticalPayload(
  data: Buffer,
  opts?: { cols?: number; rows?: number; compress?: "auto" | "gzip" | "none" },
): EncodedOpticalPayload {
  const { cols, rows } = resolveGrid(opts);
  const layout = buildGridLayout(cols, rows);
  const compressMode = opts?.compress ?? "auto";

  const sha256Hash = crypto.createHash("sha256").update(data).digest();
  const sha256 = sha256Hash.toString("hex");
  const transferIdBytes = sha256Hash.subarray(0, 2);
  const transferId = transferIdBytes.toString("hex");

  let payloadBytes: Buffer = data;
  let compressed = false;

  if (compressMode === "gzip") {
    payloadBytes = zlib.gzipSync(data, { level: 9 });
    compressed = true;
  } else if (compressMode === "auto") {
    const gz = zlib.gzipSync(data, { level: 9 });
    if (gz.length < data.length) {
      payloadBytes = gz;
      compressed = true;
    }
  }

  const totalFrames = Math.max(1, Math.ceil(payloadBytes.length / layout.bytesPerFrame));
  if (totalFrames > 0xffff) {
    throw new RangeError(`Payload requires ${totalFrames} frames (exceeds uint16 limit 65535)`);
  }

  const frames: Uint8Array[] = [];
  for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
    const start = frameIndex * layout.bytesPerFrame;
    const end = Math.min(payloadBytes.length, start + layout.bytesPerFrame);
    const chunk = payloadBytes.subarray(start, end);
    const frameBuf = Buffer.alloc(HEADER_BYTES + chunk.length + TRAILER_BYTES);

    frameBuf[0] = MAGIC_0;
    frameBuf[1] = MAGIC_1;
    frameBuf[2] = FRAME_VERSION;
    frameBuf[3] = compressed ? FLAG_GZIP : 0;
    frameBuf.writeUInt16BE(frameIndex, 4);
    frameBuf.writeUInt16BE(totalFrames, 6);
    frameBuf.writeUInt16BE(chunk.length, 8);
    frameBuf[10] = transferIdBytes[0];
    frameBuf[11] = transferIdBytes[1];
    chunk.copy(frameBuf, HEADER_BYTES);

    const crc = opticalCrc32(frameBuf.subarray(0, HEADER_BYTES + chunk.length));
    frameBuf.writeUInt32BE(crc, HEADER_BYTES + chunk.length);

    const grid = new Uint8Array(cols * rows);
    stampFindersAndCalibration(grid, layout);

    let bitPos = 0;
    for (let i = 0; i < frameBuf.length; i++) {
      const b = frameBuf[i];
      for (let shift = 7; shift >= 0; shift--) {
        grid[layout.dataIndices[bitPos++]] = (b >>> shift) & 1;
      }
    }

    frames.push(grid);
  }

  return {
    transferId,
    sha256,
    compressed,
    cols,
    rows,
    totalFrames,
    bytesPerFrame: layout.bytesPerFrame,
    frames,
  };
}

/** Render a 2D cell grid (1 = black, 0 = white) into an 8-bit grayscale luma buffer. */
export function renderOpticalGridToLuma(
  grid: Uint8Array,
  cols: number,
  rows: number,
  opts?: {
    cellPx?: number;
    quietCells?: number;
    canvasWidth?: number;
    canvasHeight?: number;
    offsetX?: number;
    offsetY?: number;
    bgLuma?: number;
    blackLuma?: number;
    whiteLuma?: number;
  },
): { width: number; height: number; luma: Uint8Array } {
  if (grid.length < cols * rows) {
    throw new RangeError(`Grid buffer length ${grid.length} is smaller than ${cols * rows}`);
  }
  const cellPx = Math.max(1, Math.round(opts?.cellPx ?? 8));
  const quietCells = Math.max(0, Math.round(opts?.quietCells ?? 2));
  const blackLuma = Math.max(0, Math.min(255, Math.round(opts?.blackLuma ?? 16)));
  const whiteLuma = Math.max(0, Math.min(255, Math.round(opts?.whiteLuma ?? 235)));
  const bgLuma = Math.max(0, Math.min(255, Math.round(opts?.bgLuma ?? whiteLuma)));

  const boxW = (cols + 2 * quietCells) * cellPx;
  const boxH = (rows + 2 * quietCells) * cellPx;
  const width = Math.max(1, Math.round(opts?.canvasWidth ?? boxW));
  const height = Math.max(1, Math.round(opts?.canvasHeight ?? boxH));
  const offsetX = Math.round(opts?.offsetX ?? Math.floor((width - boxW) / 2));
  const offsetY = Math.round(opts?.offsetY ?? Math.floor((height - boxH) / 2));

  const luma = new Uint8Array(width * height);
  luma.fill(bgLuma);

  // Fill white quiet-zone box
  const bx0 = Math.max(0, offsetX);
  const by0 = Math.max(0, offsetY);
  const bx1 = Math.min(width, offsetX + boxW);
  const by1 = Math.min(height, offsetY + boxH);
  for (let y = by0; y < by1; y++) {
    luma.fill(whiteLuma, y * width + bx0, y * width + bx1);
  }

  // Paint black cells
  const gx0 = offsetX + quietCells * cellPx;
  const gy0 = offsetY + quietCells * cellPx;
  for (let r = 0; r < rows; r++) {
    const py0 = Math.max(0, gy0 + r * cellPx);
    const py1 = Math.min(height, gy0 + (r + 1) * cellPx);
    if (py0 >= py1) continue;
    for (let c = 0; c < cols; c++) {
      if (grid[r * cols + c] === 0) continue;
      const px0 = Math.max(0, gx0 + c * cellPx);
      const px1 = Math.min(width, gx0 + (c + 1) * cellPx);
      if (px0 >= px1) continue;
      for (let y = py0; y < py1; y++) {
        luma.fill(blackLuma, y * width + px0, y * width + px1);
      }
    }
  }

  return { width, height, luma };
}

/** Convert packed 1/3/4 bytes-per-pixel grayscale/RGB/RGBA pixels into BT.709 luma. */
export function rgbToLuma(
  pixels: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  if (bpp !== 1 && bpp !== 3 && bpp !== 4) {
    throw new RangeError(`Unsupported bpp: ${bpp} (expected 1, 3, or 4)`);
  }
  const count = width * height;
  if (pixels.length < count * bpp) {
    throw new RangeError(`Pixel buffer too short: got ${pixels.length}, expected at least ${count * bpp}`);
  }
  const out = new Uint8Array(count);
  if (bpp === 1) {
    out.set(pixels.subarray(0, count));
    return out;
  }
  for (let i = 0, p = 0; i < count; i++, p += bpp) {
    const r = pixels[p];
    const g = pixels[p + 1];
    const b = pixels[p + 2];
    const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    out[i] = y < 0 ? 0 : y > 255 ? 255 : y;
  }
  return out;
}

interface FinderCandidate {
  cx: number;
  cy: number;
  cellW: number;
  cellH: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  contrast: number;
  score: number;
}

function sampleRegionMean(
  luma: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const ix0 = Math.max(0, Math.min(width - 1, Math.round(x0)));
  const ix1 = Math.max(ix0, Math.min(width - 1, Math.round(x1)));
  const iy0 = Math.max(0, Math.min(height - 1, Math.round(y0)));
  const iy1 = Math.max(iy0, Math.min(height - 1, Math.round(y1)));
  let sum = 0;
  let count = 0;
  for (let y = iy0; y <= iy1; y++) {
    const rowOff = y * width;
    for (let x = ix0; x <= ix1; x++) {
      sum += luma[rowOff + x];
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

function sampleCellCenter(
  luma: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  cellW: number,
  cellH: number,
): number {
  // Central 50% box => +/- 25% of cell size
  const hw = cellW * 0.25;
  const hh = cellH * 0.25;
  const ix0 = Math.max(0, Math.min(width - 1, Math.ceil(cx - hw)));
  const ix1 = Math.max(0, Math.min(width - 1, Math.floor(cx + hw)));
  const iy0 = Math.max(0, Math.min(height - 1, Math.ceil(cy - hh)));
  const iy1 = Math.max(0, Math.min(height - 1, Math.floor(cy + hh)));

  if (ix0 <= ix1 && iy0 <= iy1) {
    let sum = 0;
    let count = 0;
    for (let y = iy0; y <= iy1; y++) {
      const rowOff = y * width;
      for (let x = ix0; x <= ix1; x++) {
        sum += luma[rowOff + x];
        count++;
      }
    }
    if (count > 0) return sum / count;
  }

  const rx = Math.max(0, Math.min(width - 1, Math.round(cx)));
  const ry = Math.max(0, Math.min(height - 1, Math.round(cy)));
  return luma[ry * width + rx];
}

function checkRatio11111(runs: readonly number[]): boolean {
  let total = 0;
  for (let i = 0; i < 5; i++) {
    if (runs[i] <= 0) return false;
    total += runs[i];
  }
  if (total < 7) return false;
  const unit = total / 5;
  const tol = Math.max(1.6, unit * 0.52);
  for (let i = 0; i < 5; i++) {
    if (Math.abs(runs[i] - unit) > tol) return false;
  }
  return true;
}

function findVerticalSpan(
  luma: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  threshold: number,
  maxRun: number,
): { top: number; bottom: number; runs: number[] } | null {
  const ix = Math.max(0, Math.min(width - 1, Math.round(cx)));
  const iy = Math.max(0, Math.min(height - 1, Math.round(cy)));
  if (luma[iy * width + ix] >= threshold) return null;

  const limit = Math.max(12, Math.ceil(maxRun));

  // Center black run (state 2)
  let up = iy;
  while (up > 0 && iy - up < limit && luma[(up - 1) * width + ix] < threshold) up--;
  let dn = iy;
  while (dn < height - 1 && dn - iy < limit && luma[(dn + 1) * width + ix] < threshold) dn++;
  const r2 = dn - up + 1;

  // Inner white runs (1 above, 3 below)
  let p = up - 1;
  let r1 = 0;
  while (p >= 0 && r1 < limit && luma[p * width + ix] >= threshold) {
    r1++;
    p--;
  }
  let r0 = 0;
  while (p >= 0 && r0 < limit && luma[p * width + ix] < threshold) {
    r0++;
    p--;
  }
  const top = p + 1;

  let q = dn + 1;
  let r3 = 0;
  while (q < height && r3 < limit && luma[q * width + ix] >= threshold) {
    r3++;
    q++;
  }
  let r4 = 0;
  while (q < height && r4 < limit && luma[q * width + ix] < threshold) {
    r4++;
    q++;
  }
  const bottom = q;

  const runs = [r0, r1, r2, r3, r4];
  if (!checkRatio11111(runs)) return null;
  return { top, bottom, runs };
}

function refineOuterCrossing(
  luma: Uint8Array,
  width: number,
  height: number,
  startX: number,
  startY: number,
  dx: number,
  dy: number,
  localMid: number,
  maxSteps: number,
): number {
  let prevVal = sampleRegionMean(luma, width, height, startX, startY, startX, startY);
  let prevCoord = dx !== 0 ? startX : startY;
  for (let step = 1; step <= maxSteps; step++) {
    const x = Math.round(startX + dx * step);
    const y = Math.round(startY + dy * step);
    if (x < 0 || x >= width || y < 0 || y >= height) {
      return prevCoord + (dx !== 0 ? dx : dy) * 0.5;
    }
    const val = luma[y * width + x];
    if (val >= localMid) {
      const denom = val - prevVal;
      const frac = Math.abs(denom) > 1e-6 ? Math.max(0, Math.min(1, (localMid - prevVal) / denom)) : 0.5;
      const coord = dx !== 0 ? x : y;
      return prevCoord + (coord - prevCoord) * frac;
    }
    prevVal = val;
    prevCoord = dx !== 0 ? x : y;
  }
  return prevCoord;
}

function verifyAndRefineFinder(
  luma: Uint8Array,
  width: number,
  height: number,
  left0: number,
  right0: number,
  top0: number,
  bottom0: number,
): FinderCandidate | null {
  const cellW0 = (right0 - left0) / FINDER_SIZE;
  const cellH0 = (bottom0 - top0) / FINDER_SIZE;
  if (cellW0 < 1.4 || cellH0 < 1.4) return null;
  const ratio = cellW0 / cellH0;
  if (ratio < 0.65 || ratio > 1.55) return null;

  let blackSum = 0;
  let blackCnt = 0;
  let whiteSum = 0;
  let whiteCnt = 0;
  const samples = new Float64Array(FINDER_SIZE * FINDER_SIZE);

  for (let fr = 0; fr < FINDER_SIZE; fr++) {
    const cy = top0 + (fr + 0.5) * cellH0;
    for (let fc = 0; fc < FINDER_SIZE; fc++) {
      const cx = left0 + (fc + 0.5) * cellW0;
      const val = sampleCellCenter(luma, width, height, cx, cy, cellW0, cellH0);
      samples[fr * FINDER_SIZE + fc] = val;
      if (FINDER_PATTERN[fr][fc] === 1) {
        blackSum += val;
        blackCnt++;
      } else {
        whiteSum += val;
        whiteCnt++;
      }
    }
  }

  const blackMean = blackSum / blackCnt;
  const whiteMean = whiteSum / whiteCnt;
  const contrast = whiteMean - blackMean;
  if (contrast < 20) return null;

  const localMid = (blackMean + whiteMean) / 2;
  let errorSum = 0;
  for (let fr = 0; fr < FINDER_SIZE; fr++) {
    for (let fc = 0; fc < FINDER_SIZE; fc++) {
      const val = samples[fr * FINDER_SIZE + fc];
      const expected = FINDER_PATTERN[fr][fc];
      const actual = val < localMid ? 1 : 0;
      if (actual !== expected) return null;
      errorSum += Math.abs(val - (expected === 1 ? blackMean : whiteMean));
    }
  }

  // Sub-pixel refine outer black boundary using the local 50% crossing point
  const midX = (left0 + right0) / 2;
  const midY = (top0 + bottom0) / 2;
  const maxStepX = Math.ceil(cellW0 * 1.2);
  const maxStepY = Math.ceil(cellH0 * 1.2);

  // Start slightly inside the outer black ring (0.5 cells inward from outer edge)
  const left = refineOuterCrossing(luma, width, height, left0 + cellW0 * 0.5, midY, -1, 0, localMid, maxStepX);
  const right = refineOuterCrossing(luma, width, height, right0 - cellW0 * 0.5, midY, 1, 0, localMid, maxStepX);
  const top = refineOuterCrossing(luma, width, height, midX, top0 + cellH0 * 0.5, 0, -1, localMid, maxStepY);
  const bottom = refineOuterCrossing(luma, width, height, midX, bottom0 - cellH0 * 0.5, 0, 1, localMid, maxStepY);

  const cellW = (right - left) / FINDER_SIZE;
  const cellH = (bottom - top) / FINDER_SIZE;
  if (cellW < 1.4 || cellH < 1.4) return null;

  // Also verify quiet halo just outside the 5x5 finder (at least 3 of 4 outer sides are mostly white)
  let whiteSides = 0;
  if (left - cellW * 0.5 >= 0 && sampleCellCenter(luma, width, height, left - cellW * 0.5, midY, cellW, cellH) >= localMid) whiteSides++;
  if (right + cellW * 0.5 < width && sampleCellCenter(luma, width, height, right + cellW * 0.5, midY, cellW, cellH) >= localMid) whiteSides++;
  if (top - cellH * 0.5 >= 0 && sampleCellCenter(luma, width, height, midX, top - cellH * 0.5, cellW, cellH) >= localMid) whiteSides++;
  if (bottom + cellH * 0.5 < height && sampleCellCenter(luma, width, height, midX, bottom + cellH * 0.5, cellW, cellH) >= localMid) whiteSides++;
  if (whiteSides < 3) return null;

  // Normalized quality score: higher contrast & lower residual error = better
  const score = contrast - errorSum / 25;

  return {
    cx: (left + right) / 2,
    cy: (top + bottom) / 2,
    cellW,
    cellH,
    left,
    right,
    top,
    bottom,
    contrast,
    score,
  };
}

function clusterCandidates(raw: FinderCandidate[]): FinderCandidate[] {
  const sorted = [...raw].sort((a, b) => b.score - a.score);
  const clusters: { best: FinderCandidate; sumCx: number; sumCy: number; sumW: number; sumH: number; count: number }[] = [];

  for (const cand of sorted) {
    const mergeRadius = Math.max(cand.cellW, cand.cellH) * 2.5;
    let matched = false;
    for (const cl of clusters) {
      const avgCx = cl.sumCx / cl.count;
      const avgCy = cl.sumCy / cl.count;
      if (Math.hypot(cand.cx - avgCx, cand.cy - avgCy) <= mergeRadius) {
        cl.sumCx += cand.cx;
        cl.sumCy += cand.cy;
        cl.sumW += cand.cellW;
        cl.sumH += cand.cellH;
        cl.count++;
        matched = true;
        break;
      }
    }
    if (!matched) {
      clusters.push({
        best: cand,
        sumCx: cand.cx,
        sumCy: cand.cy,
        sumW: cand.cellW,
        sumH: cand.cellH,
        count: 1,
      });
    }
  }

  return clusters.map((cl) => ({
    ...cl.best,
    cx: cl.sumCx / cl.count,
    cy: cl.sumCy / cl.count,
    cellW: cl.sumW / cl.count,
    cellH: cl.sumH / cl.count,
  }));
}

function scanFinderCandidates(
  luma: Uint8Array,
  width: number,
  height: number,
  threshold: number,
  rowStep: number,
): FinderCandidate[] {
  const raw: FinderCandidate[] = [];

  for (let y = 0; y < height; y += rowStep) {
    const rowOff = y * width;
    let state = 0; // 0=seeking black, 1=b0, 2=w1, 3=b2, 4=w3, 5=b4
    const counts = [0, 0, 0, 0, 0];
    let x = 0;

    while (x < width) {
      const isBlack = luma[rowOff + x] < threshold;
      if (state === 0) {
        if (isBlack) {
          state = 1;
          counts[0] = 1;
          counts[1] = counts[2] = counts[3] = counts[4] = 0;
        }
      } else if (state === 1) {
        if (isBlack) {
          counts[0]++;
        } else {
          state = 2;
          counts[1] = 1;
        }
      } else if (state === 2) {
        if (!isBlack) {
          counts[1]++;
        } else {
          state = 3;
          counts[2] = 1;
        }
      } else if (state === 3) {
        if (isBlack) {
          counts[2]++;
        } else {
          state = 4;
          counts[3] = 1;
        }
      } else if (state === 4) {
        if (!isBlack) {
          counts[3]++;
        } else {
          state = 5;
          counts[4] = 1;
        }
      } else if (state === 5) {
        if (isBlack) {
          counts[4]++;
        } else {
          // End of B-W-B-W-B sequence
          if (checkRatio11111(counts)) {
            const totalW = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
            const hUnit = totalW / 5;
            const left0 = x - totalW;
            const right0 = x;
            const cx = left0 + counts[0] + counts[1] + counts[2] * 0.5;
            const vSpan = findVerticalSpan(luma, width, height, cx, y, threshold, hUnit * 2.2);
            if (vSpan !== null) {
              const totalH = vSpan.bottom - vSpan.top;
              const vUnit = totalH / 5;
              if (Math.abs(vUnit - hUnit) <= Math.max(1.8, 0.45 * Math.max(vUnit, hUnit))) {
                const verified = verifyAndRefineFinder(
                  luma,
                  width,
                  height,
                  left0,
                  right0,
                  vSpan.top,
                  vSpan.bottom,
                );
                if (verified !== null) {
                  raw.push(verified);
                }
              }
            }
          }
          // Shift window by 2 runs: (b2, w3, b4) becomes (b0, w1, b2)
          counts[0] = counts[2];
          counts[1] = counts[3];
          counts[2] = counts[4];
          counts[3] = 1;
          counts[4] = 0;
          state = 4;
        }
      }
      x++;
    }

    // Handle sequence ending at image right border
    if (state === 5 && checkRatio11111(counts)) {
      const totalW = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
      const hUnit = totalW / 5;
      const left0 = width - totalW;
      const right0 = width;
      const cx = left0 + counts[0] + counts[1] + counts[2] * 0.5;
      const vSpan = findVerticalSpan(luma, width, height, cx, y, threshold, hUnit * 2.2);
      if (vSpan !== null) {
        const totalH = vSpan.bottom - vSpan.top;
        const vUnit = totalH / 5;
        if (Math.abs(vUnit - hUnit) <= Math.max(1.8, 0.45 * Math.max(vUnit, hUnit))) {
          const verified = verifyAndRefineFinder(luma, width, height, left0, right0, vSpan.top, vSpan.bottom);
          if (verified !== null) {
            raw.push(verified);
          }
        }
      }
    }
  }

  return clusterCandidates(raw);
}

function computeCandidateThresholds(luma: Uint8Array): number[] {
  const hist = new Uint32Array(256);
  const stride = luma.length > 200_000 ? 4 : 1;
  let total = 0;
  for (let i = 0; i < luma.length; i += stride) {
    hist[luma[i]]++;
    total++;
  }
  if (total === 0) return [128];

  const percentile = (p: number): number => {
    const target = total * p;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };

  let minV = 0;
  while (minV < 255 && hist[minV] === 0) minV++;
  let maxV = 255;
  while (maxV > 0 && hist[maxV] === 0) maxV--;

  // Otsu threshold
  let sumAll = 0;
  for (let v = 0; v < 256; v++) sumAll += v * hist[v];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let otsu = 128;
  for (let v = 0; v < 256; v++) {
    wB += hist[v];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += v * hist[v];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      otsu = v;
    }
  }

  const p1 = percentile(0.01);
  const p99 = percentile(0.99);
  const candidates = [
    Math.round((p1 + p99) / 2),
    Math.round(otsu),
    Math.round((minV + maxV) / 2),
    128,
  ];

  const unique: number[] = [];
  for (const t of candidates) {
    if (!unique.some((u) => Math.abs(u - t) <= 8)) {
      unique.push(t);
    }
  }
  return unique;
}

interface FinderQuad {
  tl: FinderCandidate;
  tr: FinderCandidate;
  bl: FinderCandidate;
  br: FinderCandidate;
  cols: number;
  rows: number;
}

function buildQuads(
  finders: FinderCandidate[],
  expectedCols: number,
  expectedRows: number,
): FinderQuad[] {
  const quads: { quad: FinderQuad; error: number }[] = [];
  const n = finders.length;
  if (n < 4) return [];

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      for (let k = 0; k < n; k++) {
        if (k === i || k === j) continue;
        for (let m = 0; m < n; m++) {
          if (m === i || m === j || m === k) continue;

          const tl = finders[i];
          const tr = finders[j];
          const bl = finders[k];
          const br = finders[m];

          if (tr.cx <= tl.cx || br.cx <= bl.cx) continue;
          if (bl.cy <= tl.cy || br.cy <= tr.cy) continue;

          const avgCellW = (tl.cellW + tr.cellW + bl.cellW + br.cellW) / 4;
          const avgCellH = (tl.cellH + tr.cellH + bl.cellH + br.cellH) / 4;

          // Consistency of finder cell sizes
          const sizesOk = [tl, tr, bl, br].every(
            (f) =>
              Math.abs(f.cellW - avgCellW) <= avgCellW * 0.35 &&
              Math.abs(f.cellH - avgCellH) <= avgCellH * 0.35,
          );
          if (!sizesOk) continue;

          const topDx = tr.cx - tl.cx;
          const botDx = br.cx - bl.cx;
          const leftDy = bl.cy - tl.cy;
          const rightDy = br.cy - tr.cy;
          const spanX = (topDx + botDx) / 2;
          const spanY = (leftDy + rightDy) / 2;

          // Reject heavily skewed non-quads while permitting moderate perspective
          const alignTolX = Math.max(avgCellW * 2.5, spanY * 0.15);
          const alignTolY = Math.max(avgCellH * 2.5, spanX * 0.15);
          if (Math.abs(tr.cy - tl.cy) > alignTolY || Math.abs(br.cy - bl.cy) > alignTolY) continue;
          if (Math.abs(bl.cx - tl.cx) > alignTolX || Math.abs(br.cx - tr.cx) > alignTolX) continue;
          if (Math.abs(topDx - botDx) > spanX * 0.2 || Math.abs(leftDy - rightDy) > spanY * 0.2) continue;

          const estCellW = spanX / (expectedCols - FINDER_SIZE);
          const estCellH = spanY / (expectedRows - FINDER_SIZE);
          const wErr = Math.abs(estCellW - avgCellW) / avgCellW;
          const hErr = Math.abs(estCellH - avgCellH) / avgCellH;
          if (wErr > 0.28 || hErr > 0.28) continue;

          quads.push({
            quad: { tl, tr, bl, br, cols: expectedCols, rows: expectedRows },
            error: wErr + hErr + Math.abs(topDx - botDx) / spanX + Math.abs(leftDy - rightDy) / spanY,
          });
        }
      }
    }
  }

  quads.sort((a, b) => a.error - b.error);
  return quads.map((q) => q.quad);
}

function tryDecodeQuad(
  luma: Uint8Array,
  width: number,
  height: number,
  quad: FinderQuad,
  layout: GridLayout,
): DecodedOpticalFrame | null {
  const { tl, tr, bl, br, cols, rows } = quad;
  const spanCols = cols - FINDER_SIZE;
  const spanRows = rows - FINDER_SIZE;
  const cellW = (tl.cellW + tr.cellW + bl.cellW + br.cellW) / 4;
  const cellH = (tl.cellH + tr.cellH + bl.cellH + br.cellH) / 4;

  const sampleAt = (r: number, c: number): number => {
    const u = (c + 0.5 - FINDER_SIZE / 2) / spanCols;
    const v = (r + 0.5 - FINDER_SIZE / 2) / spanRows;
    const topX = tl.cx + (tr.cx - tl.cx) * u;
    const topY = tl.cy + (tr.cy - tl.cy) * u;
    const botX = bl.cx + (br.cx - bl.cx) * u;
    const botY = bl.cy + (br.cy - bl.cy) * u;
    const px = topX + (botX - topX) * v;
    const py = topY + (botY - topY) * v;
    return sampleCellCenter(luma, width, height, px, py, cellW, cellH);
  };

  // Measure black/white luma from the top calibration patch (1,0,1,0,1,0,1,0)
  let blackSum = 0;
  let blackCnt = 0;
  let whiteSum = 0;
  let whiteCnt = 0;
  for (let i = 0; i < CAL_PATCH_LEN; i++) {
    const val = sampleAt(0, layout.calStartCol + i);
    if (CAL_PATCH_PATTERN[i] === 1) {
      blackSum += val;
      blackCnt++;
    } else {
      whiteSum += val;
      whiteCnt++;
    }
  }
  const blackLuma = blackSum / blackCnt;
  const whiteLuma = whiteSum / whiteCnt;
  if (whiteLuma - blackLuma < 16) return null;
  const threshold = (blackLuma + whiteLuma) / 2;

  // Read data cells MSB-first
  const totalBytes = Math.floor(layout.dataIndices.length / 8);
  const rawBytes = Buffer.alloc(totalBytes);
  for (let byteIdx = 0; byteIdx < totalBytes; byteIdx++) {
    let val = 0;
    for (let bit = 0; bit < 8; bit++) {
      const cellIdx = layout.dataIndices[byteIdx * 8 + bit];
      const r = Math.floor(cellIdx / cols);
      const c = cellIdx % cols;
      const lum = sampleAt(r, c);
      if (lum < threshold) {
        val |= 1 << (7 - bit);
      }
    }
    rawBytes[byteIdx] = val;
  }

  if (rawBytes.length < OVERHEAD_BYTES) return null;
  if (rawBytes[0] !== MAGIC_0 || rawBytes[1] !== MAGIC_1) return null;
  if (rawBytes[2] !== FRAME_VERSION) return null;

  const flags = rawBytes[3];
  const compressed = (flags & FLAG_GZIP) !== 0;
  const frameIndex = rawBytes.readUInt16BE(4);
  const totalFrames = rawBytes.readUInt16BE(6);
  const payloadLen = rawBytes.readUInt16BE(8);
  const transferId = rawBytes.subarray(10, 12).toString("hex");

  if (totalFrames < 1 || frameIndex >= totalFrames) return null;
  if (HEADER_BYTES + payloadLen + TRAILER_BYTES > rawBytes.length) return null;
  if (payloadLen > layout.bytesPerFrame) return null;

  const expectedCrc = rawBytes.readUInt32BE(HEADER_BYTES + payloadLen);
  const actualCrc = opticalCrc32(rawBytes.subarray(0, HEADER_BYTES + payloadLen));
  if (actualCrc !== expectedCrc) return null;

  return {
    transferId,
    compressed,
    frameIndex,
    totalFrames,
    payload: Buffer.from(rawBytes.subarray(HEADER_BYTES, HEADER_BYTES + payloadLen)),
    cols,
    rows,
  };
}

/**
 * Detect 4 corner 5x5 finder markers inside an arbitrary luma frame (e.g. 1080p/720p H.264),
 * sample cell centers using the calibration-patch adaptive threshold, verify header + CRC32,
 * and return the decoded frame (or null on failure).
 */
export function decodeOpticalFromLuma(
  luma: Uint8Array,
  width: number,
  height: number,
  opts?: { cols?: number; rows?: number },
): DecodedOpticalFrame | null {
  if (width < 16 || height < 16 || luma.length < width * height) {
    return null;
  }
  const { cols, rows } = resolveGrid(opts);
  const layout = buildGridLayout(cols, rows);
  const thresholds = computeCandidateThresholds(luma);
  const steps = height > 800 ? [2, 1] : [1];

  for (const rowStep of steps) {
    for (const threshold of thresholds) {
      const finders = scanFinderCandidates(luma, width, height, threshold, rowStep);
      if (finders.length < 4) continue;
      // Keep strongest candidates to keep quad search bounded even on noisy scenes
      const topFinders = finders.length > 16 ? finders.slice(0, 16) : finders;
      const quads = buildQuads(topFinders, cols, rows);
      for (const quad of quads) {
        const decoded = tryDecodeQuad(luma, width, height, quad, layout);
        if (decoded !== null) {
          return decoded;
        }
      }
    }
  }

  return null;
}

/** Reassembles out-of-order decoded optical frames and verifies SHA-256 integrity. */
export class OpticalReassembler {
  private transferId: string | null = null;
  private totalFrames: number | null = null;
  private compressed = false;
  private readonly frames = new Map<number, Buffer>();

  addFrame(frame: DecodedOpticalFrame): {
    accepted: boolean;
    duplicate: boolean;
    receivedCount: number;
    totalFrames: number;
    transferId: string;
  } {
    if (frame.totalFrames < 1 || frame.frameIndex < 0 || frame.frameIndex >= frame.totalFrames) {
      return {
        accepted: false,
        duplicate: false,
        receivedCount: this.frames.size,
        totalFrames: this.totalFrames ?? frame.totalFrames,
        transferId: this.transferId ?? frame.transferId,
      };
    }

    if (this.transferId === null) {
      this.transferId = frame.transferId;
      this.totalFrames = frame.totalFrames;
      this.compressed = frame.compressed;
    } else if (
      frame.transferId !== this.transferId ||
      frame.totalFrames !== this.totalFrames ||
      frame.compressed !== this.compressed
    ) {
      return {
        accepted: false,
        duplicate: false,
        receivedCount: this.frames.size,
        totalFrames: this.totalFrames ?? 0,
        transferId: this.transferId,
      };
    }

    const total = this.totalFrames ?? frame.totalFrames;
    if (this.frames.has(frame.frameIndex)) {
      return {
        accepted: true,
        duplicate: true,
        receivedCount: this.frames.size,
        totalFrames: total,
        transferId: this.transferId,
      };
    }

    this.frames.set(frame.frameIndex, Buffer.from(frame.payload));
    return {
      accepted: true,
      duplicate: false,
      receivedCount: this.frames.size,
      totalFrames: total,
      transferId: this.transferId,
    };
  }

  getMissingFrames(): number[] {
    if (this.totalFrames === null) return [];
    const missing: number[] = [];
    for (let i = 0; i < this.totalFrames; i++) {
      if (!this.frames.has(i)) missing.push(i);
    }
    return missing;
  }

  isComplete(): boolean {
    return this.totalFrames !== null && this.frames.size === this.totalFrames;
  }

  assemble(): { data: Buffer; sha256: string; compressed: boolean; totalFrames: number } {
    if (this.totalFrames === null || this.transferId === null || !this.isComplete()) {
      const missing = this.getMissingFrames();
      throw new Error(`Cannot assemble incomplete transfer (missing frames: [${missing.join(", ")}])`);
    }

    const ordered: Buffer[] = [];
    for (let i = 0; i < this.totalFrames; i++) {
      const chunk = this.frames.get(i);
      if (chunk === undefined) {
        throw new Error(`Missing frame ${i}`);
      }
      ordered.push(chunk);
    }

    const combined = Buffer.concat(ordered);
    const data = this.compressed ? zlib.gunzipSync(combined) : combined;
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    if (!sha256.startsWith(this.transferId)) {
      throw new Error(
        `SHA-256 prefix mismatch: expected transferId ${this.transferId}, got ${sha256.slice(0, 4)}`,
      );
    }

    return {
      data,
      sha256,
      compressed: this.compressed,
      totalFrames: this.totalFrames,
    };
  }
}

/**
 * Generate a self-contained HTML5 Canvas optical barcode sender page that runs offline
 * on a target PC with zero installation or network access.
 */
export function generateOpticalHtmlEncoder(opts?: { cols?: number; rows?: number }): string {
  const { cols, rows } = resolveGrid(opts);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>JetKVM Optical Sender</title>
<style>
  html, body { margin: 0; padding: 12px; background: #222; color: #eee; font-family: monospace; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  input, textarea, button { font-family: monospace; font-size: 13px; }
  textarea { width: 320px; height: 42px; }
  #stage { background: #fff; display: inline-block; padding: 0; line-height: 0; }
  canvas { image-rendering: pixelated; display: block; }
  #status { margin-top: 8px; font-size: 13px; color: #cfc; }
  #help { margin-top: 4px; font-size: 12px; color: #aaa; }
</style>
</head>
<body>
<div class="bar">
  <label>File: <input id="fileInput" type="file"></label>
  <textarea id="b64Input" placeholder="Base64 payload (optional)"></textarea>
  <button id="encodeBtn">Encode Base64</button>
  <label><input id="gzipChk" type="checkbox"> gzip</label>
</div>
<div id="stage"><canvas id="cv"></canvas></div>
<div id="status">Ready. Load a file or paste base64.</div>
<div id="help">Keys: n/Space=next, p=prev, digits+Enter=jump frame, a=autoplay, +/-=FPS</div>
<script>
"use strict";
const DEFAULT_COLS = ${cols};
const DEFAULT_ROWS = ${rows};
const MAGIC_0 = 0x4a;
const MAGIC_1 = 0x4b;
const FRAME_VERSION = 0x01;
const FLAG_GZIP = 0x01;
const HEADER_BYTES = 12;
const TRAILER_BYTES = 4;
const OVERHEAD_BYTES = 16;
const FINDER_SIZE = 5;
const FINDER_RESERVE = 6;
const CAL_PATCH_LEN = 8;
const CAL_PATCH_PATTERN = [1, 0, 1, 0, 1, 0, 1, 0];
const FINDER_PATTERN = [
  [1, 1, 1, 1, 1],
  [1, 0, 0, 0, 1],
  [1, 0, 1, 0, 1],
  [1, 0, 0, 0, 1],
  [1, 1, 1, 1, 1],
];

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC32_TABLE[i] = c >>> 0;
}

function opticalCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Pure-JS SHA-256 (works offline on file:// without WebCrypto secure context)
function sha256Bytes(msg) {
  const K = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  const rrot = (x, n) => (x >>> n) | (x << (32 - n));
  const len = msg.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0=0x6a09e667, h1=0xbb67ae85, h2=0x3c6ef372, h3=0xa54ff53a;
  let h4=0x510e527f, h5=0x9b05688c, h6=0x1f83d9ab, h7=0x5be0cd19;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rrot(w[i - 15], 7) ^ rrot(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rrot(w[i - 2], 17) ^ rrot(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a=h0, b=h1, c=h2, d=h3, e=h4, f=h5, g=h6, h=h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rrot(e, 6) ^ rrot(e, 11) ^ rrot(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rrot(a, 2) ^ rrot(a, 13) ^ rrot(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0=(h0+a)>>>0; h1=(h1+b)>>>0; h2=(h2+c)>>>0; h3=(h3+d)>>>0;
    h4=(h4+e)>>>0; h5=(h5+f)>>>0; h6=(h6+g)>>>0; h7=(h7+h)>>>0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  [h0,h1,h2,h3,h4,h5,h6,h7].forEach((v, i) => odv.setUint32(i * 4, v, false));
  return out;
}

function bytesToHex(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, "0");
  return s;
}

function buildGridLayout(cols, rows) {
  const calStartCol = Math.floor((cols - CAL_PATCH_LEN) / 2);
  const dataIndices = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const inTL = r < FINDER_RESERVE && c < FINDER_RESERVE;
      const inTR = r < FINDER_RESERVE && c >= cols - FINDER_RESERVE;
      const inBL = r >= rows - FINDER_RESERVE && c < FINDER_RESERVE;
      const inBR = r >= rows - FINDER_RESERVE && c >= cols - FINDER_RESERVE;
      if (inTL || inTR || inBL || inBR) continue;
      if (r === 0 && c >= calStartCol && c < calStartCol + CAL_PATCH_LEN) continue;
      dataIndices.push(r * cols + c);
    }
  }
  return { cols, rows, calStartCol, dataIndices, bytesPerFrame: Math.floor(dataIndices.length / 8) - OVERHEAD_BYTES };
}

function stampFindersAndCalibration(grid, layout) {
  const { cols, rows, calStartCol } = layout;
  for (let r = 0; r < FINDER_RESERVE; r++) {
    for (let c = 0; c < FINDER_RESERVE; c++) {
      grid[r * cols + c] = 0;
      grid[r * cols + (cols - FINDER_RESERVE + c)] = 0;
      grid[(rows - FINDER_RESERVE + r) * cols + c] = 0;
      grid[(rows - FINDER_RESERVE + r) * cols + (cols - FINDER_RESERVE + c)] = 0;
    }
  }
  const origins = [
    [0, 0],
    [0, cols - FINDER_SIZE],
    [rows - FINDER_SIZE, 0],
    [rows - FINDER_SIZE, cols - FINDER_SIZE],
  ];
  for (const [r0, c0] of origins) {
    for (let dr = 0; dr < FINDER_SIZE; dr++) {
      for (let dc = 0; dc < FINDER_SIZE; dc++) {
        grid[(r0 + dr) * cols + (c0 + dc)] = FINDER_PATTERN[dr][dc];
      }
    }
  }
  for (let i = 0; i < CAL_PATCH_LEN; i++) grid[calStartCol + i] = CAL_PATCH_PATTERN[i];
}

function encodeOpticalFrames(origData, payloadBytes, compressed, cols, rows) {
  const c = cols || DEFAULT_COLS;
  const r = rows || DEFAULT_ROWS;
  const layout = buildGridLayout(c, r);
  const hash = sha256Bytes(origData);
  const sha256 = bytesToHex(hash);
  const transferId = sha256.slice(0, 4);
  const totalFrames = Math.max(1, Math.ceil(payloadBytes.length / layout.bytesPerFrame));
  const frames = [];

  for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
    const start = frameIndex * layout.bytesPerFrame;
    const end = Math.min(payloadBytes.length, start + layout.bytesPerFrame);
    const chunk = payloadBytes.subarray(start, end);
    const frameBuf = new Uint8Array(HEADER_BYTES + chunk.length + TRAILER_BYTES);
    const dv = new DataView(frameBuf.buffer);
    frameBuf[0] = MAGIC_0;
    frameBuf[1] = MAGIC_1;
    frameBuf[2] = FRAME_VERSION;
    frameBuf[3] = compressed ? FLAG_GZIP : 0;
    dv.setUint16(4, frameIndex, false);
    dv.setUint16(6, totalFrames, false);
    dv.setUint16(8, chunk.length, false);
    frameBuf[10] = hash[0];
    frameBuf[11] = hash[1];
    frameBuf.set(chunk, HEADER_BYTES);
    const crc = opticalCrc32(frameBuf.subarray(0, HEADER_BYTES + chunk.length));
    dv.setUint32(HEADER_BYTES + chunk.length, crc, false);

    const grid = new Uint8Array(c * r);
    stampFindersAndCalibration(grid, layout);
    let bitPos = 0;
    for (let i = 0; i < frameBuf.length; i++) {
      const b = frameBuf[i];
      for (let shift = 7; shift >= 0; shift--) {
        grid[layout.dataIndices[bitPos++]] = (b >>> shift) & 1;
      }
    }
    frames.push(grid);
  }
  return { transferId, sha256, compressed: !!compressed, cols: c, rows: r, totalFrames, bytesPerFrame: layout.bytesPerFrame, frames };
}

if (typeof document !== "undefined") {
  let encoded = null;
  let frameIdx = 0;
  let autoplay = false;
  let fps = 4;
  let timer = null;
  let digitBuf = "";

  const cv = document.getElementById("cv");
  const ctx = cv.getContext("2d");
  const statusEl = document.getElementById("status");
  const quietCells = 2;

  function render() {
    if (!encoded) return;
    const cellPx = Math.max(6, Math.floor(Math.min(1000 / (encoded.cols + quietCells * 2), 680 / (encoded.rows + quietCells * 2))));
    cv.width = (encoded.cols + quietCells * 2) * cellPx;
    cv.height = (encoded.rows + quietCells * 2) * cellPx;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#ebebeb";
    ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = "#101010";
    const grid = encoded.frames[frameIdx];
    for (let r = 0; r < encoded.rows; r++) {
      for (let c = 0; c < encoded.cols; c++) {
        if (grid[r * encoded.cols + c]) {
          ctx.fillRect((c + quietCells) * cellPx, (r + quietCells) * cellPx, cellPx, cellPx);
        }
      }
    }
    statusEl.textContent = "transferId=" + encoded.transferId +
      " frame=" + (frameIdx + 1) + "/" + encoded.totalFrames +
      " (idx=" + frameIdx + ") fps=" + fps +
      " gzip=" + encoded.compressed +
      " sha256=" + encoded.sha256.slice(0, 16) + "...";
  }

  function setTimer() {
    if (timer) { clearInterval(timer); timer = null; }
    if (autoplay && encoded) {
      timer = setInterval(() => { frameIdx = (frameIdx + 1) % encoded.totalFrames; render(); }, Math.max(50, Math.round(1000 / fps)));
    }
  }

  async function loadBytes(origBytes) {
    let payload = origBytes;
    let compressed = false;
    if (document.getElementById("gzipChk").checked && typeof CompressionStream !== "undefined") {
      const cs = new CompressionStream("gzip");
      const w = cs.writable.getWriter();
      w.write(origBytes);
      w.close();
      const resp = new Response(cs.readable);
      const gz = new Uint8Array(await resp.arrayBuffer());
      if (gz.length < origBytes.length) {
        payload = gz;
        compressed = true;
      }
    }
    encoded = encodeOpticalFrames(origBytes, payload, compressed, DEFAULT_COLS, DEFAULT_ROWS);
    frameIdx = 0;
    render();
    setTimer();
  }

  document.getElementById("fileInput").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    await loadBytes(new Uint8Array(await f.arrayBuffer()));
  });

  document.getElementById("encodeBtn").addEventListener("click", async () => {
    const raw = document.getElementById("b64Input").value.trim();
    if (!raw) return;
    const bin = atob(raw.replace(/\\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await loadBytes(bytes);
  });

  window.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT")) return;
    if (!encoded) return;
    if (e.key === "n" || e.key === " " || e.key === "ArrowRight") {
      e.preventDefault();
      frameIdx = (frameIdx + 1) % encoded.totalFrames;
      render();
    } else if (e.key === "p" || e.key === "ArrowLeft") {
      e.preventDefault();
      frameIdx = (frameIdx - 1 + encoded.totalFrames) % encoded.totalFrames;
      render();
    } else if (e.key === "a") {
      autoplay = !autoplay;
      setTimer();
    } else if (e.key === "+" || e.key === "=") {
      fps = Math.min(30, fps + 1);
      setTimer();
      render();
    } else if (e.key === "-" || e.key === "_") {
      fps = Math.max(1, fps - 1);
      setTimer();
      render();
    } else if (/^[0-9]$/.test(e.key)) {
      digitBuf += e.key;
    } else if (e.key === "Enter" && digitBuf.length > 0) {
      const target = parseInt(digitBuf, 10);
      digitBuf = "";
      if (target >= 0 && target < encoded.totalFrames) {
        frameIdx = target;
        render();
      }
    }
  });
}
</script>
</body>
</html>
`;
}

/**
 * Generate a terminal-only optical barcode sender script for Linux/macOS (Python 3)
 * or Windows (PowerShell).
 */
export function generateOpticalAnsiEncoder(
  os: "linux" | "macos" | "windows",
  opts?: { cols?: number; rows?: number },
): string {
  const { cols, rows } = resolveGrid(opts);
  if (os === "windows") {
    return generatePowerShellAnsiEncoder(cols, rows);
  }
  return generatePythonAnsiEncoder(cols, rows);
}

function generatePythonAnsiEncoder(cols: number, rows: number): string {
  return `#!/usr/bin/env python3
"""JetKVM Optical ANSI Frame Sender (stdlib only)."""
import argparse
import base64
import hashlib
import struct
import sys
import zlib

MAGIC = b"JK"
VERSION = 1
FLAG_GZIP = 1
HEADER_BYTES = 12
TRAILER_BYTES = 4
OVERHEAD_BYTES = HEADER_BYTES + TRAILER_BYTES
FINDER_SIZE = 5
FINDER_RESERVE = 6
CAL_PATCH_LEN = 8
CAL_PATCH = [1, 0, 1, 0, 1, 0, 1, 0]
FINDER = [
    [1, 1, 1, 1, 1],
    [1, 0, 0, 0, 1],
    [1, 0, 1, 0, 1],
    [1, 0, 0, 0, 1],
    [1, 1, 1, 1, 1],
]


def build_layout(cols, rows):
    cal_start = (cols - CAL_PATCH_LEN) // 2
    data_indices = []
    for r in range(rows):
        for c in range(cols):
            in_tl = r < FINDER_RESERVE and c < FINDER_RESERVE
            in_tr = r < FINDER_RESERVE and c >= cols - FINDER_RESERVE
            in_bl = r >= rows - FINDER_RESERVE and c < FINDER_RESERVE
            in_br = r >= rows - FINDER_RESERVE and c >= cols - FINDER_RESERVE
            if in_tl or in_tr or in_bl or in_br:
                continue
            if r == 0 and cal_start <= c < cal_start + CAL_PATCH_LEN:
                continue
            data_indices.append(r * cols + c)
    bytes_per_frame = (len(data_indices) // 8) - OVERHEAD_BYTES
    return cal_start, data_indices, bytes_per_frame


def stamp_markers(grid, cols, rows, cal_start):
    for r in range(FINDER_RESERVE):
        for c in range(FINDER_RESERVE):
            grid[r * cols + c] = 0
            grid[r * cols + (cols - FINDER_RESERVE + c)] = 0
            grid[(rows - FINDER_RESERVE + r) * cols + c] = 0
            grid[(rows - FINDER_RESERVE + r) * cols + (cols - FINDER_RESERVE + c)] = 0
    for r0, c0 in [(0, 0), (0, cols - FINDER_SIZE), (rows - FINDER_SIZE, 0), (rows - FINDER_SIZE, cols - FINDER_SIZE)]:
        for dr in range(FINDER_SIZE):
            for dc in range(FINDER_SIZE):
                grid[(r0 + dr) * cols + (c0 + dc)] = FINDER[dr][dc]
    for i in range(CAL_PATCH_LEN):
        grid[cal_start + i] = CAL_PATCH[i]


def encode_payload(data, cols=${cols}, rows=${rows}, compress="auto"):
    cal_start, data_indices, bytes_per_frame = build_layout(cols, rows)
    digest = hashlib.sha256(data).digest()
    sha256_hex = digest.hex()
    transfer_id = sha256_hex[:4]
    payload = data
    compressed = False
    if compress == "gzip":
        co = zlib.compressobj(9, zlib.DEFLATED, 31)
        payload = co.compress(data) + co.flush()
        compressed = True
    elif compress == "auto":
        co = zlib.compressobj(9, zlib.DEFLATED, 31)
        gz = co.compress(data) + co.flush()
        if len(gz) < len(data):
            payload = gz
            compressed = True
    total_frames = max(1, (len(payload) + bytes_per_frame - 1) // bytes_per_frame)
    frames = []
    for idx in range(total_frames):
        chunk = payload[idx * bytes_per_frame : (idx + 1) * bytes_per_frame]
        flags = FLAG_GZIP if compressed else 0
        header = MAGIC + struct.pack(">BBHHH", VERSION, flags, idx, total_frames, len(chunk)) + digest[:2]
        body = header + chunk
        crc = zlib.crc32(body) & 0xFFFFFFFF
        frame_bytes = body + struct.pack(">I", crc)
        grid = bytearray(cols * rows)
        stamp_markers(grid, cols, rows, cal_start)
        bit_pos = 0
        for byte in frame_bytes:
            for shift in range(7, -1, -1):
                grid[data_indices[bit_pos]] = (byte >> shift) & 1
                bit_pos += 1
        frames.append(grid)
    return transfer_id, sha256_hex, compressed, frames


def render_ansi(grid, cols, rows, quiet=2):
    lines = []
    white = "\\x1b[47m  "
    black = "\\x1b[40m  "
    reset = "\\x1b[0m"
    quiet_row = white * (cols + quiet * 2) + reset
    for _ in range(quiet):
        lines.append(quiet_row)
    for r in range(rows):
        row_cells = [white * quiet]
        off = r * cols
        for c in range(cols):
            row_cells.append(black if grid[off + c] else white)
        row_cells.append(white * quiet + reset)
        lines.append("".join(row_cells))
    for _ in range(quiet):
        lines.append(quiet_row)
    return "\\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="JetKVM Optical ANSI Sender")
    parser.add_argument("path", nargs="?", help="Input file path")
    parser.add_argument("--base64", dest="b64", help="Base64 payload")
    parser.add_argument("--cols", type=int, default=${cols})
    parser.add_argument("--rows", type=int, default=${rows})
    parser.add_argument("--compress", choices=["auto", "gzip", "none"], default="auto")
    args = parser.parse_args()

    if args.b64 is not None:
        data = base64.b64decode(args.b64)
    elif args.path:
        with open(args.path, "rb") as f:
            data = f.read()
    else:
        data = sys.stdin.buffer.read()

    transfer_id, sha256_hex, compressed, frames = encode_payload(data, args.cols, args.rows, args.compress)
    idx = 0
    total = len(frames)
    while True:
        sys.stdout.write("\\x1b[2J\\x1b[H")
        sys.stdout.write(render_ansi(frames[idx], args.cols, args.rows))
        sys.stdout.write(
            f"\\n[id={transfer_id} frame={idx}/{total - 1} ({idx + 1}/{total}) gzip={compressed} sha256={sha256_hex[:16]}...] (n/p/<num>/q): "
        )
        sys.stdout.flush()
        line = sys.stdin.readline()
        if not line:
            break
        cmd = line.strip().lower()
        if cmd == "q":
            break
        elif cmd == "p":
            idx = (idx - 1) % total
        elif cmd.isdigit():
            num = int(cmd)
            if 0 <= num < total:
                idx = num
        else:
            idx = (idx + 1) % total


if __name__ == "__main__":
    main()
`;
}

function generatePowerShellAnsiEncoder(cols: number, rows: number): string {
  return `# JetKVM Optical ANSI Frame Sender (Windows PowerShell)
param(
  [string]$Path,
  [string]$Base64,
  [int]$Cols = ${cols},
  [int]$Rows = ${rows},
  [switch]$Gzip
)

$ErrorActionPreference = "Stop"
$ESC = [char]27
$MAGIC0 = 0x4A
$MAGIC1 = 0x4B
$VERSION = 0x01
$FLAG_GZIP = 0x01
$HEADER_BYTES = 12
$TRAILER_BYTES = 4
$OVERHEAD_BYTES = 16
$FINDER_SIZE = 5
$FINDER_RESERVE = 6
$CAL_PATCH_LEN = 8
$CAL_PATCH = @(1,0,1,0,1,0,1,0)
$FINDER = @(
  @(1,1,1,1,1),
  @(1,0,0,0,1),
  @(1,0,1,0,1),
  @(1,0,0,0,1),
  @(1,1,1,1,1)
)

$CrcTable = New-Object uint64[] 256
for ($i = 0; $i -lt 256; $i++) {
  [uint64]$c = $i
  for ($k = 0; $k -lt 8; $k++) {
    if (($c -band 1) -ne 0) { $c = ([uint64]3988292384) -bxor ($c -shr 1) }
    else { $c = $c -shr 1 }
  }
  $CrcTable[$i] = $c
}

function Get-OpticalCrc32([byte[]]$Data) {
  [uint64]$crc = [uint64]4294967295
  for ($i = 0; $i -lt $Data.Length; $i++) {
    $crc = $CrcTable[($crc -bxor $Data[$i]) -band 0xFF] -bxor ($crc -shr 8)
  }
  return [uint32](($crc -bxor [uint64]4294967295) -band [uint64]4294967295)
}

if ($Base64) {
  [byte[]]$origBytes = [Convert]::FromBase64String($Base64)
} elseif ($Path) {
  [byte[]]$origBytes = [IO.File]::ReadAllBytes($Path)
} else {
  throw "Specify -Path or -Base64"
}

$sha = [Security.Cryptography.SHA256]::Create()
$digest = $sha.ComputeHash($origBytes)
$shaHex = ($digest | ForEach-Object { $_.ToString("x2") }) -join ""
$transferId = $shaHex.Substring(0, 4)

[byte[]]$payload = $origBytes
$compressed = $false
if ($Gzip) {
  $ms = New-Object IO.MemoryStream
  $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionLevel]::Optimal)
  $gz.Write($origBytes, 0, $origBytes.Length)
  $gz.Close()
  $payload = $ms.ToArray()
  $compressed = $true
}

$calStart = [int][Math]::Floor(($Cols - $CAL_PATCH_LEN) / 2)
$dataIndices = New-Object Collections.Generic.List[int]
for ($r = 0; $r -lt $Rows; $r++) {
  for ($c = 0; $c -lt $Cols; $c++) {
    $inTL = ($r -lt $FINDER_RESERVE) -and ($c -lt $FINDER_RESERVE)
    $inTR = ($r -lt $FINDER_RESERVE) -and ($c -ge ($Cols - $FINDER_RESERVE))
    $inBL = ($r -ge ($Rows - $FINDER_RESERVE)) -and ($c -lt $FINDER_RESERVE)
    $inBR = ($r -ge ($Rows - $FINDER_RESERVE)) -and ($c -ge ($Cols - $FINDER_RESERVE))
    if ($inTL -or $inTR -or $inBL -or $inBR) { continue }
    if (($r -eq 0) -and ($c -ge $calStart) -and ($c -lt ($calStart + $CAL_PATCH_LEN))) { continue }
    $dataIndices.Add($r * $Cols + $c)
  }
}

$bytesPerFrame = [int][Math]::Floor($dataIndices.Count / 8) - $OVERHEAD_BYTES
$totalFrames = [Math]::Max(1, [int][Math]::Ceiling($payload.Length / $bytesPerFrame))
$frames = @()

for ($fi = 0; $fi -lt $totalFrames; $fi++) {
  $start = $fi * $bytesPerFrame
  $len = [Math]::Min($bytesPerFrame, $payload.Length - $start)
  $frameBuf = New-Object byte[] ($HEADER_BYTES + $len + $TRAILER_BYTES)
  $frameBuf[0] = $MAGIC0
  $frameBuf[1] = $MAGIC1
  $frameBuf[2] = $VERSION
  $frameBuf[3] = if ($compressed) { $FLAG_GZIP } else { 0 }
  $frameBuf[4] = [byte](($fi -shr 8) -band 0xFF)
  $frameBuf[5] = [byte]($fi -band 0xFF)
  $frameBuf[6] = [byte](($totalFrames -shr 8) -band 0xFF)
  $frameBuf[7] = [byte]($totalFrames -band 0xFF)
  $frameBuf[8] = [byte](($len -shr 8) -band 0xFF)
  $frameBuf[9] = [byte]($len -band 0xFF)
  $frameBuf[10] = $digest[0]
  $frameBuf[11] = $digest[1]
  if ($len -gt 0) {
    [Array]::Copy($payload, $start, $frameBuf, $HEADER_BYTES, $len)
  }
  $body = New-Object byte[] ($HEADER_BYTES + $len)
  [Array]::Copy($frameBuf, 0, $body, 0, $body.Length)
  $crc = Get-OpticalCrc32 $body
  $frameBuf[$body.Length] = [byte](($crc -shr 24) -band 0xFF)
  $frameBuf[$body.Length + 1] = [byte](($crc -shr 16) -band 0xFF)
  $frameBuf[$body.Length + 2] = [byte](($crc -shr 8) -band 0xFF)
  $frameBuf[$body.Length + 3] = [byte]($crc -band 0xFF)

  $grid = New-Object byte[] ($Cols * $Rows)
  $origins = @(@(0,0), @(0,($Cols-$FINDER_SIZE)), @(($Rows-$FINDER_SIZE),0), @(($Rows-$FINDER_SIZE),($Cols-$FINDER_SIZE)))
  foreach ($o in $origins) {
    for ($dr = 0; $dr -lt $FINDER_SIZE; $dr++) {
      for ($dc = 0; $dc -lt $FINDER_SIZE; $dc++) {
        $grid[($o[0] + $dr) * $Cols + ($o[1] + $dc)] = [byte]$FINDER[$dr][$dc]
      }
    }
  }
  for ($i = 0; $i -lt $CAL_PATCH_LEN; $i++) {
    $grid[$calStart + $i] = [byte]$CAL_PATCH[$i]
  }
  $bitPos = 0
  for ($i = 0; $i -lt $frameBuf.Length; $i++) {
    $b = $frameBuf[$i]
    for ($shift = 7; $shift -ge 0; $shift--) {
      $grid[$dataIndices[$bitPos]] = [byte](($b -shr $shift) -band 1)
      $bitPos++
    }
  }
  $frames += ,$grid
}

$quiet = 2
$white = "\${ESC}[47m  "
$black = "\${ESC}[40m  "
$reset = "\${ESC}[0m"
$idx = 0

while ($true) {
  Write-Host -NoNewline "\${ESC}[2J\${ESC}[H"
  $qRow = ($white * ($Cols + $quiet * 2)) + $reset
  for ($q = 0; $q -lt $quiet; $q++) { Write-Host $qRow }
  $grid = $frames[$idx]
  for ($r = 0; $r -lt $Rows; $r++) {
    $sb = New-Object Text.StringBuilder
    [void]$sb.Append($white * $quiet)
    for ($c = 0; $c -lt $Cols; $c++) {
      [void]$sb.Append($(if ($grid[$r * $Cols + $c]) { $black } else { $white }))
    }
    [void]$sb.Append($white * $quiet)
    [void]$sb.Append($reset)
    Write-Host $sb.ToString()
  }
  for ($q = 0; $q -lt $quiet; $q++) { Write-Host $qRow }
  $cmd = Read-Host "[id=$transferId frame=$idx/$($totalFrames - 1) ($($idx + 1)/$totalFrames) gzip=$compressed sha256=$($shaHex.Substring(0,16))...] (n/p/<num>/q)"
  $cmd = $cmd.Trim().ToLower()
  if ($cmd -eq "q") { break }
  elseif ($cmd -eq "p") { $idx = ($idx - 1 + $totalFrames) % $totalFrames }
  elseif ($cmd -match "^[0-9]+$") {
    $n = [int]$cmd
    if ($n -ge 0 -and $n -lt $totalFrames) { $idx = $n }
  } else {
    $idx = ($idx + 1) % $totalFrames
  }
}
`;
}
