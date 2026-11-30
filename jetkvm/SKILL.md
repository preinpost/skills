---
name: jetkvm
description: Control a physical or air-gapped computer connected to a JetKVM or JetKVM Mini over WebRTC (HDMI video + USB keyboard/mouse + virtual media) using a portable standalone CLI (macOS, Linux, Windows) with zero stored credentials and no browser, ffmpeg, or target-side agent. Use when asked to view the screen, run commands on an air-gapped machine, troubleshoot boot/BIOS/UEFI, interact with a GUI, or mount virtual media via JetKVM. Triggers include "jetkvm", "에어갭 장비 제어", "KVM 화면 봐줘", "리눅스 서버 KVM으로 접속", "BIOS 조작", "원격 장비 화면 캡처".
compatibility: Node.js 20+ (macOS, Linux, Windows). No ffmpeg or npm install required; optional ffmpeg fallback only for non-Baseline H.264 profiles.
---

# JetKVM Physical Computer Operator

Operate a target machine attached to a **JetKVM** or **JetKVM Mini** over direct network / Tailscale using the bundled standalone single-file CLI (`scripts/jetkvm.mjs` in this skill's directory).

- **Portable & zero-install**: `scripts/jetkvm.mjs` bundles WebRTC, WebSocket, TinyH264 WASM decoding, and PNG encode/crop — runs directly on **macOS, Linux, and Windows** with **only Node.js 20+** (no `npm install`, no `node_modules`, no `ffmpeg` required).
- **Zero target setup**: Nothing is installed on the controlled machine; works in BIOS/UEFI, installers, and air-gapped OSes.
- **Zero stored credentials**: Passwords and auth cookies are never written to disk.

## Invocation & Ephemeral Secret Flow

Let `SKILL_DIR` be the directory containing this `SKILL.md`.
`scripts/jetkvm.mjs` is pre-bundled and ready to run directly (source lives in `src/jetkvm/` of the skills repo; run `npm test && npm run bundle` there if you modify the TypeScript source).

Every shell command runs in a fresh environment — pass `--host` (or `JKVM_HOST`) and `JKVM_PASSWORD_FILE` on each invocation:

1. If the user has not provided the JetKVM host URL yet, ask concisely for it (e.g. `http://jetkvm-xxxx.tailXXXX.ts.net` or LAN IP).
2. Check reachability without auth or WebRTC interruption:
   ```bash
   node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" status
   ```
3. If the device requires a local password (`401 unauthorized`), call **`request_secret`** with **`delivery: "file"`** so the user enters it in a private card (never ask for passwords in plain chat, never save passwords or `.env` files to disk).
4. Pass the returned ephemeral secret file path via `JKVM_PASSWORD_FILE` (never print it, never pass passwords in CLI args):

   **macOS / Linux (bash/zsh):**
   ```bash
   JKVM_PASSWORD_FILE="$SECRET_FILE" \
   node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" snap /tmp/jetkvm-latest.png
   ```

   **Windows (PowerShell):**
   ```powershell
   $env:JKVM_PASSWORD_FILE = $SECRET_FILE
   node "$SKILL_DIR\scripts\jetkvm.mjs" --host $HOST snap "$env:TEMP\jetkvm-latest.png"
   ```

## Core Loop: Observe → Act → Verify

1. **Observe first**: Capture a screenshot and inspect it with your image-reading tool before sending any input.
   ```bash
   JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" snap "$OUT"
   ```
   - On 1080p CLI consoles, text in the top-left corner can be small. Crop locally before reading (no KVM connection needed):
     ```bash
     node "$SKILL_DIR/scripts/jetkvm.mjs" crop "$OUT" "$ZOOM" top-left
     ```
     Presets: `top-left`, `top-right`, `bottom-left`, `bottom-right`, `top`, `bottom`, `left`, `right`, `center`, or `WxH+X+Y`.
2. **Act conservatively**: Send one logical step at a time.
   ```bash
   JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" type -e 'uname -a\n'
   JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" key ctrl+c
   JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" mouse click 960 540
   ```
3. **Verify**: Wait for the screen to update, then capture and inspect.
   ```bash
   JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" wait "$AFTER" -t 15s
   # or:
   sleep 1 && JKVM_PASSWORD_FILE="$SECRET_FILE" node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" snap "$AFTER"
   ```

## Essential Operational Rules

### One Active WebRTC Session at a Time
JetKVM accepts **one WebRTC session at a time**. Every command except `status` and `crop` opens a brief WebRTC session (temporarily disconnecting an open JetKVM browser tab), executes, and closes cleanly.
- Use `status` for non-intrusive liveness checks.
- Batch related text into a single `type` call rather than one call per word.
- Avoid parallel calls against the same device (a cross-platform temp lockfile serializes them automatically).

### Air-Gapped Linux CLI Discipline
Vision-based terminal control fails when output scrolls off screen. Keep output deterministic and bounded:
- Start noisy commands with `clear` or redirect and page:
  ```bash
  JKVM_PASSWORD_FILE="$SECRET_FILE" \
  node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" type -e 'clear; dmesg | tail -n 30; echo "EXIT=$?"\n'
  ```
- For long logs, redirect to `/tmp/out` and page with `sed -n '1,35p' /tmp/out`.
- Before typing commands, verify the prompt is at a shell (not inside `vim`, `less`, a password prompt, or a hung command).
- For transferring scripts/files to an air-gapped target, see [references/airgap-patterns.md](references/airgap-patterns.md).

### Keyboard Layout & Special Characters
- `type` validates every character against the keyboard layout (`en-US` by default, or `en-UK` via `-l` / `JKVM_LAYOUT`). Non-ASCII characters cannot be typed over USB HID; use ASCII/UTF-8 via `base64` if needed.
- Always pass `--` before text starting with `-`: `type -- '-la'`.

## Safety Guardrails

You have **physical keyboard/mouse/boot-level control** over real hardware. Strictly follow these rules:

1. **Never type blindly**: If `snap` fails (`No HDMI signal`), shows a black screen, or you cannot clearly read the prompt/dialog, stop and diagnose (`info` / `crop` / ask user) before sending keys.
2. **Require explicit user approval** before any destructive or state-changing action:
   - Deleting files outside `/tmp`, formatting/partitioning disks (`mkfs`, `dd`, `fdisk`, `parted`, `wipefs`)
   - Rebooting, shutting down, ATX power actions, BIOS/UEFI changes
   - Network/firewall/SSH changes that could cut off management access
   - Mounting/booting Virtual Media ISOs or invoking raw `rpc` methods that modify JetKVM firmware/network/factory state
3. **Protect secrets**: Never store passwords or auth tokens on disk, never echo passwords into commands/logs, and never capture screens containing typed plaintext secrets unless explicitly instructed.

## References

- Full CLI commands, key names, mouse, display/EDID, virtual media, and raw RPC: [references/cli-reference.md](references/cli-reference.md)
- Air-gapped Linux CLI, BIOS/boot recovery, and file transfer recipes: [references/airgap-patterns.md](references/airgap-patterns.md)
