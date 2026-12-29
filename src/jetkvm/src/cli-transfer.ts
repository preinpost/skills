import {
  CAPS_FLAGS,
  Globals,
  Kvm,
  Layout,
  ParsedArgs,
  UsageError,
  asUsage,
  assertTypable,
  capsPolicy,
  errorMessage,
  expectArgs,
  guardCapsLock,
  note,
  parseArgs,
  parseIntArg,
  printJson,
  readInputFile,
  readStdin,
  requireVideo,
  resolveLayout,
  resolveOs,
  resolveSpeed,
  sleep,
  typeLine,
  withKvm,
  writeOutputFile,
} from "./cli-common.js";
import {
  DEFAULT_OPTICAL_GRID,
  MIN_OPTICAL_COLS,
  MIN_OPTICAL_ROWS,
  OpticalReassembler,
  decodeOpticalFromLuma,
  generateOpticalAnsiEncoder,
  generateOpticalHtmlEncoder,
  rgbToLuma,
} from "./optical.js";
import { isMacroTimeout } from "./session.js";
import {
  PushPlan,
  PushResumeState,
  SPEED_PROFILES,
  buildPullTextCommand,
  createPushPlan,
  loadPushResumeState,
  savePushResumeState,
  verifyPullText,
} from "./transfer.js";
import { decodePng } from "./video.js";

// ---------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------

const PUSH_USAGE =
  "push --file PATH --dest REMOTE_PATH [--os linux|macos|windows] [--speed safe|fast|turbo] " +
  "[--compress auto|gzip|none] [--chunk-size N] [--staging-dir PATH] [--resume-file PATH] [--only-chunks 0,2,5] [--no-cleanup] [--dry-run]";

/**
 * Finalize, and remove the staged chunks only if that succeeded. The result shows on the target's screen, not
 * here, so after a failure the chunks must stay for --resume-file and --only-chunks.
 */
export function finishCommand(plan: PushPlan, cleanup: boolean): string {
  if (!cleanup) return plan.finalizeCommand;
  if (plan.os === "windows") {
    return `$jk=$null; $jk=${plan.finalizeCommand}; $jk; if ("$jk" -like 'JK_PUSH_OK:*') { ${plan.cleanupCommand} }`;
  }
  return `${plan.finalizeCommand} && ${plan.cleanupCommand}`;
}

function parseChunkList(raw: string, total: number): number[] {
  const list = raw.split(",").map((v) => parseIntArg(v, "Each --only-chunks index", 0, total - 1));
  return [...new Set(list)].sort((a, b) => a - b);
}

function resumeProgress(file: string, plan: PushPlan): Set<number> {
  const state = loadPushResumeState(file);
  if (!state) return new Set();
  // The transfer ID covers the content, destination, OS, chunk size, compression and staging directory.
  if (state.transferId !== plan.transferId || state.sha256 !== plan.sha256 || state.totalChunks !== plan.chunks.length) {
    note("the resume file belongs to a different transfer; starting over");
    return new Set();
  }
  return new Set(state.completedChunks.filter((i) => i >= 0 && i < plan.chunks.length));
}

export async function cmdPush(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("push", args, {
    values: { file: "", dest: "", os: "", speed: "", compress: "", "chunk-size": "", "staging-dir": "", "resume-file": "", "only-chunks": "", layout: "l" },
    bools: { "no-cleanup": "", "dry-run": "", ...CAPS_FLAGS },
  });
  const [file, destPath] = [p.str("file"), p.str("dest")];
  if (!file || !destPath || p.pos.length > 0) throw new UsageError(`Usage: ${PUSH_USAGE}`);
  const speed = resolveSpeed(p);
  const policy = capsPolicy(p, "abort");
  const compress = p.oneOf("compress", ["auto", "gzip", "none"], "auto");
  const chunkSize = p.int("chunk-size", 1, 65_536);
  const os = resolveOs(g, p.str("os"));
  const data = readInputFile(file);
  const plan = asUsage(() => createPushPlan(data, { destPath, os, compress, chunkSize, stagingDir: p.str("staging-dir") }));
  const only = p.has("only-chunks") ? parseChunkList(p.str("only-chunks")!, plan.chunks.length) : undefined;
  const cleanup = !p.has("no-cleanup");
  const finish = finishCommand(plan, cleanup);

  const resumeFile = p.str("resume-file");
  const completed = resumeFile ? resumeProgress(resumeFile, plan) : new Set<number>();
  const pending = plan.chunks.filter((c) => (only ? only.includes(c.index) : !completed.has(c.index)));
  const summary = {
    transferId: plan.transferId,
    os,
    destPath,
    rawBytes: plan.rawBytes,
    encodedBytes: plan.encodedBytes,
    compressed: plan.compressed,
    sha256: plan.sha256,
    totalChunks: plan.chunks.length,
    expectedMarker: `JK_PUSH_OK:${plan.sha256}`,
  };

  if (p.has("dry-run")) {
    const estimatedSeconds = Object.fromEntries(
      (["safe", "fast", "turbo"] as const).map((s) => [s, Math.round(plan.estimatedSeconds(s))]),
    );
    const chunks = pending.map(({ index, crc32, command }) => ({ index, crc32, command }));
    printJson(
      { dryRun: true, ...summary, speed: speed.name, estimatedSeconds, initCommand: plan.initCommand, chunks, finalizeCommand: finish },
      true,
    );
    return;
  }

  await withKvm(g, async (kvm) => {
    const layout = await resolveLayout(g, kvm, p.str("layout"));
    assertTypable([plan.initCommand, ...pending.map((c) => c.command), finish], layout);
    await guardCapsLock(kvm, policy);
    note(`typing ${pending.length} of ${plan.chunks.length} chunks; a full push takes about ${Math.ceil(plan.estimatedSeconds(speed.name))}s`);
    await typeLine(kvm, plan.initCommand, layout, speed, "push init");
    for (const [i, chunk] of pending.entries()) {
      await typeLine(kvm, chunk.command, layout, speed, `push ${i + 1}/${pending.length}`);
      completed.add(chunk.index);
      if (resumeFile) savePushResumeState(resumeFile, resumeState(plan, completed));
      if (g.verbose) note(`chunk ${chunk.index} typed (${i + 1}/${pending.length})`);
    }
    await typeLine(kvm, finish, layout, speed, "push finalize");
  });
  // Only the target knows whether the file arrived intact.
  printJson({ ok: true, ...summary, typedChunks: pending.map((c) => c.index), cleanup, resumeFile, verified: false });
  note(`check the target's screen for ${summary.expectedMarker} (JK_PUSH_FAIL means that the file was not written)`);
}

function resumeState(plan: PushPlan, completed: Set<number>): PushResumeState {
  return {
    transferId: plan.transferId,
    destPath: plan.destPath,
    os: plan.os,
    sha256: plan.sha256,
    compressed: plan.compressed,
    chunkSize: plan.chunkSize,
    totalChunks: plan.chunks.length,
    completedChunks: [...completed].sort((a, b) => a - b),
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// pull-text
// ---------------------------------------------------------------------------

const MAX_LINES = 1_000_000_000;

export async function cmdPullText(g: Globals, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "emit") return pullTextEmit(g, rest);
  if (sub === "verify") return pullTextVerify(rest);
  throw new UsageError("Usage: pull-text emit --path REMOTE_PATH ... | pull-text verify [--input FILE | --stdin] ...");
}

async function pullTextEmit(g: Globals, args: string[]): Promise<number> {
  const p = parseArgs("pull-text emit", args, {
    values: { path: "", os: "", start: "", count: "", speed: "", layout: "l" },
    bools: { base64: "", type: "", ...CAPS_FLAGS },
  });
  const sourcePath = p.str("path");
  if (!sourcePath || p.pos.length > 0) {
    throw new UsageError("Usage: pull-text emit --path REMOTE_PATH [--os OS] [--start N] [--count N] [--base64] [--type]");
  }
  const os = resolveOs(g, p.str("os"));
  const speed = resolveSpeed(p);
  const policy = capsPolicy(p, "abort");
  const startLine = p.int("start", 1, MAX_LINES);
  const lineCount = p.int("count", 1, MAX_LINES);
  const base64 = p.has("base64");
  const command = asUsage(() => buildPullTextCommand({ sourcePath, os, startLine, lineCount, base64 }));
  if (!p.has("type")) {
    if (g.json) printJson({ os, command });
    else process.stdout.write(`${command}\n`);
    return 0;
  }
  await withKvm(g, async (kvm) => {
    const layout = await resolveLayout(g, kvm, p.str("layout"));
    assertTypable([command], layout);
    await guardCapsLock(kvm, policy);
    await typeLine(kvm, command, layout, speed, "pull-text");
  });
  printJson({ ok: true, os, command });
  return 0;
}

async function pullTextVerify(args: string[]): Promise<number> {
  const p = parseArgs("pull-text verify", args, {
    values: { input: "", start: "", total: "", output: "o" },
    bools: { stdin: "", base64: "" },
  });
  if (p.pos.length > 0 || (p.has("input") && p.has("stdin"))) {
    throw new UsageError("Usage: pull-text verify [--input FILE | --stdin] [--start N] [--total N] [--base64] [-o FILE]");
  }
  const base64 = p.has("base64");
  const startLine = p.int("start", 1, MAX_LINES);
  const expectedTotalLines = p.int("total", 0, MAX_LINES);
  const captured = p.has("input") ? readInputFile(p.str("input")!) : await readStdin();
  const result = verifyPullText(captured.toString("utf8"), { startLine, expectedTotalLines, base64 });
  const out = p.str("output");
  if (result.ok && out) {
    // Text mode does not carry the final newline, so end the last line as text files do.
    const data = base64
      ? Buffer.from(result.reconstructed, "base64")
      : Buffer.from(result.totalExpected === 0 ? "" : `${result.reconstructed}\n`, "utf8");
    writeOutputFile(out, data);
  }
  printJson({ ...result, output: result.ok ? out : undefined }, true);
  return result.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// pull-optical
// ---------------------------------------------------------------------------

const GRID_FLAGS = { cols: "", rows: "" };

function gridOf(p: ParsedArgs): { cols: number; rows: number } {
  return {
    cols: p.int("cols", MIN_OPTICAL_COLS, 400, DEFAULT_OPTICAL_GRID.cols),
    rows: p.int("rows", MIN_OPTICAL_ROWS, 400, DEFAULT_OPTICAL_GRID.rows),
  };
}

export async function cmdPullOptical(g: Globals, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "emit-encoder") emitEncoder(g, rest);
  else if (sub === "decode-image") decodeImage(rest);
  else if (sub === "capture") await opticalCapture(g, rest);
  else throw new UsageError("Usage: pull-optical emit-encoder --mode html|ansi ... | decode-image PNG ... | capture -o FILE ...");
}

function emitEncoder(g: Globals, args: string[]): void {
  const p = parseArgs("pull-optical emit-encoder", args, { values: { mode: "", os: "", output: "o", ...GRID_FLAGS } });
  expectArgs(p, 0, 0, "pull-optical emit-encoder --mode html|ansi [--os OS] [--cols 48] [--rows 28] [-o FILE]");
  if (!p.has("mode")) throw new UsageError("--mode html|ansi is required");
  const mode = p.oneOf("mode", ["html", "ansi"], "html");
  const grid = gridOf(p);
  const code = mode === "html" ? generateOpticalHtmlEncoder(grid) : generateOpticalAnsiEncoder(resolveOs(g, p.str("os")), grid);
  const out = p.str("output");
  if (!out) {
    process.stdout.write(code);
    return;
  }
  writeOutputFile(out, code);
  printJson({ path: out, mode, ...grid, bytes: Buffer.byteLength(code) });
}

function decodeImage(args: string[]): void {
  const p = parseArgs("pull-optical decode-image", args, { values: { output: "o", ...GRID_FLAGS } });
  expectArgs(p, 1, 1, "pull-optical decode-image PNG [--cols 48] [--rows 28] [-o PAYLOAD]");
  const grid = gridOf(p);
  const { width, height, pixels, bpp } = decodePng(readInputFile(p.pos[0]));
  const frame = decodeOpticalFromLuma(rgbToLuma(pixels, width, height, bpp), width, height, grid);
  if (!frame) throw new Error(`No optical frame with a ${grid.cols}x${grid.rows} grid was found in the image`);

  // A transfer of one frame is complete, so unpack and verify it; otherwise this is one raw piece.
  let payload = frame.payload;
  let sha256: string | undefined;
  if (frame.totalFrames === 1) {
    const reassembler = new OpticalReassembler();
    reassembler.addFrame(frame);
    ({ data: payload, sha256 } = reassembler.assemble());
  }
  const out = p.str("output");
  if (out) writeOutputFile(out, payload);
  const { transferId, frameIndex, totalFrames, compressed } = frame;
  printJson({
    transferId,
    frameIndex,
    totalFrames,
    compressed,
    complete: totalFrames === 1,
    bytes: payload.length,
    sha256,
    ...(out ? { path: out } : { payloadBase64: payload.toString("base64") }),
  });
}

/** Enough for a few keys. A lost completion report must not hold up the capture. */
const ARQ_KEY_TIMEOUT_MS = 5000;

/** Captures without progress before the wanted frame is requested by number. */
const STALLED_CAPTURES = 3;

async function opticalCapture(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("pull-optical capture", args, {
    values: { output: "o", interval: "", "max-arq": "", ...GRID_FLAGS },
    bools: { "no-arq": "" },
  });
  const out = p.str("output");
  if (!out || p.pos.length > 0) {
    throw new UsageError("Usage: pull-optical capture -o FILE [--cols 48] [--rows 28] [--interval MS] [--max-arq N] [--no-arq]");
  }
  const grid = gridOf(p);
  const intervalMs = p.int("interval", 0, 60_000, 300);
  const maxArq = p.int("max-arq", 0, 100_000, 100);
  const arq = !p.has("no-arq");
  const timeoutMs = g.timeoutSet ? g.timeoutMs : 10 * 60_000;

  await withKvm(
    g,
    async (kvm) => {
      await requireVideo(kvm);
      const { reassembler, requests } = await captureFrames(g, kvm, { grid, intervalMs, maxArq, arq, timeoutMs });
      const { data, sha256, compressed, totalFrames } = reassembler.assemble();
      writeOutputFile(out, data);
      printJson({ ok: true, path: out, bytes: data.length, sha256, compressed, totalFrames, arqRequests: requests });
    },
    { video: true },
  );
}

async function captureFrames(
  g: Globals,
  kvm: Kvm,
  opts: { grid: { cols: number; rows: number }; intervalMs: number; maxArq: number; arq: boolean; timeoutMs: number },
): Promise<{ reassembler: OpticalReassembler; requests: number }> {
  const reassembler = new OpticalReassembler();
  const deadline = Date.now() + opts.timeoutMs;
  let layout: Layout | undefined;
  let requests = 0;
  let stalled = 0;
  let total = 0;
  let lastError: string | undefined;

  const send = async (line: string) => {
    layout ??= await resolveLayout(g, kvm);
    try {
      await typeLine(kvm, line, layout, SPEED_PROFILES.safe, "pull-optical", ARQ_KEY_TIMEOUT_MS);
    } catch (err) {
      // The keys may have arrived all the same. The next captures show it, and ask again if they did not.
      if (!isMacroTimeout(err)) throw err;
      if (g.verbose) note(`no confirmation for the typed ${JSON.stringify(line)}; checking the screen`);
    }
  };

  while (Date.now() < deadline) {
    let progressed: number | undefined;
    try {
      const { luma, width, height } = await kvm.luma(Math.min(12_000, Math.max(1000, deadline - Date.now())));
      const frame = decodeOpticalFromLuma(luma, width, height, opts.grid);
      if (frame) {
        const added = reassembler.addFrame(frame);
        if (!added.accepted) {
          throw new Error(`the screen shows another transfer (${frame.transferId}, expected ${added.transferId})`);
        }
        total = added.totalFrames;
        if (!added.duplicate) {
          progressed = frame.frameIndex;
          if (g.verbose) note(`frame ${frame.frameIndex} received (${added.receivedCount}/${total})`);
        }
      }
    } catch (err) {
      // Only an unreadable frame (null) is worth another try: the connection or the video is gone here.
      if (Date.now() < deadline) {
        const missing = total === 0 ? "" : `; missing frames: ${reassembler.getMissingFrames().join(", ")}`;
        throw new Error(`Optical capture failed: ${errorMessage(err)}${missing}`);
      }
      lastError = errorMessage(err);
    }
    if (reassembler.isComplete()) return { reassembler, requests };

    if (opts.arq && total > 0) {
      const missing = reassembler.getMissingFrames();
      if (progressed !== undefined && missing.includes(progressed + 1)) {
        stalled = 0;
        await send("n");
      } else if (progressed !== undefined || ++stalled >= STALLED_CAPTURES) {
        if (requests >= opts.maxArq) {
          throw new Error(`Gave up after ${requests} frame requests; missing frames: ${missing.join(", ")}`);
        }
        requests++;
        stalled = 0;
        // The first missing frame after the current one, or else the first missing frame.
        const next = missing.find((i) => i > (progressed ?? -1)) ?? missing[0];
        if (g.verbose) note(`requesting frame ${next}`);
        await send(String(next));
      }
    }
    await sleep(opts.intervalMs);
  }
  const state = total === 0 ? "no optical frame was recognized" : `missing frames: ${reassembler.getMissingFrames().join(", ")}`;
  throw new Error(`Optical capture timed out after ${opts.timeoutMs}ms; ${state}${lastError ? ` (last error: ${lastError})` : ""}`);
}
