#!/usr/bin/env node
import { UsageError, errorMessage, parseGlobalArgs, redact } from "./cli-common.js";
import {
  cmdDevice,
  cmdDisplay,
  cmdInfo,
  cmdJiggler,
  cmdMedia,
  cmdRpc,
  cmdServe,
  cmdStatus,
  cmdWake,
  cmdWol,
} from "./cli-device.js";
import { cmdCancel, cmdKey, cmdMouse, cmdPasteUtf8, cmdType, cmdTypeKo } from "./cli-input.js";
import { cmdCrop, cmdRecord, cmdSnap, cmdWait } from "./cli-screen.js";
import { cmdPullOptical, cmdPullText, cmdPush } from "./cli-transfer.js";

function usage(): string {
  return `Usage:
  node scripts/jetkvm.mjs [global flags] <command> [args...]

Observe:
  status                         Fast HTTP probe (/device/status); does not kick WebRTC sessions
  info                           Full device/video/USB/layout/media JSON status
  snap [out.png]                 Capture native PNG (default: <tmpdir>/jetkvm-latest.png)
  snap --http [--region X,Y,W,H] [out.jpg]
                                 Capture a JPEG over the HTTP API (needs a token); the region is in
                                 pixels of that scaled-down image, not of the screen
  crop <in.png> <out.png> <area> Crop PNG locally (top-left|top-right|bottom-left|bottom-right|top|bottom|left|right|center|WxH+X+Y)
  wait [out.png] [-t 60s] [--interval 1s] [--threshold 0.01] [--area AREA] [--settle DUR]
                                 Wait until the screen (or AREA) changes, then stays still for DUR; save PNG
  record -o out.h264|out.mp4 [--duration 10s] [--fps N] [--mp4]
                                 Record the screen (MP4 needs ffmpeg)

Keyboard:
  type [-e] [--enter] [-d MS] [-l LAYOUT] [--speed safe|fast|turbo] [--hold MS] [--protocol auto|macro|typetext] 'text'
                                 Type text via device-side keyboard macro (-e expands \\n, \\t, \\\\;
                                 --enter presses Enter at the end)
  key [--hold MS] [-l LAYOUT] combo...
                                 Press key combos (e.g. ctrl+c, ctrl+alt+delete, enter, f12, Hangeul, RightAlt)
  cancel                         Stop running keyboard input at once
  paste-utf8 ['text' | --file PATH | --stdin] [--os OS] [--paste] [--speed S] [--chunk-size N] [--dry-run]
                                 Set the target's clipboard to any Unicode text through its shell
  type-ko ['text' | --file PATH | --stdin] [--os OS] [--toggle COMBO] [--auto-toggle] [--start-hangul]
          [--enter] [--speed S] [--dry-run]
                                 Type Korean through the target's 2-beolsik IME
  CapsLock: type and type-ko warn, paste-utf8, push and pull-text --type stop. Override with
  --ignore-capslock, --strict-capslock or --fix-capslock.

Mouse (pixels, or 0..1 with -n/--norm; BUTTON: left|right|middle|back|forward):
  mouse move X Y
  mouse click [-b BUTTON] [-c 1..20] X Y
  mouse down [-b BUTTON] X Y     (mouse up X Y releases)
  mouse drag [-b BUTTON] [--steps N] [--step-delay MS] X1 Y1 X2 Y2
  mouse scroll [--dx DX] [--repeat N] DY
                                 Scroll wheel (positive up, negative down)
  mouse rel [-b none|BUTTON] [--step-delay MS] DX DY
                                 Move relative to the current position

File transfer without a network (OS: linux|macos|windows):
  push --file PATH --dest REMOTE_PATH [--os OS] [--speed S] [--compress auto|gzip|none] [--chunk-size N]
       [--staging-dir PATH] [--resume-file PATH] [--only-chunks 0,2,5] [--no-cleanup] [--dry-run]
                                 Type a file into the target's shell; look for JK_PUSH_OK on its screen
  pull-text emit --path REMOTE_PATH [--os OS] [--start N] [--count N] [--base64] [--type] [--speed S]
                                 Print (or type) a command that shows a file with per-line hashes
  pull-text verify [--input FILE | --stdin] [--start N] [--total N] [--base64] [-o OUT]
                                 Check text read from the screen (exit 1 if lines are damaged or missing)
  pull-optical emit-encoder --mode html|ansi [--os OS] [--cols 48] [--rows 28] [-o OUT]
  pull-optical decode-image PNG [--cols 48] [--rows 28] [-o OUT]
  pull-optical capture -o OUT [--cols 48] [--rows 28] [--interval MS] [--max-arq N] [--no-arq]
                                 Receive a file as 2D barcode frames (default --timeout 10m)

Device:
  display [status|presets|set PRESET|HEX|reset]
  media status|unmount
  media mount-url [-m CDROM|Disk] URL [CDROM|Disk]
  media push FILE_OR_DIR [--mode CDROM|Disk] [--volume-id ID] [--bind IP] [--advertise-host IP] [--port N] [--hold DUR]
                                 Mount local files as an ISO until DUR has passed or Ctrl-C
  media upload FILE [--name NAME]
  media mount-storage NAME [CDROM|Disk]
  media delete NAME
  media download URL NAME | download-status | download-cancel
  wake                           Wake the target over USB
  wol list | send MAC | set JSON Wake-on-LAN
  jiggler status|on|off|config [--inactivity SECONDS] [--jitter PERCENT]
  rpc METHOD [JSON]              Raw JSON-RPC 2.0 call

Local proxy:
  serve [--port N] [--bind ADDR] [--idle-timeout 30m] [--no-token] [--control] [--connect-retries N]
                                 Start local multiplexing proxy + live web viewer (alias: proxy)
  serve status | stop | control agent|user
                                 Inspect, stop, or switch control mode on a running proxy
  While it runs for a device, commands route through it without kicking live browser viewers.

Device profiles (no credentials are stored, only paths to them):
  device list | show NAME | remove NAME
  device add NAME --host URL [--device-id ID] [--os OS] [-l LAYOUT] [--password-file PATH]
             [--token-file PATH] [--notes TEXT] [--default]

Global flags:
  --host URL, -H URL   Device URL
  --device NAME        Use a device profile (else the default profile, if no host is given)
  --token TOKEN        API token; prefer JKVM_TOKEN_FILE, because other users can see arguments
  --http               Use the HTTP API with the token even if a proxy is running
  --no-proxy, --direct Bypass a running proxy
  --timeout 30s        Command timeout
  --json               Print a JSON result from commands that print plain text or nothing
  -v, --verbose

  info, display, media, wake, wol, jiggler and rpc use the HTTP API when there is a token and no proxy.

Environment:
  JKVM_HOST, JKVM_DEVICE
  JKVM_PASSWORD_FILE   Path to ephemeral secret file (e.g. from request_secret delivery="file")
  JKVM_PASSWORD        Optional in-memory env var if no secret file is used
  JKVM_TOKEN_FILE, JKVM_TOKEN
  JKVM_LAYOUT          Keyboard layout override
  JKVM_DIRECT          Set to 1 to bypass a running local multiplexing proxy
  JKVM_CONFIG          Device profile file (default: ~/.config/jetkvm/profiles.json)
`;
}

async function main(): Promise<number> {
  const { g, rest } = parseGlobalArgs(process.argv.slice(2));
  const [cmd, ...args] = rest;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(usage());
    return 0;
  }
  switch (cmd) {
    case "status":
      await cmdStatus(g);
      break;
    case "serve":
    case "proxy":
      await cmdServe(g, args);
      break;
    case "info":
      await cmdInfo(g);
      break;
    case "snap":
    case "snapshot":
      await cmdSnap(g, args);
      break;
    case "crop":
      await cmdCrop(g, args);
      break;
    case "wait":
    case "wait-screen":
      await cmdWait(g, args);
      break;
    case "record":
      await cmdRecord(g, args);
      break;
    case "type":
      await cmdType(g, args);
      break;
    case "key":
      await cmdKey(g, args);
      break;
    case "cancel":
      await cmdCancel(g, args);
      break;
    case "paste-utf8":
      await cmdPasteUtf8(g, args);
      break;
    case "type-ko":
      await cmdTypeKo(g, args);
      break;
    case "mouse":
      await cmdMouse(g, args);
      break;
    case "push":
      await cmdPush(g, args);
      break;
    case "pull-text":
      return cmdPullText(g, args);
    case "pull-optical":
      await cmdPullOptical(g, args);
      break;
    case "wake":
      await cmdWake(g, args);
      break;
    case "jiggler":
      await cmdJiggler(g, args);
      break;
    case "wol":
      await cmdWol(g, args);
      break;
    case "display":
      await cmdDisplay(g, args);
      break;
    case "media":
      await cmdMedia(g, args);
      break;
    case "device":
      cmdDevice(g, args);
      break;
    case "rpc":
      await cmdRpc(g, args);
      break;
    default:
      throw new UsageError(`Unknown command "${cmd}"`);
  }
  return 0;
}

/** process.exit() drops output that a pipe has not taken yet. */
function exit(code: number): void {
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
}

main().then(exit, (err: unknown) => {
  process.stderr.write(`jetkvm: ${redact(errorMessage(err))}\n`);
  exit(err instanceof UsageError ? 2 : 1);
});
