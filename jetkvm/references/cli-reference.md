# JetKVM CLI Reference

Run commands via `node <skill-dir>/scripts/jetkvm.mjs [--host URL] [--timeout 30s] [-v] <command> ...` with `JKVM_HOST` (or `--host`) and ephemeral `JKVM_PASSWORD_FILE` (from `request_secret` with `delivery: "file"`) in the environment. No `npm install`, `node_modules`, or stored credential files are required.

## Commands

| Command | Purpose |
|---|---|
| `status` | Fast HTTP GET `/device/status` (`isSetup`, `sku`). Does **not** interrupt an open WebRTC/browser session. |
| `serve [--port N] [--bind 127.0.0.1] [--idle-timeout 30m] [--no-token] [--control]` | Start local multiplexing proxy + live H.264 WebCodecs browser viewer (alias: `proxy`). Holds one upstream WebRTC session and fans out to multiple viewers + CLI commands. |
| `serve status \| stop \| control agent\|user` | Inspect health/viewers, stop the running proxy, or switch control arbitration mode. |
| `info` | JSON dump of device ID, firmware version/SKU, video state (`width`, `height`, `fps`, `ready`), USB state/devices, keyboard layout & LEDs, virtual media state. |
| `snap [out.png]` | Capture native-resolution PNG (default `<tmpdir>/jetkvm-latest.png`). Prints `<path> <W>x<H>`. |
| `crop <in.png> <out.png> <area>` | Pure-JS PNG crop (zero external tools). Presets: `top-left`, `top-right`, `bottom-left`, `bottom-right`, `top`, `bottom`, `left`, `right`, `center`, or `WxH+X+Y`. |
| `wait [out.png] [-t 60s] [--interval 1s] [--threshold 0.01]` | Poll keyframes until >threshold of thumbnail pixels change, then save PNG. |
| `type [-e] [-d 20] [-l en-US] 'text'` | Send text as a device-side keyboard macro and wait for completion. `-e` expands `\n`, `\t`, `\\`. `-d` is inter-key delay in ms. |
| `key [--hold 50] [-l en-US] combo...` | Press one or more key combos sequentially. Modifiers held first, keys pressed, then all released. |
| `mouse move [-n] X Y` | Absolute pointer move in pixels (or `0..1` fractions with `-n/--norm`). |
| `mouse click [-n] [-b left\|right\|middle] [-c 1] X Y` | Move and click (`-c 2` for double-click). |
| `mouse scroll DY` | Wheel detents; positive scrolls up, negative scrolls down (e.g., `mouse scroll -3`). |
| `display [status\|presets\|set PRESET\|HEX\|reset]` | Inspect or change HDMI EDID presets. |
| `media status\|mount-url [-m CDROM\|Disk] URL\|unmount` | Inspect, mount HTTP Range-served image, or unmount virtual media. |
| `rpc METHOD ['{"json":"params"}']` | Raw JetKVM JSON-RPC 2.0 call (use with caution). |

## Key Names for `key`

- **Modifiers**: `ctrl`, `shift`, `alt`, `altgr`, `win` (`super`, `meta`, `cmd`), plus `rctrl`, `rshift`, `ralt`, `rwin`.
- **Navigation / Control**: `enter`, `esc`, `tab`, `space`, `backspace`, `delete`, `insert`, `home`, `end`, `pageup`, `pagedown`, `up`, `down`, `left`, `right`.
- **Function / System**: `f1`..`f24`, `printscreen`, `menu`, `capslock`, `kp0`..`kp9`, `kpenter`.
- **Examples**:
  ```bash
  node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" key ctrl+c
  node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" key ctrl+alt+delete
  node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" key --hold 3000 f12
  node "$SKILL_DIR/scripts/jetkvm.mjs" --host "$HOST" key down down enter
  ```

## Global Flags

- `--host URL` / `-H URL` (overrides `JKVM_HOST`)
- `--timeout 30s` (overall command timeout; accepts `ms`, `s`, `m`, `h`)
- `--direct` (bypass any running local `serve` proxy and open a direct WebRTC session; env: `JKVM_DIRECT=1`)
- `-v` / `--verbose` (logs WebSocket signaling, ICE candidates, proxy routing, and state transitions to stderr)

## Exit Codes

- `0`: success
- `1`: runtime/device/connection failure (including `No HDMI signal` or `wait` timeout)
- `2`: usage/argument error (e.g., unsupported character for keyboard layout, missing host)
