import { createHash } from "node:crypto";

export type TargetOs = "linux" | "macos" | "windows";

export function normalizeTargetOs(raw?: string): TargetOs {
  switch (raw?.trim().toLowerCase()) {
    case "win":
    case "windows":
      return "windows";
    case "mac":
    case "macos":
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    default:
      throw new Error(`Unsupported target OS ${JSON.stringify(raw ?? "")} (supported: windows, macos, linux)`);
  }
}

export interface HangulTogglePreset {
  os: TargetOs;
  primary: string;
  alternatives: string[];
  note: string;
}

export function getHangulTogglePreset(os: TargetOs): HangulTogglePreset {
  switch (os) {
    case "windows":
      return {
        os,
        primary: "Hangeul",
        alternatives: ["RightAlt"],
        note: "Microsoft Korean IME; 101-key layouts use Right Alt as the Hangul key.",
      };
    case "macos":
      return {
        os,
        primary: "CapsLock",
        alternatives: ["Ctrl+Space"],
        note: "CapsLock works when 'Use Caps Lock to switch to and from ABC' is on; Ctrl+Space selects the previous input source.",
      };
    case "linux":
      return {
        os,
        primary: "Shift+Space",
        alternatives: ["Hangeul", "RightAlt"],
        note: "Depends on the IBus/Fcitx hangul engine configuration.",
      };
  }
}

export interface HangulSegment {
  kind: "hangul" | "ascii";
  text: string;
  keys: string;
}

// Unicode composition order for modern syllables.
const INITIAL_KEYS = "r R s e E f a q Q t T d w W c z x v g".split(" ");
const MEDIAL_KEYS = "k o i O j p u P h hk ho hl y n nj np nl b m ml l".split(" ");
const FINAL_KEYS = ["", ..."r R rt s sw sg e f fr fa fq ft fx fv fg a q qt t T d w c z x v g".split(" ")];

// U+3131..U+314E (consonants); U+314F..U+3163 (vowels) follow MEDIAL_KEYS order.
const COMPAT_CONSONANT_KEYS =
  "r R rt s sw sg e E f fr fa fq ft fx fv fg a q Q qt t T d w W c z x v g".split(" ");

function hangulKeys(cp: number): string | undefined {
  if (cp >= 0xac00 && cp <= 0xd7a3) {
    const i = cp - 0xac00;
    return INITIAL_KEYS[Math.floor(i / 588)] + MEDIAL_KEYS[Math.floor((i % 588) / 28)] + FINAL_KEYS[i % 28];
  }
  if (cp >= 0x3131 && cp <= 0x314e) return COMPAT_CONSONANT_KEYS[cp - 0x3131];
  if (cp >= 0x314f && cp <= 0x3163) return MEDIAL_KEYS[cp - 0x314f];
  return undefined;
}

/**
 * Convert text to the en-US QWERTY keystrokes that produce it on a standard 2-beolsik layout.
 * The caller toggles the IME between segments. Decomposed (NFD) Hangul, as found in macOS file
 * names, is composed first. Standalone jamo next to each other may be merged by the target IME.
 */
export function decomposeHangulToQwerty(text: string): { ascii: string; segments: HangulSegment[] } {
  const segments: HangulSegment[] = [];
  let ascii = "";
  const composed = text.replace(/[ᄀ-ᇿ가-힣]+/g, (s) => s.normalize("NFC"));
  for (const ch of composed) {
    const cp = ch.codePointAt(0)!;
    let kind: HangulSegment["kind"] = "hangul";
    let keys = hangulKeys(cp);
    if (keys === undefined && ((cp >= 0x20 && cp <= 0x7e) || ch === "\n" || ch === "\r" || ch === "\t")) {
      kind = "ascii";
      keys = ch;
    }
    if (keys === undefined) {
      const code = cp.toString(16).toUpperCase().padStart(4, "0");
      throw new Error(
        `Character ${JSON.stringify(ch)} (U+${code}) cannot be typed with 2-beolsik/ASCII keys; use the clipboard instead`,
      );
    }
    ascii += keys;
    const last = segments[segments.length - 1];
    if (last?.kind === kind) {
      last.text += ch;
      last.keys += keys;
    } else {
      segments.push({ kind, text: ch, keys });
    }
  }
  return { ascii, segments };
}

export interface ClipboardPlan {
  os: TargetOs;
  /** Run in order, in the same shell session (PowerShell on Windows). */
  commands: string[];
  pasteCombo: string;
  byteLength: number;
  sha256: string;
}

function posixClipboardCommand(os: "linux" | "macos", source: string): string {
  if (os === "macos") {
    // Without a UTF-8 locale pbcopy decodes stdin as a legacy encoding and garbles Hangul.
    return `printf '%s' ${source} | base64 -D | LC_ALL=en_US.UTF-8 pbcopy`;
  }
  // A tool may be installed but unusable (e.g. wl-copy under X11), so fall through on failure too.
  // The subshell keeps `exit` from closing the user's interactive shell.
  return (
    `( d() { printf '%s' ${source} | base64 -d; }; ` +
    `if command -v wl-copy >/dev/null 2>&1 && d | wl-copy --type text/plain >/dev/null; then exit 0; fi; ` +
    `if command -v xclip >/dev/null 2>&1 && d | xclip -selection clipboard >/dev/null; then exit 0; fi; ` +
    `if command -v xsel >/dev/null 2>&1 && d | xsel -b -i >/dev/null; then exit 0; fi; ` +
    `echo 'JK_CLIP_ERROR: no working clipboard tool (need wl-copy, xclip or xsel)' >&2; exit 1 )`
  );
}

function windowsClipboardCommand(source: string): string {
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${source})) | Set-Clipboard`;
}

export function buildClipboardPlan(text: string, os: TargetOs, opts: { chunkSize?: number } = {}): ClipboardPlan {
  const chunkSize = opts.chunkSize ?? 2048;
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`chunkSize must be a positive integer (got ${chunkSize})`);
  }
  const bytes = Buffer.from(text, "utf8");
  const b64 = bytes.toString("base64");
  const commands: string[] = [];

  if (b64.length <= chunkSize) {
    commands.push(os === "windows" ? windowsClipboardCommand(`'${b64}'`) : posixClipboardCommand(os, `'${b64}'`));
  } else {
    // Accumulate in a shell variable: nothing touches the target's disk and every line stays short.
    for (let i = 0; i < b64.length; i += chunkSize) {
      const part = b64.slice(i, i + chunkSize);
      if (os === "windows") commands.push(`$jkcb${i === 0 ? "" : "+"}='${part}'`);
      else commands.push(i === 0 ? `JK_CB='${part}'` : `JK_CB="$JK_CB"'${part}'`);
    }
    if (os === "windows") {
      commands.push(`${windowsClipboardCommand("$jkcb")}; Remove-Variable jkcb`);
    } else {
      commands.push(`${posixClipboardCommand(os, '"$JK_CB"')}; jk_rc=$?; unset JK_CB; ( exit $jk_rc )`);
    }
  }

  return {
    os,
    commands,
    pasteCombo: os === "macos" ? "Meta+v" : "Ctrl+v",
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}
