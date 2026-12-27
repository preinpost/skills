export const HIDRPC_HANDSHAKE = 0x01;
export const HIDRPC_KEYBOARD_REPORT = 0x02;
export const HIDRPC_POINTER_REPORT = 0x03;
export const HIDRPC_WHEEL_REPORT = 0x04;
export const HIDRPC_KEYPRESS_REPORT = 0x05;
export const HIDRPC_MOUSE_REPORT = 0x06;
export const HIDRPC_KEYBOARD_MACRO = 0x07;
export const HIDRPC_CANCEL_MACRO = 0x08;
export const HIDRPC_TYPE_TEXT = 0x0a;
export const HIDRPC_KEYBOARD_LED_STATE = 0x32;
export const HIDRPC_KEYDOWN_STATE = 0x33;
export const HIDRPC_KEYBOARD_MACRO_STATE = 0x34;
/** Older name of HIDRPC_KEYBOARD_MACRO_STATE. */
export const HIDRPC_MACRO_STATE = HIDRPC_KEYBOARD_MACRO_STATE;

export const TYPE_TEXT_FLAG_PASTE = 0x01;
export const TYPE_TEXT_FLAG_FIRST = 0x02;
export const TYPE_TEXT_FLAG_LAST = 0x04;

/** The Mini holds one paste run in a single 64 KiB PSRAM buffer. */
export const MINI_MAX_PASTE_BYTES = 64 * 1024;
export const DEFAULT_TYPE_TEXT_CHUNK_BYTES = 12 * 1024;
const DEFAULT_TYPE_TEXT_RUN_BYTES = 60 * 1024;
/** Text sent without the PASTE flag goes through a 4 KiB ring on the Mini; a larger message is dropped. */
const MINI_TYPE_TEXT_RING_BYTES = 4096;

export const MOD_LCTRL = 0x01;
export const MOD_LSHIFT = 0x02;
export const MOD_LALT = 0x04;
export const MOD_LMETA = 0x08;
export const MOD_RCTRL = 0x10;
export const MOD_RSHIFT = 0x20;
export const MOD_RALT = 0x40;
export const MOD_RMETA = 0x80;

export const MAX_MACRO_STEPS = 128;

export interface MacroStep {
  modifier: number;
  keys: number[];
  delayMs: number;
}

export interface KeyStroke {
  modifier: number;
  key: number;
}

export type LayoutName = "en-US" | "en-UK";

/** One stroke of a firmware layout's `chars` entry. Firmware sends `{ key: "KeyQ", modifiers: ["AltRight"] }`. */
export interface FirmwareCharStep {
  /** Physical key name such as "KeyA" or "Digit1". */
  key?: string;
  /** USB HID usage ID, as an alternative to `key`. */
  keyCode?: number;
  /** HID modifier bitmask. */
  modifier?: number;
  /** Modifier names such as "ShiftLeft" or "AltRight". */
  modifiers?: string[];
  shift?: boolean;
  altRight?: boolean;
  altGr?: boolean;
}

/** Characters mapped to the strokes that type them (more than one stroke when a dead key is involved). */
export interface DynamicKeymap {
  name: string;
  chars: Map<string, KeyStroke[]>;
}

export function normalizeLayout(raw?: string): LayoutName {
  if (!raw) return "en-US";
  const v = raw.trim().toLowerCase();
  if (v === "en-uk" || v === "en-gb" || v === "uk" || v === "gb") return "en-UK";
  if (v === "en-us" || v === "us") return "en-US";
  throw new Error(`Unsupported keyboard layout "${raw}" (supported: en-US, en-UK)`);
}

const MODIFIER_NAMES: Record<string, number> = {
  ctrl: MOD_LCTRL,
  control: MOD_LCTRL,
  lctrl: MOD_LCTRL,
  leftctrl: MOD_LCTRL,
  ctrlleft: MOD_LCTRL,
  leftcontrol: MOD_LCTRL,
  controlleft: MOD_LCTRL,
  shift: MOD_LSHIFT,
  lshift: MOD_LSHIFT,
  leftshift: MOD_LSHIFT,
  shiftleft: MOD_LSHIFT,
  alt: MOD_LALT,
  lalt: MOD_LALT,
  leftalt: MOD_LALT,
  altleft: MOD_LALT,
  option: MOD_LALT,
  win: MOD_LMETA,
  super: MOD_LMETA,
  meta: MOD_LMETA,
  cmd: MOD_LMETA,
  command: MOD_LMETA,
  lwin: MOD_LMETA,
  lmeta: MOD_LMETA,
  leftmeta: MOD_LMETA,
  metaleft: MOD_LMETA,
  leftwin: MOD_LMETA,
  rctrl: MOD_RCTRL,
  rightctrl: MOD_RCTRL,
  ctrlright: MOD_RCTRL,
  rightcontrol: MOD_RCTRL,
  controlright: MOD_RCTRL,
  rshift: MOD_RSHIFT,
  rightshift: MOD_RSHIFT,
  shiftright: MOD_RSHIFT,
  ralt: MOD_RALT,
  rightalt: MOD_RALT,
  altright: MOD_RALT,
  altgr: MOD_RALT,
  rwin: MOD_RMETA,
  rmeta: MOD_RMETA,
  rightmeta: MOD_RMETA,
  metaright: MOD_RMETA,
  rightwin: MOD_RMETA,
};

const NAMED_KEYS: Record<string, number> = {
  enter: 0x28,
  return: 0x28,
  esc: 0x29,
  escape: 0x29,
  backspace: 0x2a,
  bs: 0x2a,
  tab: 0x2b,
  space: 0x2c,
  capslock: 0x39,
  f1: 0x3a,
  f2: 0x3b,
  f3: 0x3c,
  f4: 0x3d,
  f5: 0x3e,
  f6: 0x3f,
  f7: 0x40,
  f8: 0x41,
  f9: 0x42,
  f10: 0x43,
  f11: 0x44,
  f12: 0x45,
  printscreen: 0x46,
  prtsc: 0x46,
  scrolllock: 0x47,
  pause: 0x48,
  insert: 0x49,
  ins: 0x49,
  home: 0x4a,
  pageup: 0x4b,
  pgup: 0x4b,
  delete: 0x4c,
  del: 0x4c,
  end: 0x4d,
  pagedown: 0x4e,
  pgdn: 0x4e,
  right: 0x4f,
  left: 0x50,
  down: 0x51,
  up: 0x52,
  numlock: 0x53,
  "kp/": 0x54,
  "kp*": 0x55,
  "kp-": 0x56,
  "kp+": 0x57,
  kpenter: 0x58,
  kp1: 0x59,
  kp2: 0x5a,
  kp3: 0x5b,
  kp4: 0x5c,
  kp5: 0x5d,
  kp6: 0x5e,
  kp7: 0x5f,
  kp8: 0x60,
  kp9: 0x61,
  kp0: 0x62,
  "kp.": 0x63,
  menu: 0x65,
  contextmenu: 0x65,
  power: 0x66,
  f13: 0x68,
  f14: 0x69,
  f15: 0x6a,
  f16: 0x6b,
  f17: 0x6c,
  f18: 0x6d,
  f19: 0x6e,
  f20: 0x6f,
  f21: 0x70,
  f22: 0x71,
  f23: 0x72,
  f24: 0x73,
  mute: 0x7f,
  volumeup: 0x80,
  volup: 0x80,
  volumedown: 0x81,
  voldown: 0x81,
  katakanahiragana: 0x88,
  yen: 0x89,
  henkan: 0x8a,
  muhenkan: 0x8b,
  hangeul: 0x90,
  hangul: 0x90,
  lang1: 0x90,
  hanja: 0x91,
  lang2: 0x91,
  zenkakuhankaku: 0x94,
};

/** Physical key names (lowercased) used by firmware layouts, in addition to NAMED_KEYS. */
const PHYSICAL_KEYS: Map<string, number> = (() => {
  const m = new Map<string, number>([
    ["minus", 0x2d],
    ["equal", 0x2e],
    ["bracketleft", 0x2f],
    ["bracketright", 0x30],
    ["backslash", 0x31],
    ["hashtilde", 0x32],
    ["semicolon", 0x33],
    ["quote", 0x34],
    ["backquote", 0x35],
    ["grave", 0x35],
    ["comma", 0x36],
    ["period", 0x37],
    ["slash", 0x38],
    ["intlbackslash", 0x64],
    ["keyro", 0x87],
    ["intlro", 0x87],
    ["intlyen", 0x89],
  ]);
  for (let i = 0; i < 26; i++) {
    m.set(`key${String.fromCharCode(97 + i)}`, 0x04 + i);
  }
  for (let i = 0; i < 10; i++) {
    m.set(`digit${i}`, i === 0 ? 0x27 : 0x1d + i);
  }
  return m;
})();

function buildBaseCharMap(): Map<string, KeyStroke> {
  const m = new Map<string, KeyStroke>();
  for (let i = 0; i < 26; i++) {
    const code = 0x04 + i;
    m.set(String.fromCharCode(97 + i), { modifier: 0, key: code });
    m.set(String.fromCharCode(65 + i), { modifier: MOD_LSHIFT, key: code });
  }
  const digits = "1234567890";
  const shiftedUS = "!@#$%^&*()";
  for (let i = 0; i < 10; i++) {
    const code = i === 9 ? 0x27 : 0x1e + i;
    m.set(digits[i], { modifier: 0, key: code });
    m.set(shiftedUS[i], { modifier: MOD_LSHIFT, key: code });
  }
  const pairs: Array<[string, string, number]> = [
    ["-", "_", 0x2d],
    ["=", "+", 0x2e],
    ["[", "{", 0x2f],
    ["]", "}", 0x30],
    ["\\", "|", 0x31],
    [";", ":", 0x33],
    ["'", '"', 0x34],
    ["`", "~", 0x35],
    [",", "<", 0x36],
    [".", ">", 0x37],
    ["/", "?", 0x38],
  ];
  for (const [plain, shifted, code] of pairs) {
    m.set(plain, { modifier: 0, key: code });
    m.set(shifted, { modifier: MOD_LSHIFT, key: code });
  }
  m.set(" ", { modifier: 0, key: 0x2c });
  m.set("\n", { modifier: 0, key: 0x28 });
  m.set("\t", { modifier: 0, key: 0x2b });
  return m;
}

const US_MAP = buildBaseCharMap();

const UK_MAP = (() => {
  const m = new Map(US_MAP);
  m.set('"', { modifier: MOD_LSHIFT, key: 0x1f });
  m.set("£", { modifier: MOD_LSHIFT, key: 0x20 });
  m.set("€", { modifier: MOD_RALT, key: 0x21 });
  m.set("@", { modifier: MOD_LSHIFT, key: 0x34 });
  m.set("#", { modifier: 0, key: 0x31 });
  m.set("~", { modifier: MOD_LSHIFT, key: 0x31 });
  m.set("¬", { modifier: MOD_LSHIFT, key: 0x35 });
  m.set("\\", { modifier: 0, key: 0x64 });
  m.set("|", { modifier: MOD_LSHIFT, key: 0x64 });
  return m;
})();

export function getCharStroke(ch: string, layout: LayoutName): KeyStroke | undefined {
  return (layout === "en-UK" ? UK_MAP : US_MAP).get(ch);
}

/** Expand \n, \t, \\ when -e is passed (leaves other backslashes untouched, e.g. C:\Users). */
export function expandEscapes(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "\\" && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === "n") {
        out += "\n";
        i++;
        continue;
      }
      if (next === "t") {
        out += "\t";
        i++;
        continue;
      }
      if (next === "\\") {
        out += "\\";
        i++;
        continue;
      }
    }
    out += input[i];
  }
  return out;
}

function isUsageId(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 0xff;
}

function resolvePhysicalKey(key: unknown): number | undefined {
  if (isUsageId(key)) return key;
  if (typeof key !== "string") return undefined;
  const lower = key.trim().toLowerCase();
  if (/^0x[0-9a-f]{1,2}$/.test(lower)) {
    const code = parseInt(lower, 16);
    return isUsageId(code) ? code : undefined;
  }
  const physical = PHYSICAL_KEYS.get(lower);
  if (physical !== undefined) return physical;
  if (Object.hasOwn(NAMED_KEYS, lower)) return NAMED_KEYS[lower];
  // A bare unshifted US character names its key.
  const stroke = US_MAP.get(lower);
  return stroke?.modifier === 0 ? stroke.key : undefined;
}

function parseFirmwareStroke(raw: unknown): KeyStroke | undefined {
  if (typeof raw === "string" || typeof raw === "number") {
    const key = resolvePhysicalKey(raw);
    return key === undefined ? undefined : { modifier: 0, key };
  }
  if (typeof raw !== "object" || raw === null) return undefined;

  const step = raw as FirmwareCharStep;
  const key = resolvePhysicalKey(step.keyCode ?? step.key);
  if (key === undefined) return undefined;

  let modifier = 0;
  if (step.modifier !== undefined) {
    if (!Number.isInteger(step.modifier) || step.modifier < 0 || step.modifier > 0xff) return undefined;
    modifier = step.modifier;
  }
  if (step.modifiers !== undefined && step.modifiers !== null) {
    if (!Array.isArray(step.modifiers)) return undefined;
    for (const name of step.modifiers as unknown[]) {
      const lower = typeof name === "string" ? name.trim().toLowerCase() : "";
      if (!Object.hasOwn(MODIFIER_NAMES, lower)) return undefined;
      modifier |= MODIFIER_NAMES[lower];
    }
  }
  if (step.shift) modifier |= MOD_LSHIFT;
  if (step.altRight || step.altGr) modifier |= MOD_RALT;
  return { modifier, key };
}

/**
 * Build a keymap from the result of the `getKeyboardLayoutData` RPC. A character with any stroke that
 * cannot be understood is left out as a whole, so typing it fails with an error instead of typing something else.
 */
export function buildDynamicKeymapFromLayoutData(name: string, layoutData: unknown): DynamicKeymap {
  const rawChars =
    typeof layoutData === "object" && layoutData !== null ? (layoutData as { chars?: unknown }).chars : undefined;
  if (typeof rawChars !== "object" || rawChars === null || Array.isArray(rawChars)) {
    throw new Error(`Keyboard layout data for ${name} has no "chars" map`);
  }

  const chars = new Map<string, KeyStroke[]>();
  for (const [ch, value] of rawChars instanceof Map ? rawChars : Object.entries(rawChars)) {
    if (typeof ch !== "string") continue;
    const strokes: KeyStroke[] = [];
    const rawStrokes: unknown[] = Array.isArray(value) ? value : [value];
    for (const raw of rawStrokes) {
      const stroke = parseFirmwareStroke(raw);
      if (!stroke) break;
      strokes.push(stroke);
    }
    if (strokes.length > 0 && strokes.length === rawStrokes.length) {
      chars.set(ch, strokes);
    }
  }
  if (chars.size === 0) {
    throw new Error(`Keyboard layout data for ${name} has no usable characters`);
  }
  for (const ch of ["\n", "\t"]) {
    if (!chars.has(ch)) chars.set(ch, [US_MAP.get(ch)!]);
  }
  return { name, chars };
}

function resolveHoldMs(delayMs: number, holdMs: number | undefined): number {
  if (holdMs === undefined) return Math.max(10, Math.min(delayMs, 50));
  if (!Number.isFinite(holdMs)) throw new RangeError(`Invalid holdMs ${holdMs}`);
  return Math.max(1, Math.min(2000, Math.round(holdMs)));
}

/** `opts.holdMs` (1..2000) sets how long each key stays down; without it the hold follows `delayMs` (10..50). */
export function textToMacroSteps(
  text: string,
  layout: LayoutName | DynamicKeymap,
  delayMs = 20,
  opts?: { holdMs?: number },
): MacroStep[] {
  const steps: MacroStep[] = [];
  const holdMs = resolveHoldMs(delayMs, opts?.holdMs);
  // Firmware layouts list composed characters only.
  for (const ch of typeof layout === "string" ? text : text.normalize("NFC")) {
    if (ch === "\r") continue;
    let strokes: KeyStroke[] | undefined;
    if (typeof layout === "string") {
      const stroke = getCharStroke(ch, layout);
      strokes = stroke && [stroke];
    } else {
      strokes = layout.chars.get(ch);
    }
    if (!strokes) {
      const name = typeof layout === "string" ? layout : layout.name;
      throw new Error(`Character ${JSON.stringify(ch)} is not supported in keyboard layout ${name}`);
    }
    for (const stroke of strokes) {
      steps.push({ modifier: stroke.modifier, keys: [stroke.key], delayMs: holdMs });
      steps.push({ modifier: 0, keys: [], delayMs });
    }
  }
  return steps;
}

/** Parse e.g. "Ctrl+Alt+Delete". A combo of modifiers alone (e.g. "RightAlt") gives an empty `keys`. */
export function parseKeyCombo(
  combo: string,
  layout: LayoutName | DynamicKeymap = "en-US",
): { modifier: number; keys: number[] } {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < combo.length; i++) {
    // The "+" of the keypad key is not a separator.
    if (current === "" && /^kp\+(\+|$)/i.test(combo.slice(i))) {
      parts.push(combo.slice(i, i + 3));
      i += 3;
    } else if (combo[i] === "+" && current.length > 0) {
      parts.push(current);
      current = "";
    } else {
      current += combo[i];
    }
  }
  if (current.length > 0) parts.push(current);
  if (parts.length === 0) {
    throw new Error(`Empty key combo`);
  }

  let modifier = 0;
  const keys: number[] = [];

  for (const raw of parts) {
    const lower = raw.toLowerCase();
    if (Object.hasOwn(MODIFIER_NAMES, lower)) {
      modifier |= MODIFIER_NAMES[lower];
      continue;
    }
    if (Object.hasOwn(NAMED_KEYS, lower)) {
      keys.push(NAMED_KEYS[lower]);
      continue;
    }
    if ([...raw].length === 1) {
      const strokes = typeof layout === "string" ? undefined : layout.chars.get(raw);
      // A dead-key sequence cannot be part of a combo.
      const stroke = typeof layout === "string" ? getCharStroke(raw, layout) : strokes?.length === 1 ? strokes[0] : undefined;
      if (!stroke) {
        throw new Error(`Unknown key "${raw}" in combo "${combo}"`);
      }
      // If user wrote e.g. ctrl+c or ctrl+C, only add shift if it's a shifted symbol or explicit uppercase without modifier confusion
      if (stroke.modifier && !(raw >= "A" && raw <= "Z" && modifier !== 0)) {
        modifier |= stroke.modifier;
      }
      keys.push(stroke.key);
      continue;
    }
    throw new Error(`Unknown key token "${raw}" in combo "${combo}"`);
  }

  if (keys.length > 6) {
    throw new Error(`USB HID supports at most 6 simultaneous keys (got ${keys.length} in "${combo}")`);
  }
  return { modifier, keys };
}

export function combosToMacroSteps(combos: string[], layout: LayoutName | DynamicKeymap, holdMs = 50): MacroStep[] {
  const steps: MacroStep[] = [];
  for (const combo of combos) {
    const { modifier, keys } = parseKeyCombo(combo, layout);
    steps.push({ modifier, keys, delayMs: holdMs });
    steps.push({ modifier: 0, keys: [], delayMs: 30 });
  }
  return steps;
}

export function encodeHandshake(): Buffer {
  return Buffer.from([HIDRPC_HANDSHAKE, 0x01]);
}

export function encodeKeyboardReport(modifier: number, keys: number[]): Buffer {
  const buf = Buffer.alloc(8);
  buf[0] = HIDRPC_KEYBOARD_REPORT;
  buf[1] = modifier & 0xff;
  for (let i = 0; i < 6; i++) {
    buf[2 + i] = (keys[i] ?? 0) & 0xff;
  }
  return buf;
}

/** Byte 1 is the run ID that the device echoes in its macro state (0x34); a boolean gives run 1 or 0. */
export function encodeMacroReport(steps: MacroStep[], runOrPaste: number | boolean = 1): Buffer {
  if (steps.length > MAX_MACRO_STEPS) {
    throw new Error(`Macro chunk exceeds ${MAX_MACRO_STEPS} steps`);
  }
  // [type=0x07, run u8, stepCount u32be, ...steps(9 bytes each)]
  const buf = Buffer.alloc(1 + 1 + 4 + steps.length * 9);
  buf[0] = HIDRPC_KEYBOARD_MACRO;
  buf[1] = Number(runOrPaste) & 0xff;
  buf.writeUInt32BE(steps.length, 2);
  let off = 6;
  for (const step of steps) {
    buf[off] = step.modifier & 0xff;
    for (let i = 0; i < 6; i++) {
      buf[off + 1 + i] = (step.keys[i] ?? 0) & 0xff;
    }
    buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(step.delayMs))), off + 7);
    off += 9;
  }
  return buf;
}

export function encodePointerReport(xAbs: number, yAbs: number, buttons: number): Buffer {
  const clamp = (v: number) => Math.max(0, Math.min(32767, Math.round(v)));
  const buf = Buffer.alloc(1 + 4 + 4 + 1);
  buf[0] = HIDRPC_POINTER_REPORT;
  buf.writeInt32BE(clamp(xAbs), 1);
  buf.writeInt32BE(clamp(yAbs), 5);
  buf[9] = buttons & 0xff;
  return buf;
}

function toInt8Byte(v: number): number {
  return Math.max(-127, Math.min(127, Math.round(v))) & 0xff;
}

export function encodeCancelMacroReport(): Buffer {
  return Buffer.from([HIDRPC_CANCEL_MACRO]);
}

/** `deltaX` is horizontal scroll (AC Pan). */
export function encodeWheelReport(deltaY: number, deltaX = 0): Buffer {
  return Buffer.from([HIDRPC_WHEEL_REPORT, toInt8Byte(deltaY), toInt8Byte(deltaX)]);
}

export function encodeRelativeMouseReport(dx: number, dy: number, buttons = 0): Buffer {
  return Buffer.from([HIDRPC_MOUSE_REPORT, toInt8Byte(dx), toInt8Byte(dy), buttons & 0xff]);
}

/** Split text into pieces of at most `maxBytes` UTF-8 bytes without cutting a code point. */
export function splitUtf8ByByteLimit(text: string, maxBytes: number): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`Invalid byte limit ${maxBytes}`);
  }
  const pieces: string[] = [];
  let start = 0;
  let pos = 0;
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (size > maxBytes) {
      throw new RangeError(`Character ${JSON.stringify(ch)} needs ${size} bytes (limit ${maxBytes})`);
    }
    if (bytes + size > maxBytes) {
      pieces.push(text.slice(start, pos));
      start = pos;
      bytes = 0;
    }
    bytes += size;
    pos += ch.length;
  }
  if (pos > start) pieces.push(text.slice(start, pos));
  return pieces;
}

/**
 * Encode text as TypeText (0x0A) messages, which the device types with its own layout.
 *
 * Text longer than one device paste buffer becomes several runs. A new run replaces the one being typed, so
 * wait for the "stopped" macro state (0x34) of a run before sending the next. Line breaks and composition are
 * normalized (LF, NFC) as the device does, so a run boundary cannot split a CR LF or a combining sequence
 * that has a composed form.
 */
export function encodeTypeTextMessages(
  text: string,
  opts: { paste?: boolean; run?: number; delayMs?: number; maxChunkBytes?: number; maxRunBytes?: number } = {},
): Array<{ run: number; payloads: Buffer[] }> {
  const paste = opts.paste ?? true;
  const delayMs = opts.delayMs ?? 20;
  const firstRun = opts.run ?? 1;
  if (!Number.isInteger(firstRun)) throw new RangeError(`Invalid run ID ${firstRun}`);
  if (!Number.isFinite(delayMs)) throw new RangeError(`Invalid delayMs ${delayMs}`);
  const maxChunkBytes = opts.maxChunkBytes ?? (paste ? DEFAULT_TYPE_TEXT_CHUNK_BYTES : MINI_TYPE_TEXT_RING_BYTES);
  const maxRunBytes = opts.maxRunBytes ?? DEFAULT_TYPE_TEXT_RUN_BYTES;
  const delay = Math.max(0, Math.min(0xffff, Math.round(delayMs)));

  const normalized = text.replace(/\r\n?/g, "\n").normalize("NFC");
  return splitUtf8ByByteLimit(normalized, maxRunBytes).map((runText, runIndex) => {
    // Run IDs stay in 1..255.
    const run = ((((firstRun - 1 + runIndex) % 255) + 255) % 255) + 1;
    const chunks = splitUtf8ByByteLimit(runText, maxChunkBytes);
    const payloads = chunks.map((chunk, i) => {
      let flags = paste ? TYPE_TEXT_FLAG_PASTE : 0;
      if (i === 0) flags |= TYPE_TEXT_FLAG_FIRST;
      if (i === chunks.length - 1) flags |= TYPE_TEXT_FLAG_LAST;
      const header = Buffer.from([HIDRPC_TYPE_TEXT, flags, run, delay >> 8, delay & 0xff]);
      return Buffer.concat([header, Buffer.from(chunk, "utf8")]);
    });
    return { run, payloads };
  });
}

export interface KeyboardLedState {
  raw: number;
  numLock: boolean;
  capsLock: boolean;
  scrollLock: boolean;
  compose: boolean;
  kana: boolean;
  shift: boolean;
}

export function decodeKeyboardLedState(buf: Buffer): KeyboardLedState | null {
  if (buf.length < 2 || buf[0] !== HIDRPC_KEYBOARD_LED_STATE) return null;
  const raw = buf[1];
  return {
    raw,
    numLock: (raw & 0x01) !== 0,
    capsLock: (raw & 0x02) !== 0,
    scrollLock: (raw & 0x04) !== 0,
    compose: (raw & 0x08) !== 0,
    kana: (raw & 0x10) !== 0,
    shift: (raw & 0x40) !== 0,
  };
}

export function decodeMacroState(buf: Buffer): { running: boolean; run: number } | null {
  if (buf.length < 3 || buf[0] !== HIDRPC_KEYBOARD_MACRO_STATE) return null;
  return { running: buf[1] === 1, run: buf[2] };
}

export function mouseButtonMask(button: string): number {
  switch (button.trim().toLowerCase()) {
    case "none":
    case "release":
      return 0;
    case "left":
    case "l":
    case "1":
      return 1;
    case "right":
    case "r":
    case "2":
      return 2;
    case "middle":
    case "m":
    case "3":
      return 4;
    case "back":
    case "x1":
    case "4":
      return 8;
    case "forward":
    case "x2":
    case "5":
      return 16;
    default:
      throw new Error(`Unknown mouse button "${button}" (use left, right, middle, back, forward, or none)`);
  }
}
