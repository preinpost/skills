# JetKVM CLI Reference

```
node <skill-dir>/scripts/jetkvm.mjs [global flags] <command> [args...]
```

`--help` prints the built-in summary. Durations accept `ms`, `s`, `m`, `h`; a bare number means seconds. Value flags accept `--flag VALUE` and `--flag=VALUE`. Put `--` before text that starts with `-`. Unknown flags are errors.

## Global Flags

They may stand before or after the command, but not after `--`.

| Flag | Meaning |
|---|---|
| `--host URL`, `-H URL` | Device URL (overrides `JKVM_HOST`). An empty value is an error |
| `--device NAME` | Use a device profile. Outranks `JKVM_HOST`; an error together with a different `--host` |
| `--token TOKEN` | API token. Prefer `JKVM_TOKEN_FILE`: other users can see arguments |
| `--http` | Use the Bearer-token HTTP API even if a proxy is running. Affects `snap` and the RPC commands below; other commands ignore it |
| `--direct`, `--no-proxy` | Bypass a running `serve` proxy |
| `--timeout 30s` | Command timeout. Default `30s`; `pull-optical capture` uses `10m`. For key macros it is the least time to wait for each run of 64 characters; without it the limit follows from the length of the run |
| `--json` | Print a JSON result from commands that print plain text or nothing |
| `-v`, `--verbose` | Log connection details and progress to stderr |

**RPC commands** (`info`, `display`, `media`, `wake`, `wol`, `jiggler`, `rpc`) choose their transport in this order: `--http`, a running proxy, the HTTP API if there is a token, WebRTC. All other device commands use the proxy or WebRTC. `status` is a plain HTTP request.

**Token roles** on the JetKVM Mini. Each role includes the ones above it:

| Role | Commands |
|---|---|
| `view` | `info` (except `getUsbDevices`, see below), `snap --http`, `status` (needs no token) |
| `control` | `wake`, `jiggler on\|off`, `wol send`, `media mount-url\|unmount\|mount-storage` |
| `admin` | `display`, `jiggler config`, `wol set`, `media upload\|delete` |

`info` works with any role, but its `getUsbDevices` field needs `admin`. With a `view` or `control` token the command still succeeds, and only that field is `{error}`.

A call above the token's role fails with `-32002`. Use a token with a higher role, or no token but the device password, which goes over WebRTC. `media upload` always needs the password too, if the device has one.

## Environment

| Variable | Meaning |
|---|---|
| `JKVM_HOST`, `JKVM_DEVICE` | Default host and default profile name |
| `JKVM_PASSWORD_FILE` | Path to a file with the device password |
| `JKVM_PASSWORD` | Password itself; outranks the file |
| `JKVM_TOKEN_FILE`, `JKVM_TOKEN` | API token file, or the token itself. Order: `--token`, `JKVM_TOKEN`, `JKVM_TOKEN_FILE`, profile |
| `JKVM_LAYOUT` | Keyboard layout override |
| `JKVM_DIRECT` | `1` or `true`: same as `--direct` |
| `JKVM_CONFIG` | Profile file (default `~/.config/jetkvm/profiles.json`) |

Password variables outrank the `passwordFile` of a profile.

**Which device is used**: `--device` or `--host`, then `JKVM_HOST`, then the `JKVM_DEVICE` profile, then the default profile. The default profile is used only if neither a host nor a device name is given.

A profile applies only to its own address (compared as URLs, so letter case, a default port and trailing slashes do not matter):

- `--device NAME --host URL` with a different URL is a usage error (exit code 2). For another address of the same device, add a second profile with the same `--device-id`.
- With `JKVM_DEVICE`, a different `--host` or `JKVM_HOST` wins and the whole profile is ignored: password file, token file, device ID, OS and layout.

## Observe

| Command | Purpose |
|---|---|
| `status` | HTTP probe of `/device/status`. No login; does not disconnect a session |
| `info` | JSON with device ID, version, capabilities, video, USB, layout, target system, LED and virtual media state. A field whose call failed is `{error}`, e.g. `-32601` for a method that the firmware lacks (`getKeyboardTargetSystem` on `0.5.26`); `null` is an answer of the device |
| `snap [out.png]` | PNG at native resolution (default `<tmpdir>/jetkvm-latest.png`). Prints `<path> <W>x<H>`. Alias `snapshot`; also `-o PATH` |
| `snap --http [--region X,Y,W,H] [out.jpg]` | JPEG through `GET /api/screenshot`; needs a token (default `<tmpdir>/jetkvm-latest.jpg`). The region is in pixels of the **full `snap --http` image**, which is scaled down (about 1200x670 for a 1080p screen), and must be at least 32x32; outside the image it fails with HTTP 400. It is captured again from the original frame, so a smaller region shows more detail and the JPEG can be larger than `W,H`. Do not use its pixels for `mouse`. See [Mini limits](airgap-patterns.md#8-jetkvm-mini-0525--0526) |
| `crop <in.png> <out.png> <area>` | Local PNG crop, no connection |
| `wait [out.png] [flags]` | Wait for the screen to change, then save a PNG (default `<tmpdir>/jetkvm-wait.png`). Alias `wait-screen`; also `-o PATH` |
| `record -o out.h264\|out.mp4 [flags]` | Record the H.264 stream without transcoding. Ctrl-C ends it early and keeps the file |

`AREA` is `top-left`, `top-right`, `bottom-left`, `bottom-right`, `top`, `bottom`, `left`, `right`, `center`, or `WxH+X+Y` in pixels.

`wait` flags:

| Flag | Default | Meaning |
|---|---|---|
| `-t DUR`, `--wait DUR` | `60s` | Longest wait, including the first capture; exit code 1 when it passes. Connecting comes on top |
| `--interval DUR` | `1s` | Time between captures |
| `--threshold N` | `0.01` | Fraction (0..1) of the 64x36 cells of the region whose mean brightness changed; `0` means any change. One short line of text on a full screen is below the default: use `--area` |
| `--area AREA` | whole screen | Compare only this region. The saved PNG is still the full screen |
| `--settle DUR` | `0` | After the change, also wait until the region stays still this long |

`record` flags: `--duration DUR` (default `10s`), `--mp4` (implied by an `.mp4` name; needs `ffmpeg`), `--fps N` (1..240, MP4 only; default is the measured rate). Through a proxy, the recording also ends by itself 5 seconds after `--duration` if the command was killed.

## Keyboard

Shared options:

- `--speed safe|fast|turbo`: delay and hold of 20/20 ms (default), 10/10 ms or 6/6 ms per key.
- `-l LAYOUT`, `--layout LAYOUT`: `en-US` or `en-UK`. Without it: `JKVM_LAYOUT`, the profile, then the layout set on the device. Other layouts work only if they are the one set on the device, and cannot be given to `-l`.
- CapsLock (at most one): `--ignore-capslock`, `--strict-capslock` (stop), `--fix-capslock` (turn it off first).

| Command | CapsLock default |
|---|---|
| `type`, `type-ko` | Warn and continue. `type-ko` ignores it if the toggle key is `CapsLock` |
| `paste-utf8`, `push`, `pull-text emit --type` | Stop before typing |

If the CapsLock state cannot be read, every command warns and continues.

### `type [flags] 'text'`

| Flag | Meaning |
|---|---|
| `-e`, `--escapes` | Expand `\n`, `\t` and `\\` |
| `--enter` | Press Enter at the end |
| `-d MS`, `--delay MS` | Delay between keys (default from `--speed`: 20) |
| `--hold MS` | How long a key stays down, 1..2000 (default: follows the delay, 10..50; with `--speed`, its value) |
| `--protocol auto\|macro\|typetext` | `auto` and `macro` send key macros. `typetext` lets the device type with its own layout; not with `-l` or `--hold` |

Also `--speed`, `-l` and the CapsLock flags.

### `key [--hold MS] [-l LAYOUT] combo...`

Presses combos one after another. `--hold` defaults to 50 ms. Names ignore case; at most 6 keys besides modifiers.

- **Modifiers**: `ctrl` (`control`), `shift`, `alt` (`option`), `win` (`super`, `meta`, `cmd`, `command`). Right side: `rctrl`, `rshift`, `ralt` (`RightAlt`, `altgr`), `rwin`. A modifier alone is a valid combo, e.g. `RightAlt`.
- **Navigation and editing**: `enter` (`return`), `esc` (`escape`), `tab`, `space`, `backspace` (`bs`), `delete` (`del`), `insert` (`ins`), `home`, `end`, `pageup` (`pgup`), `pagedown` (`pgdn`), `up`, `down`, `left`, `right`
- **Function and system**: `f1`..`f24`, `printscreen` (`prtsc`), `scrolllock`, `pause`, `capslock`, `numlock`, `menu` (`contextmenu`), `power`
- **Keypad**: `kp0`..`kp9`, `kpenter`, `kp/`, `kp*`, `kp-`, `kp+`, `kp.` (also in combos: `ctrl+kp+`)
- **Korean and Japanese**: `Hangeul` (`hangul`, `lang1`), `Hanja` (`lang2`), `katakanahiragana`, `yen`, `henkan`, `muhenkan`, `zenkakuhankaku`
- **Media**: `mute`, `volumeup` (`volup`), `volumedown` (`voldown`)
- Any single character of the layout: `ctrl+c`, `alt+/`

```bash
jk key ctrl+alt+delete
jk key --hold 3000 f12
jk key down down enter
jk key Hangeul
```

### `cancel`

Stops running keyboard input. Through a proxy it also drops queued input and works in either control mode. Without one it opens its own session without waiting for the device lock.

### `paste-utf8 ['text' | --file PATH | --stdin] [flags]`

Sets the target's clipboard to any Unicode text by typing a command into the focused **shell** (PowerShell on Windows).

| Flag | Meaning |
|---|---|
| `--os OS` | `linux`, `macos` or `windows` (default: profile, then `linux`) |
| `--paste` | Then press Ctrl+V (Cmd+V on macOS) in the window that has focus |
| `--chunk-size N` | Base64 characters per typed line, 1..65536 (default 2048) |
| `--dry-run` | Print the commands without connecting |

Also `--speed`, `-l` and the CapsLock flags.

### `type-ko ['text' | --file PATH | --stdin] [flags]`

Types Hangul and ASCII as 2-beolsik keystrokes for the target's own IME. Other characters are an error. The final newline of a file or stdin is dropped.

| Flag | Meaning |
|---|---|
| `--os OS` | Selects the toggle key: `Hangeul` on Windows, `CapsLock` on macOS, `Shift+Space` on Linux |
| `--toggle COMBO` | Use another toggle key, e.g. `RightAlt`, `Ctrl+Space` |
| `--auto-toggle` | Press the toggle between Hangul and Latin parts. Spaces, digits and punctuation do not cause a switch, except the backquote |
| `--start-hangul` | The IME is already in Hangul mode (default: English) |
| `--enter` | Press Enter at the end |
| `--dry-run` | Print the planned keys without connecting |

Also `--speed` and the CapsLock flags. There is no `-l`: Hangul IMEs use the US key positions. Without `--auto-toggle` the toggle is never pressed. The IME mode cannot be read, so check it on the screen.

## Mouse

Coordinates are pixels, or 0..1 fractions with `-n`/`--norm`. `BUTTON` is `left` (default), `right`, `middle`, `back` or `forward`, given with `-b`/`--button`.

| Command | Purpose |
|---|---|
| `mouse move [-n] X Y` | Move the pointer |
| `mouse click [-n] [-b BUTTON] [-c N] X Y` | Click; `-c`/`--count` 1..20 (2 = double-click) |
| `mouse down [-n] [-b BUTTON] X Y` | Press and hold. Needs `serve`: otherwise the button may be released on disconnect |
| `mouse up [-n] X Y` | Release all buttons at X Y |
| `mouse drag [-n] [-b BUTTON] [--steps N] [--step-delay MS] X1 Y1 X2 Y2` | Drag; 20 steps (1..1000), 15 ms each (0..5000) |
| `mouse scroll [--dx DX] [--repeat N] DY` | Wheel; positive is up. `--dx` scrolls horizontally, `--repeat` 1..100 |
| `mouse rel [-b none\|BUTTON] [--step-delay MS] DX DY` | Relative movement; the button defaults to `none`, the delay to 8 ms |

`mouse rel` splits long moves into reports of at most 127 per axis. With `-b`, the button is held during the move and released afterwards.

## File Transfer

`OS` is `linux`, `macos` or `windows`; without `--os` it comes from the profile, then `linux`. Recipes: [airgap-patterns.md](airgap-patterns.md).

### `push --file PATH --dest REMOTE_PATH [flags]`

| Flag | Meaning |
|---|---|
| `--os OS` | Target shell: POSIX, or PowerShell for `windows` |
| `--compress auto\|gzip\|none` | `auto` (default) uses gzip if it is smaller |
| `--chunk-size N` | Base64 characters per chunk, 1..65536 (default 1024) |
| `--staging-dir PATH` | Existing or new directory on the target for the staged chunks (default `/tmp`, or `$env:TEMP` on Windows). It must be absolute, or start with `~/` on Linux and macOS; variables are taken literally. Repeat it when you resume or repair a push |
| `--resume-file PATH` | Record typed chunks in this local file and skip them on the next run |
| `--only-chunks 0,2,5` | Type only these chunks, whatever the resume file says, then verify |
| `--no-cleanup` | Keep the staged chunks on the target even after success |
| `--dry-run` | Print the plan, chunk CRC32s and time estimates without connecting |

Also `--speed`, `-l` and the CapsLock flags. The JSON result has `ok: true`, `verified: false` and `expectedMarker`; only that marker on the target's screen proves success. `JK_PUSH_FAIL:<hash>` means that `--dest` was not written.

### `pull-text emit --path REMOTE_PATH [flags]`

Prints a one-line command for the target that shows a file as `JK|<line>|<hash>|<text>`, ending with `JK|END|<count>|<hash>`. Flags: `--os OS`, `--start N`, `--count N`, `--base64`, `--type` (type it into the target instead of printing it), and for `--type` also `--speed`, `-l` and the CapsLock flags. Linux and macOS targets need `python3`.

### `pull-text verify [--input FILE | --stdin] [flags]`

Checks the text read from the screen; stdin is the default. Prints JSON with `ok`, `missingLines` and `invalidLines`. Exit code 1 if anything is missing or damaged.

| Flag | Meaning |
|---|---|
| `--start N` | First line of a ranged pull (same as in `emit`) |
| `--total N` | Expected number of lines, if the END line was not captured |
| `--base64` | The pull used `--base64` |
| `-o OUT`, `--output OUT` | Write the result, only if verified. Text mode ends it with a newline; `--base64` is byte-exact |

### `pull-optical`

| Command | Purpose |
|---|---|
| `pull-optical emit-encoder --mode html\|ansi [--os OS] [-o OUT]` | Generate the sender: an offline HTML page, or a terminal script (Python 3 for Linux/macOS, PowerShell for Windows). `--os` matters only for `ansi` |
| `pull-optical decode-image PNG [-o OUT]` | Decode one captured frame |
| `pull-optical capture -o OUT [--interval MS] [--max-arq N] [--no-arq]` | Receive all frames and write the file. Prints its `sha256`; compare it with the sender's `sha256=` ([details](airgap-patterns.md#5-receive-files-as-2d-barcodes-pull-optical)). A lost connection or HDMI signal ends it at once |

All three accept `--cols` (default 48, 24..400) and `--rows` (default 28, 16..400), which must match between sender and receiver. `capture` checks the screen every 300 ms (`--interval`, 0..60000) and types `n` or a frame number plus Enter to page the sender. If the device does not confirm those keys within about 5 seconds, it looks at the screen and asks again. `--max-arq` (default 100) limits the requests by number; `--no-arq` types nothing.

## Device

| Command | Purpose |
|---|---|
| `display [status\|presets\|set PRESET\|HEX\|reset]` | Read or change the HDMI EDID |
| `wake` | Wake the target over USB |
| `wol list` | Saved Wake-on-LAN devices |
| `wol send MAC` | Send a magic packet from the JetKVM |
| `wol set JSON` | **Replace** the saved list: `[{"name":"pc","macAddress":"aa:bb:cc:dd:ee:ff"}]` |
| `jiggler status\|on\|off` | Mouse jiggler state |
| `jiggler config [--inactivity SECONDS] [--jitter PERCENT]` | Show or change its settings. `--inactivity` 1..86400 seconds; `--jitter` is a **percentage**, 0..100, not seconds |
| `rpc METHOD [JSON]` | Raw JSON-RPC 2.0 call; use with caution |

### Virtual media

The mode is `CDROM` (default) or `Disk`, spelled exactly so.

| Command | Purpose |
|---|---|
| `media status` | Mounted image, storage space and files. `space` and `files` are `{error}` if the device cannot read its storage |
| `media mount-url [-m MODE] URL [MODE]` | Mount an image from an HTTP(S) server that the JetKVM can reach |
| `media unmount` | Unmount |
| `media push FILE_OR_DIR [flags]` | Build an ISO 9660 + Joliet image from local files, serve it and mount it until Ctrl-C |
| `media upload FILE [--name NAME]` | Upload to JetKVM storage; resumes a partial upload |
| `media mount-storage [-m MODE] NAME [MODE]` | Mount a stored file |
| `media delete NAME` | Delete a stored file |
| `media download URL NAME` | Let the JetKVM download a file into its storage |
| `media download-status`, `media download-cancel` | Follow or stop that download |

`media push` flags: `-m MODE`/`--mode MODE`, `--volume-id ID` (default `JETKVM`), `--hold DUR` (unmount after this time), `--bind IP`, `--advertise-host IP` (the address the JetKVM fetches from; default: detected), `--port N`. Each file must be smaller than 2 GiB, and the whole image must fit in memory. A symbolic link that leads out of the given directory is an error. On exit it unmounts only its own image.

## Local Proxy

`serve [flags]` (alias `proxy`) prints one JSON line with `url`, `port` and `pid`, and stays in the foreground. If a proxy already runs for the device, it prints that one with `alreadyRunning: true` and exits.

| Flag | Default | Meaning |
|---|---|---|
| `-p N`, `--port N` | `0` | Port; 0 picks a free one |
| `--bind ADDR` | `127.0.0.1` | Listen address. Other addresses expose the KVM to the network |
| `--idle-timeout DUR` | `30m` | Stop after this time without viewers or commands |
| `--no-token` | off | No access token. Any local process can then control the target, record to files and stop the proxy |
| `--control` | off | Start with the user in control |
| `--connect-retries N` | `2` | Extra attempts for the first connection, 0..100 |

The proxy answers only to `127.0.0.1`, `localhost`, `[::1]` and the `--bind` address, on its own port, and refuses requests from other web pages (`403`). With `--bind 0.0.0.0` it also accepts the IP address of this computer that the client connected to, but no host names. The token in the URL can view and control the target; recording and stopping the proxy need a second token that only the registry file of the current user holds, which the CLI uses by itself.

`serve status`, `serve stop` and `serve control agent|user` act on the running proxy. While the user has control, agent input and every RPC whose name does not start with `get`, `list` or `check` fail with exit code 1. Switching to the user cancels running and queued input. Control returns to the agent when the last viewer closes.

## Device Profiles

| Command | Purpose |
|---|---|
| `device list`, `device show NAME`, `device remove NAME` | Inspect or remove profiles |
| `device add NAME --host URL [flags]` | Save a profile, replacing one with the same name |

`device add` flags: `--device-id ID` (shares the lock and proxy between several addresses of one device), `--os OS`, `-l LAYOUT`/`--layout LAYOUT`, `--password-file PATH`, `--token-file PATH`, `--notes TEXT`, `--default`. Paths must start with `/`, `~/`, `./` or `../`. Passwords and tokens themselves are never stored.

## Exit Codes

| Code | Meaning |
|---|---|
| `0` | Success. For `push` this means typed, not verified |
| `1` | Runtime, device or connection failure: no HDMI signal, `wait` timeout, CapsLock stop, user in control, failed `pull-text verify` |
| `2` | Usage error: bad flag or value, missing host, unreadable input file, character not in the layout |
| `130` | A second Ctrl-C during `record` or `media push` |
