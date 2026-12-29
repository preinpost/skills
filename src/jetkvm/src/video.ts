import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { H264Decoder } from "h264decoder";
import { rgbToLuma } from "./optical.js";

const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_STAP_A = 24;
const NAL_FU_A = 28;

export interface DecodedFrame {
  width: number;
  height: number;
  codedWidth: number;
  codedHeight: number;
  yuv420: Uint8Array;
}

export interface H264AccessUnit {
  /** Non-SPS/PPS NAL units belonging to this access unit (IDR, P-slice, SEI, etc.). */
  nals: Buffer[];
  sps: Buffer;
  pps: Buffer;
  isKeyframe: boolean;
  /** Annex-B byte stream (prefixed with SPS + PPS when isKeyframe is true). */
  annexB: Buffer;
}

export interface AvccConfig {
  codec: string;
  description: Buffer;
}

/**
 * Build an ISO/IEC 14496-15 AVCDecoderConfigurationRecord (avcC) and WebCodecs codec string
 * from raw H.264 SPS and PPS NAL units (without Annex-B start codes).
 */
export function buildAvcc(sps: Buffer, pps: Buffer): AvccConfig {
  if (sps.length < 4) {
    throw new Error(`Invalid H.264 SPS (length ${sps.length})`);
  }
  const profile = sps[1];
  const compat = sps[2];
  const level = sps[3];
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  const codec = `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;

  const description = Buffer.alloc(11 + sps.length + pps.length);
  let off = 0;
  description[off++] = 1; // configurationVersion
  description[off++] = profile; // AVCProfileIndication
  description[off++] = compat; // profile_compatibility
  description[off++] = level; // AVCLevelIndication
  description[off++] = 0xff; // 6 reserved 1-bits + lengthSizeMinusOne (3 => 4-byte lengths)
  description[off++] = 0xe1; // 3 reserved 1-bits + numOfSequenceParameterSets (1)
  description.writeUInt16BE(sps.length, off);
  off += 2;
  sps.copy(description, off);
  off += sps.length;
  description[off++] = 1; // numOfPictureParameterSets
  description.writeUInt16BE(pps.length, off);
  off += 2;
  pps.copy(description, off);

  return { codec, description };
}

/** Convert raw NAL units (without start codes) into an AVCC 4-byte length-prefixed sample. */
export function nalsToAvccSample(nals: Buffer[]): Buffer {
  let total = 0;
  for (const n of nals) {
    total += 4 + n.length;
  }
  const out = Buffer.allocUnsafe(total);
  let off = 0;
  for (const n of nals) {
    out.writeUInt32BE(n.length, off);
    off += 4;
    n.copy(out, off);
    off += n.length;
  }
  return out;
}

/** Distance from sequence number `b` to `a` in -32768..32767, across the uint16 wraparound. */
export function seqDiff(a: number, b: number): number {
  return ((a - b) << 16) >> 16;
}

export interface ReorderOptions {
  /** How long a packet may wait for the ones missing before it (default 300). */
  reorderWindowMs?: number;
  /**
   * How many packets may wait at once (default 1024). It only bounds memory: a dense keyframe alone is about
   * 376 packets, and a lower limit gives up on gaps that would still close within the reorder window.
   */
  maxReorderPackets?: number;
}

interface PendingPacket {
  payload: Buffer;
  marker: boolean;
  arrivedAt: number;
}

/**
 * Stateful RTP H.264 depacketizer supporting Single NAL (1-23), STAP-A (24), and FU-A (28).
 * Tracks the latest SPS/PPS and emits complete Access Units (both keyframes and delta frames)
 * as well as Annex-B keyframe buffers via pushPacket(). pushRtpPacket() also puts reordered packets in order.
 */
export class H264Depacketizer {
  private sps: Buffer | null = null;
  private pps: Buffer | null = null;
  private fuParts: Buffer[] = [];
  private fuActive = false;
  private currentAuNals: Buffer[] = [];
  private currentAuHasIdr = false;
  private auCorrupt = false;
  private waitForIdr = false;
  private readonly onPacketLoss?: () => void;

  /** The next sequence number to process, or null before the first packet. */
  private expectedSeq: number | null = null;
  /** Packets that arrived ahead of a gap, by sequence number. */
  private readonly pending = new Map<number, PendingPacket>();
  private readonly reorderWindowMs: number;
  private readonly maxReorderPackets: number;

  constructor(onPacketLoss?: () => void, opts: ReorderOptions = {}) {
    this.onPacketLoss = onPacketLoss;
    this.reorderWindowMs = opts.reorderWindowMs ?? 300;
    this.maxReorderPackets = opts.maxReorderPackets ?? 1024;
  }

  /**
   * Push one RTP packet in arrival order. The packet that is due is processed at once, with everything behind
   * it that already arrived; one ahead of a gap is held until the gap closes or counts as lost. One packet can
   * therefore complete several Access Units.
   */
  pushRtpPacket(payload: Buffer, marker: boolean, seqNum: number, nowMs = Date.now()): H264AccessUnit[] {
    this.expectedSeq ??= seqNum;
    // A duplicate, or a packet that arrived after its gap was given up. The loss was already reported.
    if (seqDiff(seqNum, this.expectedSeq) < 0 || this.pending.has(seqNum)) return this.flushExpired(nowMs);

    this.pending.set(seqNum, { payload, marker, arrivedAt: nowMs });
    const out = this.drainInOrder();
    out.push(...this.flushExpired(nowMs));
    return out;
  }

  /**
   * Give up on gaps that stayed open for longer than the reorder window, or that hold back too many packets,
   * and process what is behind them. Call it regularly: on a still screen no further packet may arrive.
   */
  flushExpired(nowMs = Date.now()): H264AccessUnit[] {
    const out: H264AccessUnit[] = [];
    let lost = false;
    while (this.pending.size > 0) {
      let oldest = Infinity;
      let nearest = Infinity;
      for (const [seq, { arrivedAt }] of this.pending) {
        oldest = Math.min(oldest, arrivedAt);
        nearest = Math.min(nearest, seqDiff(seq, this.expectedSeq!));
      }
      if (nowMs - oldest <= this.reorderWindowMs && this.pending.size <= this.maxReorderPackets) break;
      this.expectedSeq = (this.expectedSeq! + nearest) & 0xffff;
      this.dropDamagedUnit();
      lost = true;
      out.push(...this.drainInOrder());
    }
    if (lost) this.onPacketLoss?.();
    return out;
  }

  private drainInOrder(): H264AccessUnit[] {
    const out: H264AccessUnit[] = [];
    for (;;) {
      const packet = this.pending.get(this.expectedSeq!);
      if (!packet) return out;
      this.pending.delete(this.expectedSeq!);
      this.expectedSeq = (this.expectedSeq! + 1) & 0xffff;
      const unit = this.pushPacketUnit(packet.payload, packet.marker);
      if (unit) out.push(unit);
    }
  }

  /** After a loss, drop the current access unit and wait for a clean IDR keyframe. */
  private dropDamagedUnit(): void {
    this.resetFu();
    this.currentAuNals = [];
    this.currentAuHasIdr = false;
    this.auCorrupt = true;
    this.waitForIdr = true;
  }

  /**
   * Push one RTP payload that is known to be in order, and return a complete Access Unit on marker=true once
   * SPS+PPS are known.
   */
  pushPacketUnit(payload: Buffer, marker: boolean): H264AccessUnit | null {
    if (payload.length === 0) return null;

    const header = payload[0];
    const nalType = header & 0x1f;

    if (nalType >= 1 && nalType <= 23) {
      this.resetFu();
      this.pushNal(payload);
    } else if (nalType === NAL_STAP_A) {
      this.resetFu();
      let off = 1;
      while (off + 2 <= payload.length) {
        const size = payload.readUInt16BE(off);
        off += 2;
        if (off + size > payload.length) break;
        this.pushNal(payload.subarray(off, off + size));
        off += size;
      }
    } else if (nalType === NAL_FU_A && payload.length >= 2) {
      const fuHeader = payload[1];
      const start = (fuHeader & 0x80) !== 0;
      const end = (fuHeader & 0x40) !== 0;
      const origType = fuHeader & 0x1f;
      const reconstructedHeader = (header & 0xe0) | origType;

      if (start) {
        this.fuActive = true;
        this.fuParts = [Buffer.from([reconstructedHeader]), payload.subarray(2)];
      } else if (this.fuActive) {
        this.fuParts.push(payload.subarray(2));
      }

      if (end && this.fuActive) {
        const nal = Buffer.concat(this.fuParts);
        this.resetFu();
        this.pushNal(nal);
      }
    }

    if (!marker) return null;

    const corrupt = this.auCorrupt;
    const hasIdr = this.currentAuHasIdr;
    const rawNals = this.currentAuNals;
    this.currentAuNals = [];
    this.currentAuHasIdr = false;
    this.auCorrupt = false;

    if (corrupt) {
      return null;
    }

    if (!this.sps || !this.pps) {
      return null;
    }

    if (this.waitForIdr) {
      if (!hasIdr) {
        return null;
      }
      this.waitForIdr = false;
    }

    const sliceNals: Buffer[] = [];
    for (const n of rawNals) {
      const t = n[0] & 0x1f;
      if (t === NAL_SPS || t === NAL_PPS) continue;
      sliceNals.push(n);
    }
    if (sliceNals.length === 0) {
      return null;
    }

    const out: Buffer[] = hasIdr ? [START_CODE, this.sps, START_CODE, this.pps] : [];
    for (const n of sliceNals) {
      out.push(START_CODE, n);
    }
    return {
      nals: sliceNals,
      sps: this.sps,
      pps: this.pps,
      isKeyframe: hasIdr,
      annexB: Buffer.concat(out),
    };
  }

  /** Push one RTP payload and return a complete Annex-B keyframe buffer (SPS+PPS+IDR) on IDR access units. */
  pushPacket(payload: Buffer, marker: boolean): Buffer | null {
    const au = this.pushPacketUnit(payload, marker);
    return au?.isKeyframe ? au.annexB : null;
  }

  private resetFu(): void {
    this.fuActive = false;
    this.fuParts = [];
  }

  private pushNal(nal: Buffer): void {
    if (nal.length === 0) return;
    const copy = Buffer.from(nal);
    const t = copy[0] & 0x1f;
    if (t === NAL_SPS) {
      this.sps = copy;
    } else if (t === NAL_PPS) {
      this.pps = copy;
    } else if (t === NAL_IDR) {
      this.currentAuHasIdr = true;
    }
    this.currentAuNals.push(copy);
  }
}

/** Split an Annex-B stream into individual NAL units (each retaining its 4-byte start code). */
function splitAnnexBNalus(annexB: Buffer): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 3 < annexB.length; i++) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
      starts.push(i);
      i += 3;
    }
  }
  const nalus: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : annexB.length;
    nalus.push(annexB.subarray(starts[i], end));
  }
  return nalus;
}

/** Decode an Annex-B H.264 keyframe using the bundled TinyH264 WASM decoder (zero external binaries). */
export function decodeAnnexBWasm(annexB: Buffer, displayWidth?: number, displayHeight?: number): DecodedFrame | null {
  const nalus = splitAnnexBNalus(annexB);
  if (nalus.length === 0) return null;

  const decoder = new H264Decoder();
  let gotPic = false;
  for (const nalu of nalus) {
    const ret = decoder.decode(nalu);
    if (ret === H264Decoder.PIC_RDY) {
      gotPic = true;
    }
  }
  if (!gotPic || !decoder.pic || decoder.width <= 0 || decoder.height <= 0) {
    return null;
  }

  const codedWidth = decoder.width;
  const codedHeight = decoder.height;
  // Macroblock-aligned height (e.g. 1088 for 1080p) -> crop to reported display dimensions when valid.
  const width = displayWidth && displayWidth > 0 && displayWidth <= codedWidth ? displayWidth : codedWidth;
  const height = displayHeight && displayHeight > 0 && displayHeight <= codedHeight ? displayHeight : codedHeight;

  return {
    width,
    height,
    codedWidth,
    codedHeight,
    // Copy out of WASM heap so subsequent decodes or GC cannot mutate it.
    yuv420: new Uint8Array(decoder.pic),
  };
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

/** Convert YUV420 planar (BT.709 limited range) to packed RGB24 cropped to display width x height. */
export function yuv420ToRgb(frame: DecodedFrame): Uint8Array {
  const { width, height, codedWidth, codedHeight, yuv420 } = frame;
  const rgb = new Uint8Array(width * height * 3);
  const ySize = codedWidth * codedHeight;
  const uvWidth = codedWidth >> 1;
  const uOffset = ySize;
  const vOffset = ySize + uvWidth * (codedHeight >> 1);

  for (let y = 0; y < height; y++) {
    const yRow = y * codedWidth;
    const uvRow = (y >> 1) * uvWidth;
    let outIdx = y * width * 3;
    for (let x = 0; x < width; x++) {
      const Y = yuv420[yRow + x] - 16;
      const U = yuv420[uOffset + uvRow + (x >> 1)] - 128;
      const V = yuv420[vOffset + uvRow + (x >> 1)] - 128;

      const c = 1.164383 * Y;
      rgb[outIdx++] = clampByte(Math.round(c + 1.792741 * V));
      rgb[outIdx++] = clampByte(Math.round(c - 0.213249 * U - 0.532909 * V));
      rgb[outIdx++] = clampByte(Math.round(c + 2.112402 * U));
    }
  }
  return rgb;
}

// --- Pure-TypeScript PNG encoder/decoder (Node built-in zlib only) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBuf.copy(out, 4);
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

/** Encode packed 8-bit RGB (bpp=3) or RGBA (bpp=4) pixels into a valid PNG buffer using Sub filter. */
export function encodePng(width: number, height: number, pixels: Uint8Array, bpp: 3 | 4 = 3): Buffer {
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    const dstOff = y * (stride + 1);
    raw[dstOff] = 1; // Filter type 1 (Sub): compresses crisp terminal/UI frames very tightly
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? pixels[srcOff + i - bpp] : 0;
      raw[dstOff + 1 + i] = (pixels[srcOff + i] - left) & 0xff;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = bpp === 4 ? 6 : 2; // 6=RGBA, 2=RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface DecodedPng {
  width: number;
  height: number;
  bpp: 3 | 4;
  pixels: Uint8Array;
}

/** Decode an 8-bit non-interlaced RGB or RGBA PNG buffer using Node built-in zlib. */
export function decodePng(buf: Buffer): DecodedPng {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString("ascii");
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;

    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    off = dataEnd + 4;
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`);
  }

  const bpp: 3 | 4 = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  if (inflated.length < height * (stride + 1)) {
    throw new Error("Truncated PNG IDAT stream");
  }

  const pixels = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const rawByte = inflated[srcRow + i];
      const a = i >= bpp ? pixels[dstRow + i - bpp] : 0;
      const b = y > 0 ? pixels[prevRow + i] : 0;
      const c = y > 0 && i >= bpp ? pixels[prevRow + i - bpp] : 0;

      let recon: number;
      if (filter === 0) recon = rawByte;
      else if (filter === 1) recon = (rawByte + a) & 0xff;
      else if (filter === 2) recon = (rawByte + b) & 0xff;
      else if (filter === 3) recon = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (rawByte + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unknown PNG scanline filter ${filter}`);

      pixels[dstRow + i] = recon;
    }
  }

  return { width, height, bpp, pixels };
}

// --- Optional ffmpeg fallback (only if a non-Baseline H.264 stream fails WASM decode) ---

function runFfmpeg(args: string[], stdinData?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    proc.stdout.on("data", (d: Buffer) => stdoutChunks.push(d));
    proc.stderr.on("data", (d: Buffer) => stderrChunks.push(d));
    proc.on("error", (err: NodeJS.ErrnoException) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdoutChunks));
      else reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(stderrChunks).toString("utf8").trim()}`));
    });

    // ffmpeg may exit before it reads all input (EPIPE); its exit code reports the failure.
    proc.stdin.on("error", () => {});
    if (stdinData) proc.stdin.end(stdinData);
    else proc.stdin.end();
  });
}

export async function decodeAnnexBToPngBuffer(
  annexB: Buffer,
  displayWidth?: number,
  displayHeight?: number,
): Promise<{ png: Buffer; width: number; height: number }> {
  const frame = decodeAnnexBWasm(annexB, displayWidth, displayHeight);
  if (frame) {
    const rgb = yuv420ToRgb(frame);
    const png = encodePng(frame.width, frame.height, rgb, 3);
    return { png, width: frame.width, height: frame.height };
  }

  const { png, decoded } = await decodeAnnexBWithFfmpeg(annexB);
  return { png, width: decoded.width || (displayWidth ?? 0), height: decoded.height || (displayHeight ?? 0) };
}

/** Fallback for streams whose H.264 profile TinyH264 WASM does not support. */
async function decodeAnnexBWithFfmpeg(annexB: Buffer): Promise<{ png: Buffer; decoded: DecodedPng }> {
  try {
    const png = await runFfmpeg(
      ["-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
      annexB,
    );
    return { png, decoded: decodePng(png) };
  } catch (err) {
    throw new Error(
      `Failed to decode H.264 frame with bundled WASM decoder and ffmpeg fallback (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

export async function decodeAnnexBToPng(
  annexB: Buffer,
  outPath: string,
  displayWidth?: number,
  displayHeight?: number,
): Promise<{ width: number; height: number }> {
  const { png, width, height } = await decodeAnnexBToPngBuffer(annexB, displayWidth, displayHeight);
  fs.writeFileSync(outPath, png);
  return { width, height };
}

/**
 * Decode an Annex-B H.264 keyframe to 8-bit luma without an RGB or PNG step. The WASM path returns the
 * stream's own Y plane (limited range, 16..235); the ffmpeg fallback computes luma from RGB (0..255).
 */
export async function decodeAnnexBToLuma(
  annexB: Buffer,
  displayWidth?: number,
  displayHeight?: number,
): Promise<{ width: number; height: number; luma: Uint8Array }> {
  const frame = decodeAnnexBWasm(annexB, displayWidth, displayHeight);
  if (frame) {
    const { width, height, codedWidth, yuv420 } = frame;
    const luma = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      luma.set(yuv420.subarray(y * codedWidth, y * codedWidth + width), y * width);
    }
    return { width, height, luma };
  }

  const { decoded } = await decodeAnnexBWithFfmpeg(annexB);
  const { width, height, pixels, bpp } = decoded;
  return { width, height, luma: rgbToLuma(pixels, width, height, bpp) };
}

const THUMB_WIDTH = 64;
const THUMB_HEIGHT = 36;

/** Each cell is the mean of all pixels it covers, so that thin text counts wherever its strokes fall. */
export function sampleThumb(luma: Uint8Array, stride: number, rect: CropRect): Buffer {
  const out = Buffer.alloc(THUMB_WIDTH * THUMB_HEIGHT);
  for (let ty = 0; ty < THUMB_HEIGHT; ty++) {
    const y0 = Math.floor((ty * rect.h) / THUMB_HEIGHT);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * rect.h) / THUMB_HEIGHT));
    for (let tx = 0; tx < THUMB_WIDTH; tx++) {
      const x0 = Math.floor((tx * rect.w) / THUMB_WIDTH);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * rect.w) / THUMB_WIDTH));
      let sum = 0;
      for (let y = y0; y < y1; y++) {
        const row = (rect.y + y) * stride + rect.x;
        for (let x = x0; x < x1; x++) sum += luma[row + x];
      }
      out[ty * THUMB_WIDTH + tx] = Math.round(sum / ((x1 - x0) * (y1 - y0)));
    }
  }
  return out;
}

/**
 * Downscale an Annex-B H.264 keyframe to 64x36 raw 8-bit grayscale directly from the Y plane.
 * With `area` (see resolveCropRect), only that part of the screen is sampled.
 */
export async function decodeAnnexBToThumb(
  annexB: Buffer,
  displayWidth?: number,
  displayHeight?: number,
  area?: string,
): Promise<Buffer> {
  const frame = decodeAnnexBWasm(annexB, displayWidth, displayHeight);
  if (frame) {
    const rect = area
      ? resolveCropRect(area, frame.width, frame.height)
      : { x: 0, y: 0, w: frame.width, h: frame.height };
    return sampleThumb(frame.yuv420, frame.codedWidth, rect);
  }

  if (area) {
    const { decoded } = await decodeAnnexBWithFfmpeg(annexB);
    const { width, height, pixels, bpp } = decoded;
    return sampleThumb(rgbToLuma(pixels, width, height, bpp), width, resolveCropRect(area, width, height));
  }

  return runFfmpeg(
    [
      "-loglevel",
      "error",
      "-f",
      "h264",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-vf",
      "scale=64:36,format=gray",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    annexB,
  );
}

/**
 * A cell of a 1080p screen covers 30x30 pixels, of which thin or dim text fills only a few percent. At 12, dim
 * 13px console text scrolls by unnoticed; at 6 it is seen, and noise averages out far below that.
 */
const THUMB_CELL_THRESHOLD = 6;

/** Returns fraction (0..1) of thumbnail cells whose mean luma differs by more than THUMB_CELL_THRESHOLD. */
export function thumbDiffFraction(a: Buffer, b: Buffer): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let changed = 0;
  for (let i = 0; i < len; i++) {
    if (Math.abs(a[i] - b[i]) > THUMB_CELL_THRESHOLD) changed++;
  }
  return changed / len;
}

/**
 * Tracks when a screen stops changing. Feed it the diff between consecutive frames: once a diff has reached
 * `threshold`, the screen is settled after `settleMs` without another such diff. A later change unsettles it.
 */
export class ScreenSettleTracker {
  private readonly threshold: number;
  private readonly settleMs: number;
  private changedAt: number | null = null;
  private lastChangeAt: number | null = null;

  constructor(opts: { threshold: number; settleMs: number }) {
    this.threshold = opts.threshold;
    this.settleMs = opts.settleMs;
  }

  /** `changed` is true from the first change on; `changedAt` is that change and `lastChangeAt` the latest. */
  update(
    diffFraction: number,
    nowMs: number,
  ): { changed: boolean; settled: boolean; changedAt: number | null; lastChangeAt: number | null } {
    const changing = diffFraction >= this.threshold;
    if (changing) {
      this.changedAt ??= nowMs;
      this.lastChangeAt = nowMs;
    }
    const settled =
      this.lastChangeAt !== null &&
      (this.settleMs <= 0 || (!changing && nowMs - this.lastChangeAt >= this.settleMs));
    return {
      changed: this.changedAt !== null,
      settled,
      changedAt: this.changedAt,
      lastChangeAt: this.lastChangeAt,
    };
  }
}

export interface H264RecorderStats {
  started: boolean;
  frameCount: number;
  keyframeCount: number;
  bytesWritten: number;
  /** Time from the first to the last recorded frame. */
  durationMs: number;
}

/** Writes access units to a raw Annex-B .h264 file, starting at the first keyframe. */
export class H264Recorder {
  private readonly outPath: string;
  private fd: number | null;
  private frameCount = 0;
  private keyframeCount = 0;
  private bytesWritten = 0;
  private firstMs = 0;
  private lastMs = 0;

  /** Creates `outPath`, which must not exist yet. */
  constructor(outPath: string) {
    this.outPath = outPath;
    try {
      this.fd = fs.openSync(outPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      throw new Error(`The recording file already exists and is not overwritten: ${outPath}`);
    }
  }

  /** Returns whether the unit was written. */
  pushUnit(unit: H264AccessUnit, nowMs = Date.now()): boolean {
    if (this.fd === null) return false;
    if (this.frameCount === 0) {
      if (!unit.isKeyframe) return false;
      this.firstMs = nowMs;
    }

    let data = unit.annexB;
    if (unit.isKeyframe) {
      const params = Buffer.concat([START_CODE, unit.sps, START_CODE, unit.pps]);
      if (!data.subarray(0, params.length).equals(params)) data = Buffer.concat([params, data]);
    }
    for (let off = 0; off < data.length; ) {
      const written = fs.writeSync(this.fd, data, off);
      off += written;
      this.bytesWritten += written;
    }
    this.frameCount++;
    if (unit.isKeyframe) this.keyframeCount++;
    this.lastMs = nowMs;
    return true;
  }

  stats(): H264RecorderStats {
    return {
      started: this.frameCount > 0,
      frameCount: this.frameCount,
      keyframeCount: this.keyframeCount,
      bytesWritten: this.bytesWritten,
      durationMs: Math.max(0, this.lastMs - this.firstMs),
    };
  }

  async close(): Promise<H264RecorderStats & { outPath: string }> {
    if (this.fd !== null) {
      const fd = this.fd;
      this.fd = null;
      fs.closeSync(fd);
    }
    return { outPath: this.outPath, ...this.stats() };
  }
}

/** Wrap a raw .h264 file in MP4 without re-encoding. Raw H.264 has no timestamps, so `fps` sets the speed. */
export async function remuxH264ToMp4(h264Path: string, mp4Path: string, opts?: { fps?: number }): Promise<void> {
  const fps = opts?.fps ?? 30;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`Invalid fps ${fps}`);
  }
  try {
    await runFfmpeg([
      "-loglevel",
      "error",
      "-y",
      "-r",
      String(fps),
      "-f",
      "h264",
      "-i",
      path.resolve(h264Path),
      "-c:v",
      "copy",
      "-movflags",
      "+faststart",
      path.resolve(mp4Path),
    ]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`ffmpeg is required to create ${mp4Path} but was not found in PATH`);
    }
    throw err;
  }
}

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function resolveCropRect(area: string, imgWidth: number, imgHeight: number): CropRect {
  const hw = Math.floor(imgWidth / 2);
  const hh = Math.floor(imgHeight / 2);
  switch (area) {
    case "top-left":
      return { x: 0, y: 0, w: hw, h: hh };
    case "top-right":
      return { x: hw, y: 0, w: imgWidth - hw, h: hh };
    case "bottom-left":
      return { x: 0, y: hh, w: hw, h: imgHeight - hh };
    case "bottom-right":
      return { x: hw, y: hh, w: imgWidth - hw, h: imgHeight - hh };
    case "top":
      return { x: 0, y: 0, w: imgWidth, h: hh };
    case "bottom":
      return { x: 0, y: hh, w: imgWidth, h: imgHeight - hh };
    case "left":
      return { x: 0, y: 0, w: hw, h: imgHeight };
    case "right":
      return { x: hw, y: 0, w: imgWidth - hw, h: imgHeight };
    case "center":
      return { x: Math.floor(imgWidth / 4), y: Math.floor(imgHeight / 4), w: hw, h: hh };
    default: {
      const m = /^(\d+)x(\d+)\+(\d+)\+(\d+)$/.exec(area);
      if (!m) {
        throw new Error(`Invalid crop area "${area}" (use preset like top-left or WxH+X+Y)`);
      }
      const w = Number(m[1]);
      const h = Number(m[2]);
      const x = Number(m[3]);
      const y = Number(m[4]);
      if (w <= 0 || h <= 0 || x + w > imgWidth || y + h > imgHeight) {
        throw new Error(`Crop rect ${area} is outside image bounds ${imgWidth}x${imgHeight}`);
      }
      return { x, y, w, h };
    }
  }
}

/** Pure-TypeScript PNG crop (zero ffmpeg required). */
export async function cropPng(inPath: string, outPath: string, area: string): Promise<void> {
  const src = decodePng(fs.readFileSync(inPath));
  const rect = resolveCropRect(area, src.width, src.height);
  const dstPixels = new Uint8Array(rect.w * rect.h * src.bpp);
  const srcStride = src.width * src.bpp;
  const dstStride = rect.w * src.bpp;

  for (let row = 0; row < rect.h; row++) {
    const sOff = (rect.y + row) * srcStride + rect.x * src.bpp;
    const dOff = row * dstStride;
    dstPixels.set(src.pixels.subarray(sOff, sOff + dstStride), dOff);
  }

  fs.writeFileSync(outPath, encodePng(rect.w, rect.h, dstPixels, src.bpp));
}
