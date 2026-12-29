---
name: jetkvm
description: Control a physical or air-gapped Linux, macOS or Windows computer through a JetKVM or JetKVM Mini, using only HDMI video and USB HID, with nothing installed on the target. A single-file Node CLI takes screenshots, waits for a screen region to change or settle, records H.264, types and clicks (drag, relative mouse), enters Korean/Unicode text, sends files by keystrokes, reads text and 2D barcode frames back from the screen, mounts virtual media, and handles Bearer API tokens and multiple device profiles. Use when asked to view a KVM screen, run commands or move files on an air-gapped machine, troubleshoot boot/BIOS/UEFI, or operate a remote GUI. Triggers include "jetkvm", "에어갭 장비 제어", "KVM 화면 봐줘", "리눅스 서버 KVM으로 접속", "BIOS 조작", "원격 장비 화면 캡처", "에어갭으로 파일 보내줘", "KVM으로 한글 입력".
compatibility: Node.js 20+ (macOS, Linux, Windows). No npm install required. ffmpeg is needed only for MP4 recording and as a fallback for non-Baseline H.264 profiles.
---

# JetKVM Physical Computer Operator

Operate a target machine attached to a **JetKVM** or **JetKVM Mini** with the bundled CLI, `scripts/jetkvm.mjs` in this skill's directory.

Principles, in order of preference:

1. **USB HID + HDMI first.** Keystrokes and mouse go in, pixels come out. This works in BIOS/UEFI, installers and air-gapped systems.
2. **Nothing installed on the target.** File and text transfer use the shell and tools the target already has. No agent and no OS service.
3. **No dependence on storage.** Virtual media and JetKVM storage are opt-in, for payloads too large to type.
4. **Linux, macOS and Windows targets.** Pass `--os linux|macos|windows` to transfer and Korean input commands. Without `--os` or a profile OS, the default is `linux`.

## Setup and Credentials

Let `SKILL_DIR` be the directory containing this file. Shells do not keep state between calls, so define **one** of these helpers at the start of each command. All examples here and in the references use `jk`:

```bash
# By address. Do not name the variable HOST: zsh sets that to this computer's name.
JK_URL="http://192.168.0.50"
jk() { JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$JK_URL" "$@"; }
```

```bash
# By device profile, which supplies the address and the password file
JK_DEVICE="lab"
jk() { node "$SKILL_DIR/scripts/jetkvm.mjs" --device "$JK_DEVICE" "$@"; }
```

PowerShell: `$env:JKVM_PASSWORD_FILE = $SECRET_FILE; node "$SKILL_DIR\scripts\jetkvm.mjs" --host $JK_URL snap "$env:TEMP\jetkvm-latest.png"`

1. If no profile exists (`device list`) and the user gave no URL, ask for it (LAN IP or e.g. `http://jetkvm-xxxx.tailXXXX.ts.net`).
2. Probe with `jk status`. It needs no login and interrupts nobody.
3. If a command fails with 401, call **`request_secret`** with **`delivery: "file"`** and pass the returned path as `JKVM_PASSWORD_FILE`. Never ask for a password in chat, put one in arguments, print it, or save it to a file yourself.
4. If the user has an API token, pass its file as `JKVM_TOKEN_FILE`. `info`, `display`, `media`, `wake`, `wol`, `jiggler`, `rpc` and `snap --http` can use it without opening WebRTC. Keyboard, mouse, video and `media upload` still need the password, if the device has one.

   | Token role | Allows (each role includes the ones above it) |
   |---|---|
   | `view` | `info` (except `getUsbDevices`, see below), `snap --http`, `status` (which needs no token at all) |
   | `control` | `wake`, `jiggler on\|off`, `wol send`, `media mount-url\|unmount\|mount-storage` |
   | `admin` | `display`, `jiggler config`, `wol set`, `media upload\|delete` |

   `info` works with any role, but its `getUsbDevices` field needs `admin`. With a `view` or `control` token the command still succeeds, and only that field is `{error}`.

   Error `-32002` means that the role is too low. Ask the user for a token with a higher role, or leave the token out and use the password.

**Several devices.** `device add NAME --host URL --os windows --password-file PATH --default` stores metadata and *paths* only, never a password or token. The files must be ones the user manages; `request_secret` files are temporary. Then use `--device NAME` instead of `--host`.

- A profile applies only to its own address, so its credentials never go to another one.
- `--device NAME` outranks `JKVM_HOST`. Together with a `--host` that is not the profile's address it is an error (exit code 2).
- If only `JKVM_DEVICE` names the profile, a different `--host` or `JKVM_HOST` wins, and the whole profile is ignored: credentials, device ID, OS and layout.
- For another address of the same device (VPN, `.local`), add a second profile with the same `--device-id`.

## Core Loop: Observe → Act → Verify

1. **Observe**: capture the screen and read the image before any input. Crop to read small console text (local, no connection).
   ```bash
   jk snap "$OUT"
   jk crop "$OUT" "$ZOOM" top-left      # or top, center, ..., WxH+X+Y
   ```
2. **Act**: one logical step at a time, with related text in a single `type`.
   ```bash
   jk type --enter 'uname -a'
   jk key ctrl+c
   jk mouse click 960 540
   ```
   With `snap --http --region`, the numbers are pixels of the full `snap --http` image, which is scaled down (about 1200x670 for a 1080p screen), not of the screen. Take the full image first. The region is captured again from the original frame, so a smaller one shows more detail and its image can be larger than the requested `W,H`. Never use pixels of either image for `mouse`.
3. **Verify**: capture again, or wait for a slow operation.
   ```bash
   jk wait "$AFTER" -t 60s --area bottom --settle 2s
   ```
   `wait` compares with the screen at the moment it starts. If the change may already be over, use `sleep 1` and `snap`; otherwise `wait` times out with exit code 1.

## Which Command to Use

| Situation | Command |
|---|---|
| ASCII text or a shell command | `type` (`-- '-la'` for text starting with `-`) |
| Korean, emoji or any Unicode, with a shell available | `paste-utf8`: sets the clipboard through the shell; then focus the app and paste |
| Korean in a GUI without a shell (login form, search box) | `type-ko`: types through the target's own 2-beolsik IME |
| Send a script or a file of some KB, any OS | `push`: types it, verified by SHA-256 on the target. `--staging-dir PATH` if `/tmp` is full or read-only |
| Read a log or config exactly | `pull-text emit` → read the screen → `pull-text verify` |
| Receive a binary, or more than a few screens of text | `pull-optical`: 2D barcode frames, checked by CRC32 and re-requested automatically. At the end, compare the `sha256=` on the sender's screen with the CLI's `sha256` |
| Payload too large to type, and USB media is allowed | `media push FILE_OR_DIR`: serves it as an ISO |
| Boot from an `.iso`/`.img` | `media upload` + `media mount-storage`, or `media mount-url`. **Not** `media push`, which wraps the image as a file inside another ISO |
| BIOS or installer that ignores absolute mouse positions | `key`, or `mouse rel` |
| Wait for a boot, install or progress screen | `wait --area ... --settle ...` |
| Keep evidence of a glitch or boot sequence | `record -o out.mp4` |

Step-by-step recipes per OS are in [references/airgap-patterns.md](references/airgap-patterns.md).

**`push` reports typing, not success.** `ok: true` with `verified: false` only means that the input was typed. The file arrived only if the target's screen shows `JK_PUSH_OK:<sha256>` with the `expectedMarker` hash. The staged chunks are deleted only on success, so a failed push can be repaired.

## Sessions and Live Viewing (`serve`)

JetKVM accepts **one WebRTC session at a time**.

- **Direct (default)**: each command opens a short session and disconnects an open JetKVM browser tab. A lock file serializes direct commands on this machine.
- **`serve` (alias `proxy`)**: a local proxy holds one session and shares it. Use it for multi-step work, when the user wants to watch, to act while `record` or `wait` runs, or to hold a mouse button with `mouse down`. Run it as a background process:
  ```bash
  jk serve
  ```
  It prints one JSON line with `url` and `port`. Later commands for the same device find it automatically. Give the user the URL, or open it in T3 Code's Preview panel. The URL contains an access token, so share it only with the user. Open it exactly as printed: other host names or ports are refused.
- `serve status`, `serve control agent|user`, `serve stop`. It exits by itself after 30 minutes without viewers or activity (`--idle-timeout`).
- **`cancel`** stops running keyboard input at once. Through the proxy it also drops queued input; without one it does not wait for the device lock.

## Keyboard Notes

- **CapsLock**: `push`, `paste-utf8` and `pull-text emit --type` stop before typing if CapsLock is on. Rerun with `--fix-capslock`; use `--ignore-capslock` only if you know that case does not matter. `type` and `type-ko` only warn unless given `--strict-capslock` or `--fix-capslock`.
- **IME**: before typing shell commands, make sure that the target is in English input mode. CapsLock checks do not detect Hangul mode.
- **Layout**: taken from `-l`, `JKVM_LAYOUT`, the profile, then the device. A character missing from the layout is an error and nothing is typed.
- **Bounded output**: the screen is the only output. Start with `clear`, limit with `head`/`tail`/`sed -n '1,35p'`, and print an end marker.

## Safety Guardrails

You have **physical keyboard, mouse and boot-level control** over real hardware.

1. **Never type blindly.** If `snap` fails (`No HDMI signal`), the screen is black, or you cannot read the prompt, diagnose with `info` and `crop` or ask the user. Check that you are at a shell, not in `vim`, `less` or a password prompt.
2. **Get explicit approval** before destructive or state-changing actions:
   - Deleting files outside `/tmp`, formatting or partitioning (`mkfs`, `dd`, `fdisk`, `diskpart`, `diskutil erase*`, `wipefs`)
   - Reboot, shutdown, power actions, `wake`/`wol send`, BIOS/UEFI changes
   - Network, firewall or SSH changes that could cut off access
   - Mounting media, uploading to or deleting from JetKVM storage, `display set|reset`, `wol set`, `jiggler on|off|config`, and any `rpc` call that changes state
   - Overwriting an existing file with `push --dest`
3. **Respect human control.** When the user clicks **Take Control** in the viewer, running agent input is cancelled, and further input and state-changing RPCs fail; `snap`, `wait` and read-only RPCs keep working. Wait for the user to return control. Do not run `serve control agent`, `--direct` or `--http` to get around it unless the user asks.
4. **Stop on trouble.** If input goes to the wrong place, run `cancel` first, then `snap`, then clear the half-typed line with `key ctrl+c`.
5. **Protect secrets.** Never store passwords or tokens, echo them into commands or logs, or capture screens that show them unless told to.

## References

- Every command, flag, default, key name and exit code: [references/cli-reference.md](references/cli-reference.md)
- Recipes for Linux, macOS and Windows, BIOS, JetKVM Mini limits and troubleshooting: [references/airgap-patterns.md](references/airgap-patterns.md)
- Source: `src/jetkvm/` in the skills repository. After changing it, run `npm test && npm run bundle` there.
