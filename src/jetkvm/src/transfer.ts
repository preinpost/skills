import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { TargetOs } from "./hangul.js";

export type SpeedProfile = "safe" | "fast" | "turbo";

export interface SpeedConfig {
  name: SpeedProfile;
  delayMs: number;
  holdMs: number;
  chunkDelayMs: number;
}

export const SPEED_PROFILES: Record<SpeedProfile, SpeedConfig> = {
  safe: { name: "safe", delayMs: 20, holdMs: 20, chunkDelayMs: 150 },
  fast: { name: "fast", delayMs: 10, holdMs: 10, chunkDelayMs: 80 },
  turbo: { name: "turbo", delayMs: 6, holdMs: 6, chunkDelayMs: 50 },
};

export function normalizeSpeedProfile(raw?: string): SpeedProfile {
  if (!raw) return "safe";
  const v = raw.trim().toLowerCase();
  if (v === "safe" || v === "fast" || v === "turbo") return v;
  throw new Error(`Unsupported speed profile "${raw}" (supported: safe, fast, turbo)`);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Prefix8(data: Buffer | string): string {
  return sha256Hex(data).slice(0, 8);
}

// zlib.crc32 needs Node 20.15+, while this package supports 20.0+.
const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

export function crc32Hex(data: Buffer | string): string {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Shell quoting. Commands are typed over an en-US HID keyboard, so they must be a single line of
// printable ASCII; paths with other characters are embedded as base64.
// ---------------------------------------------------------------------------

function assertSafePath(label: string, p: string): void {
  if (!p) throw new Error(`${label} must not be empty`);
  if (/[\x00-\x1f\x7f]/.test(p)) {
    throw new Error(`${label} must not contain control characters: ${JSON.stringify(p)}`);
  }
}

const isAscii = (s: string): boolean => /^[\x20-\x7e]*$/.test(s);

function shLiteral(s: string, os: TargetOs): string {
  if (isAscii(s)) return `'${s.replace(/'/g, `'\\''`)}'`;
  const b64 = Buffer.from(s, "utf8").toString("base64");
  return `"$(printf '%s' '${b64}' | base64 ${os === "macos" ? "-D" : "-d"})"`;
}

/** Quote a POSIX path, keeping a leading `~/` meaningful and a leading `-` from becoming an option. */
function shPath(p: string, os: TargetOs): string {
  if (p.startsWith("~/")) return `"$HOME"/${shLiteral(p.slice(2), os)}`;
  return shLiteral(p.startsWith("-") ? `./${p}` : p, os);
}

const DEFAULT_STAGING_DIR: Record<TargetOs, string> = { linux: "/tmp", macos: "/tmp", windows: "$env:TEMP" };

/**
 * The staging directory as shell source: a POSIX word, or the inside of a PowerShell double-quoted string.
 * It must be absolute, because .NET and PowerShell resolve relative paths differently, and cleanup deletes it.
 */
function stagingDirSource(stagingDir: string | undefined, name: string, os: TargetOs): string {
  if (stagingDir === undefined) return `${DEFAULT_STAGING_DIR[os]}${os === "windows" ? "\\" : "/"}${name}`;
  assertSafePath("stagingDir", stagingDir);
  if (os === "windows") {
    if (!/^([A-Za-z]:[\\/]|\\\\[^\\])/.test(stagingDir)) {
      throw new Error(`stagingDir must be an absolute Windows path such as C:\\Temp (got ${JSON.stringify(stagingDir)})`);
    }
    const base = stagingDir.replace(/[\\/]+$/, "");
    const source = isAscii(base)
      ? base.replace(/[`$"]/g, "`$&")
      : `$([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(base, "utf8").toString("base64")}')))`;
    return `${source}\\${name}`;
  }
  const base = stagingDir.replace(/\/+$/, "");
  if (base === "~") return `"$HOME"/${name}`;
  if (!/^(\/|~\/)/.test(stagingDir)) {
    throw new Error(`stagingDir must start with / or ~/ (got ${JSON.stringify(stagingDir)})`);
  }
  return base === "" ? `/${name}` : `${shPath(base, os)}/${name}`;
}

/** .NET resolves relative paths against the process cwd, so let PowerShell make the path absolute. */
function psPath(p: string): string {
  const literal = isAscii(p)
    ? `'${p.replace(/'/g, "''")}'`
    : `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(p, "utf8").toString("base64")}'))`;
  return `$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(${literal})`;
}

// ---------------------------------------------------------------------------
// push: file -> target, typed as shell commands
// ---------------------------------------------------------------------------

export interface PushChunk {
  index: number;
  data: string;
  /** CRC32 of `data` (the base64 text, not the decoded bytes). */
  crc32: string;
  command: string;
}

export interface PushPlan {
  transferId: string;
  destPath: string;
  os: TargetOs;
  rawBytes: number;
  encodedBytes: number;
  compressed: boolean;
  sha256: string;
  chunkSize: number;
  chunks: PushChunk[];
  initCommand: string;
  /** Prints `JK_PUSH_OK:<sha256>`, or `JK_PUSH_FAIL:<sha256>` leaving destPath untouched. */
  finalizeCommand: string;
  cleanupCommand: string;
  estimatedSeconds: (profile: SpeedProfile) => number;
}

/** 128 macro steps per HID report, two steps (press, release) per character. */
const CHARS_PER_MACRO = 64;
/** Measured on a JetKVM Mini 0.5.26, which takes longer per key than the nominal delay and hold. */
const MEASURED_MS_PER_CHAR: Record<SpeedProfile, number> = { safe: 55, fast: 40, turbo: 21 };
/** Allowance for each report to reach the device and its completion to come back. */
const MACRO_ROUND_TRIP_MS = 50;

function typingSeconds(commands: string[], profile: SpeedProfile): number {
  let ms = 0;
  for (const command of commands) {
    const chars = command.length + 1; // trailing Enter
    ms +=
      chars * MEASURED_MS_PER_CHAR[profile] +
      Math.ceil(chars / CHARS_PER_MACRO) * MACRO_ROUND_TRIP_MS +
      SPEED_PROFILES[profile].chunkDelayMs;
  }
  return ms / 1000;
}

function posixFinalize(dir: string, dest: string, os: TargetOs, compressed: boolean, sha256: string): string {
  const decode = os === "macos" ? "base64 -D" : "base64 -d";
  const hash = os === "macos" ? "shasum -a 256" : "sha256sum";
  // Verify a staged copy first so a corrupted transfer never overwrites an existing destination.
  return (
    `( d=${dir}; o=${dest}; cat "$d"/c* | ${decode}${compressed ? " | gzip -d" : ""} > "$d/out"; ` +
    `h=$(${hash} < "$d/out" | cut -d' ' -f1); ` +
    `if [ "$h" != ${sha256} ]; then echo "JK_PUSH_FAIL:$h"; exit 1; fi; ` +
    `cp "$d/out" "$o" && h=$(${hash} < "$o" | cut -d' ' -f1) && [ "$h" = ${sha256} ] && echo "JK_PUSH_OK:$h" )`
  );
}

function windowsFinalize(dir: string, dest: string, compressed: boolean, sha256: string): string {
  const gunzip =
    `$z=New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,$b)),[IO.Compression.CompressionMode]::Decompress); ` +
    `$m=New-Object IO.MemoryStream; $z.CopyTo($m); $z.Dispose(); $b=$m.ToArray(); `;
  const hash = (p: string) => `(Get-FileHash -Algorithm SHA256 -LiteralPath ${p}).Hash.ToLower()`;
  // 'Stop' matters: otherwise a failed .NET call would not prevent the following statements.
  return (
    `& { $ErrorActionPreference='Stop'; $d="${dir}"; $o=${dest}; ` +
    `$s=-join(Get-ChildItem -LiteralPath $d -Filter 'c*' | Sort-Object Name | ForEach-Object { [IO.File]::ReadAllText($_.FullName) }); ` +
    `[byte[]]$b=[Convert]::FromBase64String($s); ${compressed ? gunzip : ""}` +
    `[IO.File]::WriteAllBytes("$d\\out",$b); $h=${hash('"$d\\out"')}; ` +
    `if ($h -ne '${sha256}') { "JK_PUSH_FAIL:$h" } else { [IO.File]::Copy("$d\\out",$o,$true); $h=${hash("$o")}; ` +
    `if ($h -eq '${sha256}') { "JK_PUSH_OK:$h" } else { "JK_PUSH_FAIL:$h" } } }`
  );
}

export function createPushPlan(
  data: Buffer,
  opts: {
    destPath: string;
    os: TargetOs;
    compress?: "auto" | "gzip" | "none";
    chunkSize?: number;
    transferId?: string;
    /** Absolute directory for the staged chunks (default: /tmp, or $env:TEMP on Windows). */
    stagingDir?: string;
  },
): PushPlan {
  const { destPath, os, compress = "auto", chunkSize = 1024, stagingDir } = opts;
  assertSafePath("destPath", destPath);
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`chunkSize must be a positive integer (got ${chunkSize})`);
  }

  let payload = data;
  let compressed = false;
  if (compress !== "none") {
    const gz = gzipSync(data, { level: 9 });
    if (compress === "gzip" || gz.length < data.length) {
      payload = gz;
      compressed = true;
    }
  }

  const sha256 = sha256Hex(data);
  // Derived from everything that determines chunk contents, so an unchanged push resumes into the
  // same directory and a changed one never mixes with stale chunks.
  const transferId =
    opts.transferId ??
    sha256Hex(
      [os, destPath, chunkSize, compressed, sha256Hex(payload), ...(stagingDir === undefined ? [] : [stagingDir])].join("\0"),
    ).slice(0, 12);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(transferId)) {
    throw new Error(`transferId must match [A-Za-z0-9_-]{1,64} (got ${JSON.stringify(transferId)})`);
  }

  const windows = os === "windows";
  const dir = stagingDirSource(stagingDir, `jk_${transferId}`, os);
  const encoded = payload.toString("base64");
  const count = Math.max(1, Math.ceil(encoded.length / chunkSize));
  // Finalize relies on name order, so the padding must cover the largest index.
  const width = Math.max(4, String(count - 1).length);

  const chunks: PushChunk[] = Array.from({ length: count }, (_, index) => {
    const part = encoded.slice(index * chunkSize, (index + 1) * chunkSize);
    const name = `c${String(index).padStart(width, "0")}`;
    return {
      index,
      data: part,
      crc32: crc32Hex(part),
      command: windows
        ? `[IO.File]::WriteAllText("${dir}\\${name}",'${part}')`
        : `printf '%s' '${part}' > ${dir}/${name}`,
    };
  });

  const initCommand = windows
    ? `[void][IO.Directory]::CreateDirectory("${dir}")`
    : `mkdir -p -m 700 ${dir}`;
  const finalizeCommand = windows
    ? windowsFinalize(dir, psPath(destPath), compressed, sha256)
    : posixFinalize(dir, shPath(destPath, os), os, compressed, sha256);
  const cleanupCommand = windows ? `Remove-Item -LiteralPath "${dir}" -Recurse -Force` : `rm -rf ${dir}`;

  return {
    transferId,
    destPath,
    os,
    rawBytes: data.length,
    encodedBytes: encoded.length,
    compressed,
    sha256,
    chunkSize,
    chunks,
    initCommand,
    finalizeCommand,
    cleanupCommand,
    estimatedSeconds: (profile) =>
      typingSeconds([initCommand, ...chunks.map((c) => c.command), finalizeCommand, cleanupCommand], profile),
  };
}

export interface PushResumeState {
  transferId: string;
  destPath: string;
  os: TargetOs;
  sha256: string;
  compressed: boolean;
  chunkSize: number;
  totalChunks: number;
  completedChunks: number[];
  updatedAt: string;
}

function isPushResumeState(v: unknown): v is PushResumeState {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.transferId === "string" &&
    typeof s.destPath === "string" &&
    (s.os === "linux" || s.os === "macos" || s.os === "windows") &&
    typeof s.sha256 === "string" &&
    typeof s.compressed === "boolean" &&
    Number.isInteger(s.chunkSize) &&
    Number.isInteger(s.totalChunks) &&
    Array.isArray(s.completedChunks) &&
    s.completedChunks.every((n) => Number.isInteger(n)) &&
    typeof s.updatedAt === "string"
  );
}

/** Returns null when there is no usable state (missing, truncated or malformed): start over. */
export function loadPushResumeState(filePath: string): PushResumeState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPushResumeState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function savePushResumeState(filePath: string, state: PushResumeState): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// pull-text: target -> host, read back from the screen
// ---------------------------------------------------------------------------

/**
 * Build a one-line command printing `JK|<lineNo>|<hash8>|<content>` per line, then
 * `JK|END|<count>|<hash8>`, where count is the number of lines printed and the hash covers those
 * lines joined with "\n". In plain mode line endings are normalized to LF and a final newline is
 * not represented; use base64 for byte-exact transfers and for text with tabs or control characters.
 * With base64, line numbers refer to the 76-character base64 lines.
 */
export function buildPullTextCommand(opts: {
  sourcePath: string;
  os: TargetOs;
  startLine?: number;
  lineCount?: number;
  base64?: boolean;
}): string {
  const { sourcePath, os, startLine = 1, lineCount, base64 = false } = opts;
  assertSafePath("sourcePath", sourcePath);
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new Error(`startLine must be a positive integer (got ${startLine})`);
  }
  if (lineCount !== undefined && (!Number.isInteger(lineCount) || lineCount < 1)) {
    throw new Error(`lineCount must be a positive integer (got ${lineCount})`);
  }
  const first = startLine - 1;

  if (os === "windows") {
    const split = base64
      ? `$e=[Convert]::ToBase64String($b); $n=[int][Math]::Ceiling($e.Length/76); `
      : `$L=[Text.Encoding]::UTF8.GetString($b).Split([char]10); $n=$L.Length; if ($L[$n-1].Length -eq 0) { $n-- }; `;
    const line = base64
      ? `$e.Substring($i*76,[Math]::Min(76,$e.Length-$i*76))`
      : `$L[$i].TrimEnd([char]13)`;
    const limit = lineCount === undefined ? "$n" : `[Math]::Min($n,${first + lineCount})`;
    return (
      `& { $ErrorActionPreference='Stop'; $a=[System.Security.Cryptography.SHA256]::Create(); ` +
      `function jkh([string]$t) { -join($a.ComputeHash([Text.Encoding]::UTF8.GetBytes($t))[0..3] | ForEach-Object { $_.ToString('x2') }) }; ` +
      `$b=[IO.File]::ReadAllBytes(${psPath(sourcePath)}); ${split}` +
      `$o=New-Object 'Collections.Generic.List[string]'; $m=${limit}; ` +
      `for ($i=${first}; $i -lt $m; $i++) { $x=${line}; $o.Add($x); "JK|$($i+1)|$(jkh $x)|$x" }; ` +
      `"JK|END|$($o.Count)|$(jkh ($o -join [string][char]10))" }`
    );
  }

  const split = base64
    ? `e=base64.b64encode(d);L=[e[i:i+76] for i in range(0,len(e),76)]`
    : `t=d.decode("utf-8","replace").split("\\n");t=t[:-1] if t[-1]=="" else t;L=[x.rstrip("\\r").encode() for x in t]`;
  const slice = `[${first}:${lineCount === undefined ? "" : first + lineCount}]`;
  // Bytes go straight to stdout.buffer so the output does not depend on the target's locale.
  const code =
    `import sys,hashlib,base64;H=lambda b:hashlib.sha256(b).hexdigest()[:8].encode();` +
    `d=open(sys.argv[1],"rb").read();${split};L=L${slice};` +
    `sys.stdout.buffer.write(b"".join(b"JK|%d|%s|%s\\n"%(i,H(x),x) for i,x in enumerate(L,${startLine}))` +
    `+b"JK|END|%d|%s\\n"%(len(L),H(b"\\n".join(L))))`;
  return `python3 -I -c '${code}' ${shPath(sourcePath, os)}`;
}

export interface PullTextInvalidLine {
  raw: string;
  lineNo?: number;
  expectedHash?: string;
  actualHash?: string;
  reason: string;
}

export interface PullTextResult {
  ok: boolean;
  lines: Record<number, string>;
  /** Damaged captures that no valid capture of the same line supersedes. */
  invalidLines: PullTextInvalidLine[];
  /** Every expected line without valid content, whether absent or damaged: the lines to pull again. */
  missingLines: number[];
  totalExpected?: number;
  endHashExpected?: string;
  endHashActual?: string;
  endHashMatched?: boolean;
  /** Valid lines joined with "\n"; with `base64`, the joined base64 text ready for decoding. */
  reconstructed: string;
}

/**
 * Verify text captured from the output of buildPullTextCommand. Overlapping captures may simply be
 * concatenated. Pass `startLine` for ranged pulls: without it, lines lost at the edge of a range
 * cannot always be numbered correctly (the result is still not ok).
 */
export function verifyPullText(
  capturedText: string,
  opts: { expectedTotalLines?: number; base64?: boolean; startLine?: number } = {},
): PullTextResult {
  const valid = new Map<number, string>();
  let invalid: PullTextInvalidLine[] = [];
  const ends: Array<{ raw: string; total: number; hash: string }> = [];

  for (const rawLine of capturedText.split(/\r?\n/)) {
    const raw = rawLine.trimStart();
    if (!raw.startsWith("JK|")) continue;
    const end = /^JK\|END\|(\d+)\|([0-9a-f]{8})\s*$/.exec(raw);
    if (end) {
      ends.push({ raw, total: Number(end[1]), hash: end[2] });
      continue;
    }
    const m = /^JK\|([1-9]\d*)\|([^|]*)\|(.*)$/s.exec(raw);
    if (!m) {
      invalid.push({ raw, reason: "malformed line" });
      continue;
    }
    const lineNo = Number(m[1]);
    const expectedHash = m[2];
    const content = m[3];
    const actualHash = sha256Prefix8(content);
    if (actualHash !== expectedHash) {
      invalid.push({ raw, lineNo, expectedHash, actualHash, reason: "hash mismatch" });
    } else if (valid.has(lineNo) && valid.get(lineNo) !== content) {
      invalid.push({ raw, lineNo, expectedHash, actualHash, reason: "conflicts with another valid capture" });
    } else {
      valid.set(lineNo, content);
    }
  }
  invalid = invalid.filter((i) => i.lineNo === undefined || i.reason !== "hash mismatch" || !valid.has(i.lineNo));

  const totalExpected = opts.expectedTotalLines ?? ends[ends.length - 1]?.total;
  const seen = [...valid.keys()].sort((a, b) => a - b);
  let start = opts.startLine ?? 1;
  if (opts.startLine === undefined && totalExpected !== undefined && seen.length > 0) {
    // Numbers beyond the count mean a ranged pull; a lone misread number must not shift the range.
    const inRange = seen.filter((n) => n <= totalExpected).length;
    if (inRange < seen.length - inRange || seen[seen.length - 1] - seen[0] + 1 === totalExpected) start = seen[0];
  }

  const missingLines: number[] = [];
  if (totalExpected !== undefined) {
    const last = start + totalExpected - 1;
    for (const n of seen) {
      if (n >= start && n <= last) continue;
      invalid.push({ raw: `JK|${n}|${sha256Prefix8(valid.get(n)!)}|${valid.get(n)!}`, lineNo: n, reason: "line number out of range" });
      valid.delete(n);
    }
    for (let n = start; n <= last; n++) if (!valid.has(n)) missingLines.push(n);
  } else if (seen.length > 0) {
    for (let n = start; n < seen[seen.length - 1]; n++) if (!valid.has(n)) missingLines.push(n);
  }

  const ordered = [...valid.entries()].sort((a, b) => a[0] - b[0]);
  const text = ordered.map(([, content]) => content).join("\n");
  const endHashActual = sha256Prefix8(text);
  const end = ends.find((e) => e.hash === endHashActual && e.total === totalExpected) ?? ends[ends.length - 1];
  const endHashMatched = end ? end.hash === endHashActual : undefined;

  let ok = totalExpected !== undefined && missingLines.length === 0;
  if (end) {
    if (end.total !== totalExpected) {
      invalid.push({ raw: end.raw, reason: `END reports ${end.total} lines, expected ${totalExpected}` });
      ok = false;
    }
    // A matching whole-text hash proves the content, whatever stray JK| fragments were captured.
    ok &&= endHashMatched === true;
  } else {
    ok &&= invalid.length === 0;
  }

  let reconstructed = text;
  if (opts.base64) {
    reconstructed = ordered.map(([, content]) => content).join("");
    if (reconstructed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(reconstructed)) {
      invalid.push({ raw: "", reason: "reconstructed text is not valid base64" });
      ok = false;
    }
  }

  return {
    ok,
    lines: Object.fromEntries(ordered),
    invalidLines: invalid,
    missingLines,
    totalExpected,
    endHashExpected: end?.hash,
    endHashActual: end ? endHashActual : undefined,
    endHashMatched,
    reconstructed,
  };
}
