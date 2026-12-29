import { HangulSegment, buildClipboardPlan, decomposeHangulToQwerty, getHangulTogglePreset } from "./hangul.js";
import { MacroStep, combosToMacroSteps, expandEscapes, mouseButtonMask, normalizeLayout, textToMacroSteps } from "./hid.js";
import {
  CAPS_FLAGS,
  Globals,
  PointerAction,
  RpcCaller,
  UsageError,
  asUsage,
  assertTypable,
  capsPolicy,
  comboNeedsLayout,
  expectArgs,
  findProxy,
  guardCapsLock,
  note,
  openSession,
  parseArgs,
  parseIntArg,
  parseNumberArg,
  printJson,
  readTextInput,
  resolveLayout,
  resolveOs,
  resolveSpeed,
  resolveTarget,
  sleep,
  speedSteps,
  typeLine,
  withKvm,
} from "./cli-common.js";
import { RelativeMouseAction } from "./proxy.js";
import { VideoState } from "./session.js";
import { SpeedConfig } from "./transfer.js";

/** Input commands have always been silent on success; --json asks for a confirmation. */
function done(g: Globals): void {
  if (g.json) printJson({ ok: true });
}

export async function cmdType(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("type", args, {
    values: { delay: "d", layout: "l", speed: "", hold: "", protocol: "" },
    bools: { escapes: "e", enter: "", ...CAPS_FLAGS },
  });
  expectArgs(p, 1, 1, "type [-e] [--enter] [-d MS] [-l LAYOUT] [--speed safe|fast|turbo] 'text'");
  const speed = resolveSpeed(p);
  const delayMs = p.has("delay") ? parseNumberArg(p.str("delay")!, "--delay", 0, 65_535) : speed.delayMs;
  // Without --speed or --hold the hold time follows the delay, as it always has.
  const holdMs = p.int("hold", 1, 2000, p.has("speed") ? speed.holdMs : NaN);
  const holdOpts = Number.isNaN(holdMs) ? undefined : { holdMs };
  const typeText = p.oneOf("protocol", ["auto", "macro", "typetext"], "auto") === "typetext";
  const policy = capsPolicy(p, "warn");
  const layoutFlag = p.str("layout");
  const text = (p.has("escapes") ? expandEscapes(p.pos[0]) : p.pos[0]) + (p.has("enter") ? "\n" : "");
  if (typeText && (layoutFlag !== undefined || p.has("hold"))) {
    throw new UsageError("--protocol typetext uses the layout and key timing of the device; drop --layout and --hold");
  }
  if (layoutFlag !== undefined) asUsage(() => textToMacroSteps(text, normalizeLayout(layoutFlag), delayMs, holdOpts));

  await withKvm(g, async (kvm) => {
    if (text === "") return;
    if (typeText) {
      await guardCapsLock(kvm, policy);
      await kvm.typeText(text, delayMs);
      return;
    }
    const layout = await resolveLayout(g, kvm, layoutFlag);
    const steps = asUsage(() => textToMacroSteps(text, layout, delayMs, holdOpts));
    if (steps.length === 0) return;
    await guardCapsLock(kvm, policy);
    await kvm.macro(steps, true, "type");
  });
  done(g);
}

export async function cmdKey(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("key", args, { values: { hold: "", layout: "l" } });
  expectArgs(p, 1, Infinity, "key [--hold MS] [-l LAYOUT] combo...");
  const holdMs = p.has("hold") ? parseNumberArg(p.str("hold")!, "--hold", 0, 65_535) : 50;
  const layoutFlag = p.str("layout");
  if (layoutFlag !== undefined) asUsage(() => combosToMacroSteps(p.pos, normalizeLayout(layoutFlag), holdMs));
  const needsLayout = p.pos.some(comboNeedsLayout);
  // Combos of named keys can be checked without the device.
  const fixed = needsLayout ? undefined : asUsage(() => combosToMacroSteps(p.pos, "en-US", holdMs));

  await withKvm(g, async (kvm) => {
    const layout = fixed ? "en-US" : await resolveLayout(g, kvm, layoutFlag);
    const steps = fixed ?? asUsage(() => combosToMacroSteps(p.pos, layout, holdMs));
    await kvm.macro(steps, false, `key ${p.pos.join(" ")}`);
  });
  done(g);
}

/** Emergency stop. Without a proxy it does not wait for the device lock, which the running command holds. */
export async function cmdCancel(g: Globals, args: string[]): Promise<void> {
  expectArgs(parseArgs("cancel", args), 0, 0, "cancel");
  const target = resolveTarget(g);
  const proxy = await findProxy(g, target);
  if (proxy) {
    await proxy.cancelMacro();
  } else {
    const session = await openSession(g, target, { lockKey: `${target.lockKey}#cancel` });
    try {
      session.cancelMacro();
      await sleep(60);
    } finally {
      await session.close();
    }
  }
  printJson({ cancelled: true });
}

const PASTE_USAGE =
  "paste-utf8 ['text' | --file PATH | --stdin] [--os linux|macos|windows] [--paste] [--speed safe|fast|turbo] " +
  "[--chunk-size N] [--dry-run]";

export async function cmdPasteUtf8(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("paste-utf8", args, {
    values: { file: "", os: "", speed: "", "chunk-size": "", layout: "l" },
    bools: { stdin: "", paste: "", "dry-run": "", ...CAPS_FLAGS },
  });
  const speed = resolveSpeed(p);
  const policy = capsPolicy(p, "abort");
  const os = resolveOs(g, p.str("os"));
  const chunkSize = p.int("chunk-size", 1, 65_536);
  const { text } = await readTextInput(p, PASTE_USAGE);
  if (text === "") throw new UsageError("There is no text to paste");
  const plan = buildClipboardPlan(text, os, { chunkSize });
  if (p.has("dry-run")) {
    printJson({ dryRun: true, ...plan, paste: p.has("paste"), speed: speed.name }, true);
    return;
  }

  await withKvm(g, async (kvm) => {
    const layout = await resolveLayout(g, kvm, p.str("layout"));
    assertTypable(plan.commands, layout);
    await guardCapsLock(kvm, policy);
    for (const command of plan.commands) await typeLine(kvm, command, layout, speed, "paste-utf8");
    if (p.has("paste")) {
      await sleep(800); // Let the shell finish setting the clipboard.
      await kvm.macro(combosToMacroSteps([plan.pasteCombo], layout), false, "paste-utf8");
    }
  });
  const { byteLength, sha256, pasteCombo } = plan;
  printJson({ ok: true, os, commands: plan.commands.length, byteLength, sha256, pasteCombo, pasted: p.has("paste") });
}

type TypeKoAction = { toggle: string } | { keys: string };

/** Digits, spaces and most punctuation come out the same in both IME modes (the backquote does not). */
const isNeutral = (s: HangulSegment): boolean => s.kind === "ascii" && !/[A-Za-z`]/.test(s.text);

function planTypeKo(
  segments: HangulSegment[],
  opts: { toggle: string; autoToggle: boolean; startHangul: boolean; enter: boolean },
): { actions: TypeKoAction[]; endsInHangul: boolean } {
  const actions: TypeKoAction[] = [];
  let hangul = opts.startHangul;
  for (const segment of segments) {
    if (opts.autoToggle && !isNeutral(segment) && (segment.kind === "hangul") !== hangul) {
      actions.push({ toggle: opts.toggle });
      hangul = !hangul;
    }
    const last = actions.at(-1);
    if (last && "keys" in last) last.keys += segment.keys;
    else actions.push({ keys: segment.keys });
  }
  if (opts.enter) actions.push({ keys: "\n" });
  return { actions, endsInHangul: hangul };
}

function typeKoSteps(actions: TypeKoAction[], speed: SpeedConfig): MacroStep[] {
  return actions.flatMap((action) => {
    // Hangul IMEs sit on the US key positions, whatever layout is set on the device.
    if ("keys" in action) return speedSteps(action.keys, "en-US", speed);
    const steps = combosToMacroSteps([action.toggle], "en-US", 80);
    steps[steps.length - 1].delayMs = 150; // Let the IME switch.
    return steps;
  });
}

const TYPE_KO_USAGE =
  "type-ko ['text' | --file PATH | --stdin] [--os linux|macos|windows] [--toggle COMBO] [--auto-toggle] " +
  "[--start-hangul] [--enter] [--speed safe|fast|turbo] [--dry-run]";

export async function cmdTypeKo(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("type-ko", args, {
    values: { file: "", os: "", toggle: "", speed: "" },
    bools: { stdin: "", "auto-toggle": "", "start-hangul": "", enter: "", "dry-run": "", ...CAPS_FLAGS },
  });
  const speed = resolveSpeed(p);
  const os = resolveOs(g, p.str("os"));
  const preset = getHangulTogglePreset(os);
  const toggle = p.str("toggle") ?? preset.primary;
  asUsage(() => combosToMacroSteps([toggle], "en-US"));
  const autoToggle = p.has("auto-toggle");
  // Where CapsLock switches the IME, its LED says nothing about letter case.
  const policy = capsPolicy(p, /^capslock$/i.test(toggle) ? "ignore" : "warn");

  const input = await readTextInput(p, TYPE_KO_USAGE);
  // The final newline of a file would press Enter; --enter asks for that.
  const text = input.fromFile ? input.text.replace(/\r?\n$/, "") : input.text;
  if (text === "") throw new UsageError("There is no text to type");
  const { ascii, segments } = asUsage(() => decomposeHangulToQwerty(text));
  const startHangul = p.has("start-hangul");
  const { actions, endsInHangul } = planTypeKo(segments, { toggle, autoToggle, startHangul, enter: p.has("enter") });
  if (!autoToggle && segments.some((s) => s.kind === "hangul") && segments.some((s) => s.kind === "ascii" && !isNeutral(s))) {
    note("warning: the text mixes Hangul and Latin letters; without --auto-toggle one of them comes out wrong");
  }
  if (p.has("dry-run")) {
    const togglePreset = { ...preset, selected: toggle };
    printJson(
      { dryRun: true, os, ascii, segments, toggle: togglePreset, autoToggle, startHangul, actions, endsInHangul, speed: speed.name },
      true,
    );
    return;
  }
  await withKvm(g, async (kvm) => {
    await guardCapsLock(kvm, policy);
    await kvm.macro(typeKoSteps(actions, speed), true, "type-ko");
  });
  printJson({ ok: true, os, toggles: actions.filter((a) => "toggle" in a).length, endsInHangul: autoToggle ? endsInHangul : undefined });
}

// ---------------------------------------------------------------------------
// Mouse
// ---------------------------------------------------------------------------

/** One relative or wheel report carries at most this much per axis. */
const MAX_REPORT_DELTA = 127;

/** Split a movement into reports of at most 127 per axis that follow a straight line and add up exactly. */
export function splitDelta(dx: number, dy: number): Array<{ dx: number; dy: number }> {
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / MAX_REPORT_DELTA));
  const at = (total: number, i: number) => Math.round((total * i) / n);
  return Array.from({ length: n }, (_, i) => ({
    dx: at(dx, i + 1) - at(dx, i),
    dy: at(dy, i + 1) - at(dy, i),
  }));
}

const BUTTONS = "left|right|middle|back|forward";
const MOUSE_USAGE = `mouse move [-n] X Y
  mouse click [-n] [-b ${BUTTONS}] [-c 1..20] X Y
  mouse down [-n] [-b ${BUTTONS}] X Y
  mouse up [-n] X Y
  mouse drag [-n] [-b ${BUTTONS}] [--steps N] [--step-delay MS] X1 Y1 X2 Y2
  mouse scroll [--dx DX] [--repeat N] DY
  mouse rel [-b none|${BUTTONS}] [--step-delay MS] DX DY`;

async function toAbsolute(client: RpcCaller, coords: number[], norm: boolean): Promise<Array<[number, number]>> {
  let [w, h] = [1, 1];
  if (!norm) {
    const vs = await client.rpc<VideoState>("getVideoState");
    if (!vs?.width || !vs?.height) {
      throw new Error("Video resolution unavailable; pass --norm with 0..1 coordinates");
    }
    [w, h] = [vs.width, vs.height];
  }
  const points: Array<[number, number]> = [];
  for (let i = 0; i < coords.length; i += 2) points.push([(coords[i] / w) * 32767, (coords[i + 1] / h) * 32767]);
  return points;
}

function dragActions(
  [x1, y1]: [number, number],
  [x2, y2]: [number, number],
  mask: number,
  steps: number,
  stepDelayMs: number,
): PointerAction[] {
  const actions: PointerAction[] = [
    { xAbs: x1, yAbs: y1, buttons: 0, delayMs: 40 },
    { xAbs: x1, yAbs: y1, buttons: mask, delayMs: 80 },
  ];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    actions.push({ xAbs: x1 + (x2 - x1) * t, yAbs: y1 + (y2 - y1) * t, buttons: mask, delayMs: stepDelayMs });
  }
  // Rest on the target before the release, so that it registers as the drop location.
  actions.push({ xAbs: x2, yAbs: y2, buttons: mask, delayMs: 80 }, { xAbs: x2, yAbs: y2, buttons: 0, delayMs: 60 });
  return actions;
}

export async function cmdMouse(g: Globals, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "scroll") await mouseScroll(g, rest);
  else if (sub === "rel") await mouseRel(g, rest);
  else if (["move", "click", "down", "up", "drag"].includes(sub)) await mouseAbsolute(g, sub, rest);
  else throw new UsageError(sub ? `Unknown mouse subcommand: ${sub}` : `Usage: ${MOUSE_USAGE}`);
  done(g);
}

async function mouseScroll(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("mouse scroll", args, { values: { dx: "", repeat: "" }, negativeNumbers: true });
  expectArgs(p, 1, 1, "mouse scroll [--dx DX] [--repeat N] DY");
  const dy = Math.round(parseNumberArg(p.pos[0], "DY", -12_700, 12_700));
  const dx = Math.round(parseNumberArg(p.str("dx") ?? "0", "--dx", -12_700, 12_700));
  const repeat = p.int("repeat", 1, 100, 1);
  await withKvm(g, async (kvm) => {
    for (let i = 0; i < repeat; i++) {
      for (const part of splitDelta(dx, dy)) {
        await kvm.wheel(part.dy, part.dx);
        await sleep(20);
      }
    }
  });
}

async function mouseRel(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("mouse rel", args, { values: { button: "b", "step-delay": "" }, negativeNumbers: true });
  expectArgs(p, 2, 2, "mouse rel [-b BUTTON] [--step-delay MS] DX DY");
  const dx = Math.round(parseNumberArg(p.pos[0], "DX", -32_767, 32_767));
  const dy = Math.round(parseNumberArg(p.pos[1], "DY", -32_767, 32_767));
  const buttons = asUsage(() => mouseButtonMask(p.str("button") ?? "none"));
  const delayMs = p.int("step-delay", 0, 5000, 8);
  const actions: RelativeMouseAction[] = splitDelta(dx, dy).map((part) => ({ ...part, buttons, delayMs }));
  if (buttons) actions.push({ dx: 0, dy: 0, buttons: 0, delayMs });
  await withKvm(g, (kvm) => kvm.relMouse(actions));
}

async function mouseAbsolute(g: Globals, sub: string, args: string[]): Promise<void> {
  const p = parseArgs(`mouse ${sub}`, args, {
    values: {
      ...(sub === "move" || sub === "up" ? {} : { button: "b" }),
      ...(sub === "click" ? { count: "c" } : {}),
      ...(sub === "drag" ? { steps: "", "step-delay": "" } : {}),
    },
    bools: { norm: "n" },
    negativeNumbers: true,
  });
  const n = sub === "drag" ? 4 : 2;
  expectArgs(p, n, n, MOUSE_USAGE);
  const coords = p.pos.map((raw) => parseNumberArg(raw, "Mouse coordinates"));
  const mask = asUsage(() => mouseButtonMask(p.str("button") ?? "left"));
  if (mask === 0) throw new UsageError(`mouse ${sub} needs a button: ${BUTTONS}`);
  const count = parseIntArg(p.str("count") ?? "1", "--count", 1, 20);
  const steps = p.int("steps", 1, 1000, 20);
  const stepDelayMs = p.int("step-delay", 0, 5000, 15);

  await withKvm(g, async (kvm) => {
    const [from, to] = await toAbsolute(kvm, coords, p.has("norm"));
    const at = (buttons: number, delayMs: number): PointerAction => ({ xAbs: from[0], yAbs: from[1], buttons, delayMs });
    let actions: PointerAction[];
    if (sub === "drag") actions = dragActions(from, to, mask, steps, stepDelayMs);
    else if (sub === "click") actions = Array.from({ length: count }, () => [at(mask, 40), at(0, 60)]).flat();
    else if (sub === "down") actions = [at(0, 40), at(mask, 40)];
    else actions = [at(0, 40)];
    if (sub === "down" && !kvm.viaProxy) {
      note("warning: without a running `serve` proxy the button may be released when this command disconnects");
    }
    await kvm.pointer(actions);
  });
}
