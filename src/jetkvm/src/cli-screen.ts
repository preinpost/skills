import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Globals,
  UsageError,
  armSignals,
  asUsage,
  ensureParentDir,
  errorMessage,
  expectArgs,
  findProxy,
  note,
  openSession,
  parseArgs,
  parseIntArg,
  parseNumberArg,
  printJson,
  requireHttpClient,
  requireVideo,
  resolveTarget,
  sleep,
  writeOutputFile,
} from "./cli-common.js";
import { currentVideoState } from "./session.js";
import {
  H264Recorder,
  H264RecorderStats,
  ScreenSettleTracker,
  cropPng,
  decodeAnnexBToPng,
  decodeAnnexBToThumb,
  remuxH264ToMp4,
  resolveCropRect,
  thumbDiffFraction,
} from "./video.js";

function printImage(g: Globals, file: string, width: number, height: number, extra: { diff?: string } = {}): void {
  if (g.json) printJson({ path: file, width, height, ...extra });
  else process.stdout.write(`${file} ${width}x${height}${extra.diff === undefined ? "" : ` diff=${extra.diff}`}\n`);
}

/** The output path of a command that takes it as `-o PATH` or as its only argument. */
function outputArg(p: ReturnType<typeof parseArgs>, fallback: string, usage: string): string {
  expectArgs(p, 0, p.has("output") ? 0 : 1, usage);
  const out = p.str("output") ?? p.pos[0] ?? fallback;
  if (!out) throw new UsageError(`Usage: ${usage}`);
  return out;
}

/** Size from the first start-of-frame marker of a JPEG. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  for (let off = 2; off + 9 <= buf.length && buf[off] === 0xff; off += 2 + buf.readUInt16BE(off + 2)) {
    const marker = buf[off + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) };
    }
  }
  return { width: 0, height: 0 };
}

const SNAP_USAGE = "snap [out.png] | snap --http [--region X,Y,W,H] [out.jpg]";

export async function cmdSnap(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("snap", args, { values: { output: "o", region: "" } });
  const outPath = outputArg(p, path.join(os.tmpdir(), g.http ? "jetkvm-latest.jpg" : "jetkvm-latest.png"), SNAP_USAGE);
  const region = p.str("region");
  if (region !== undefined && !g.http) {
    throw new UsageError("--region only works with --http; otherwise use `crop` on the captured PNG");
  }

  if (g.http) {
    let rect: { x: number; y: number; w: number; h: number } | undefined;
    if (region !== undefined) {
      const n = region.split(",").map((v) => parseIntArg(v, "Each part of --region X,Y,W,H", 0, 65_535));
      if (n.length !== 4 || n[2] < 32 || n[3] < 32) throw new UsageError("--region must be X,Y,W,H, at least 32x32");
      rect = { x: n[0], y: n[1], w: n[2], h: n[3] };
    }
    const shot = await requireHttpClient(g).screenshot({ region: rect, timeoutMs: g.timeoutMs });
    if (shot.warning) note(`warning: ${shot.warning}`);
    if (!/\.jpe?g$/i.test(outPath)) note(`warning: ${outPath} contains a JPEG image`);
    writeOutputFile(outPath, shot.jpeg);
    const { width, height } = jpegSize(shot.jpeg);
    printImage(g, outPath, width, height);
    return;
  }

  const target = resolveTarget(g);
  const proxy = await findProxy(g, target);
  if (proxy) {
    const { png, width, height } = await proxy.snap({ fresh: true, timeoutMs: g.timeoutMs });
    writeOutputFile(outPath, png);
    printImage(g, outPath, width, height);
    return;
  }
  const session = await openSession(g, target, { video: true });
  try {
    const vs = await requireVideo(session);
    const annexB = await session.captureKeyframe(Math.min(g.timeoutMs, 12_000));
    ensureParentDir(outPath);
    const dims = await decodeAnnexBToPng(annexB, outPath, vs.width, vs.height);
    printImage(g, outPath, dims.width || vs.width, dims.height || vs.height);
  } finally {
    await session.close();
  }
}

export async function cmdCrop(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("crop", args);
  expectArgs(p, 3, 3, "crop <in.png> <out.png> <preset|WxH+X+Y>");
  const [inPath, outPath, area] = p.pos;
  ensureParentDir(outPath);
  await cropPng(inPath, outPath, area);
  if (g.json) printJson({ path: outPath });
  else process.stdout.write(`${outPath}\n`);
}

export async function cmdWait(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("wait", args, {
    values: { output: "o", wait: "t", interval: "", threshold: "", area: "", settle: "" },
  });
  const outPath = outputArg(
    p,
    path.join(os.tmpdir(), "jetkvm-wait.png"),
    "wait [out.png] [-t 60s] [--interval 1s] [--threshold 0.01] [--area AREA] [--settle DUR]",
  );
  const waitMs = p.duration("wait") ?? 60_000;
  const intervalMs = p.duration("interval") ?? 1000;
  const threshold = p.has("threshold") ? parseNumberArg(p.str("threshold")!, "--threshold", 0, 1) : 0.01;
  const settleMs = p.duration("settle") ?? 0;
  const area = p.str("area");
  // Only the format can be checked here; the bounds depend on the screen.
  if (area !== undefined) asUsage(() => resolveCropRect(area, 1e9, 1e9));

  const target = resolveTarget(g);
  const proxy = await findProxy(g, target);
  if (proxy) {
    const res = await proxy.wait({ waitMs, intervalMs, threshold, area, settleMs });
    writeOutputFile(outPath, res.png);
    printImage(g, outPath, res.width, res.height, { diff: res.diff });
    return;
  }

  const session = await openSession(g, target, { video: true, timeoutMs: Math.max(g.timeoutMs, waitMs + 15_000) });
  try {
    const vs = await requireVideo(session);
    if (area !== undefined) asUsage(() => resolveCropRect(area, vs.width, vs.height));
    const thumb = async (fresh: boolean) => {
      const frame = await session.captureKeyframe(10_000, fresh);
      return { frame, thumb: await decodeAnnexBToThumb(frame, vs.width, vs.height, area) };
    };
    const base = await thumb(false);
    // As in the proxy: a threshold of 0 means "any change".
    const tracker = new ScreenSettleTracker({ threshold: Math.max(threshold, Number.EPSILON), settleMs });
    let prev: Buffer | null = null;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(intervalMs);
      const next = await thumb(true);
      const diff = thumbDiffFraction(base.thumb, next.thumb);
      const { changed, settled } = tracker.update(prev ? thumbDiffFraction(prev, next.thumb) : diff, Date.now());
      if (settled) {
        ensureParentDir(outPath);
        // The change may have been a new resolution.
        const now = await currentVideoState(session, vs);
        const dims = await decodeAnnexBToPng(next.frame, outPath, now.width, now.height);
        printImage(g, outPath, dims.width, dims.height, { diff: diff.toFixed(4) });
        return;
      }
      if (changed) prev = next.thumb;
    }
    throw new Error(
      prev
        ? `Screen changed but did not settle for ${settleMs}ms within ${waitMs}ms`
        : `Screen did not change by >=${threshold} within ${waitMs}ms`,
    );
  } finally {
    await session.close();
  }
}

/** Record until `durationMs` has passed or a signal arrives. */
async function recordTo(g: Globals, rawPath: string, durationMs: number): Promise<H264RecorderStats> {
  const target = resolveTarget(g);
  const proxy = await findProxy(g, target);
  const signals = armSignals();
  try {
    if (proxy) {
      await requireVideo(proxy);
      // The proxy ends the recording by itself if this process gets killed.
      await proxy.startRecording(rawPath, { maxDurationMs: durationMs + 5000 });
      await signals.wait(durationMs);
      return await proxy.stopRecording();
    }
    const session = await openSession(g, target, { video: true });
    try {
      await requireVideo(session);
      const recorder = new H264Recorder(rawPath);
      let failure: unknown;
      const off = session.onVideoFrame((unit) => {
        try {
          recorder.pushUnit(unit);
        } catch (err) {
          failure ??= err;
        }
      });
      session.requestKeyframe();
      await signals.wait(durationMs);
      off();
      const stats = await recorder.close();
      if (failure) throw failure;
      return stats;
    } finally {
      await session.close();
    }
  } finally {
    signals.dispose();
  }
}

export async function cmdRecord(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("record", args, { values: { output: "o", duration: "", fps: "" }, bools: { mp4: "" } });
  expectArgs(p, 0, 0, "record -o <out.h264|out.mp4> [--duration 10s] [--fps N] [--mp4]");
  let outPath = p.str("output");
  if (!outPath) throw new UsageError("record requires -o <out.h264|out.mp4>");
  const durationMs = p.duration("duration") ?? 10_000;
  if (durationMs < 1) throw new UsageError("--duration must be longer than 0");
  const fpsFlag = p.has("fps") ? parseNumberArg(p.str("fps")!, "--fps", 1, 240) : undefined;
  const mp4 = p.has("mp4") || /\.mp4$/i.test(outPath);
  if (mp4 && !/\.mp4$/i.test(outPath)) outPath = `${outPath.replace(/\.h264$/i, "")}.mp4`;

  ensureParentDir(outPath);
  // Recorded next to the output, so an existing file is only replaced by a finished recording.
  // The random name makes sure that the cleanup below only removes our own file.
  const rawPath = path.resolve(`${outPath}.${randomBytes(6).toString("hex")}.part.h264`);
  let stats: H264RecorderStats;
  try {
    stats = await recordTo(g, rawPath, durationMs);
    if (stats.frameCount === 0) throw new Error("No video frames arrived while recording");
  } catch (err) {
    fs.rmSync(rawPath, { force: true });
    throw err;
  }

  // Raw H.264 has no timestamps; the measured rate keeps playback at real speed.
  const measured = stats.durationMs > 0 ? ((stats.frameCount - 1) * 1000) / stats.durationMs : 0;
  const fps = fpsFlag ?? (measured >= 1 && measured <= 240 ? Number(measured.toFixed(3)) : 30);
  if (mp4) {
    try {
      await remuxH264ToMp4(rawPath, outPath, { fps });
    } catch (err) {
      throw new Error(`${errorMessage(err)} (the raw recording was kept: ${rawPath})`);
    }
    fs.rmSync(rawPath, { force: true });
  } else {
    fs.renameSync(rawPath, outPath);
  }
  const { frameCount, keyframeCount, durationMs: recordedMs } = stats;
  printJson({
    path: outPath,
    format: mp4 ? "mp4" : "h264",
    bytes: fs.statSync(outPath).size,
    frameCount,
    keyframeCount,
    durationMs: recordedMs,
    ...(mp4 ? { fps } : {}),
  });
}
