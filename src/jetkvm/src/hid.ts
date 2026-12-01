export const HIDRPC_HANDSHAKE = 0x01;
export const HIDRPC_KEYBOARD_REPORT = 0x02;
export const HIDRPC_POINTER_REPORT = 0x03;
export const HIDRPC_KEYBOARD_MACRO = 0x07;
export const HIDRPC_CANCEL_MACRO = 0x08;
export const HIDRPC_MACRO_STATE = 0x34;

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
  shift: MOD_LSHIFT,
  lshift: MOD_LSHIFT,
  alt: MOD_LALT,
  lalt: MOD_LALT,
  option: MOD_LALT,
  win: MOD_LMETA,
  super: MOD_LMETA,
  meta: MOD_LMETA,
  cmd: MOD_LMETA,
  command: MOD_LMETA,
  lwin: MOD_LMETA,
  lmeta: MOD_LMETA,
  rctrl: MOD_RCTRL,
  rshift: MOD_RSHIFT,
  ralt: MOD_RALT,
  altgr: MOD_RALT,
  rwin: MOD_RMETA,
  rmeta: MOD_RMETA,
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
};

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

export function textToMacroSteps(text: string, layout: LayoutName, delayMs = 20): MacroStep[] {
  const steps: MacroStep[] = [];
  const holdMs = Math.max(10, Math.min(delayMs, 50));
  for (const ch of text) {
    if (ch === "\r") continue;
    const stroke = getCharStroke(ch, layout);
    if (!stroke) {
      throw new Error(`Character ${JSON.stringify(ch)} is not supported in keyboard layout ${layout}`);
    }
    steps.push({ modifier: stroke.modifier, keys: [stroke.key], delayMs: holdMs });
    steps.push({ modifier: 0, keys: [], delayMs });
  }
  return steps;
}

export function parseKeyCombo(combo: string, layout: LayoutName): { modifier: number; keys: number[] } {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < combo.length; i++) {
    if (combo[i] === "+" && current.length > 0) {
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
    if (lower in MODIFIER_NAMES) {
      modifier |= MODIFIER_NAMES[lower];
      continue;
    }
    if (lower in NAMED_KEYS) {
      keys.push(NAMED_KEYS[lower]);
      continue;
    }
    if ([...raw].length === 1) {
      const stroke = getCharStroke(raw, layout);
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

export function combosToMacroSteps(combos: string[], layout: LayoutName, holdMs = 50): MacroStep[] {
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

export function encodeMacroReport(steps: MacroStep[], isPaste: boolean): Buffer {
  if (steps.length > MAX_MACRO_STEPS) {
    throw new Error(`Macro chunk exceeds ${MAX_MACRO_STEPS} steps`);
  }
  // [type=0x07, isPaste u8, stepCount u32be, ...steps(9 bytes each)]
  const buf = Buffer.alloc(1 + 1 + 4 + steps.length * 9);
  buf[0] = HIDRPC_KEYBOARD_MACRO;
  buf[1] = isPaste ? 1 : 0;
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

export function mouseButtonMask(button: string): number {
  switch (button.toLowerCase()) {
    case "left":
      return 1;
    case "right":
      return 2;
    case "middle":
      return 4;
    default:
      throw new Error(`Unknown mouse button "${button}" (use left, right, or middle)`);
  }
}
