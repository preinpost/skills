# Air-Gapped and Physical Machine Playbook

Recipes for Linux, macOS and Windows targets. `jk` is the helper from [SKILL.md](../SKILL.md#setup-and-credentials); flags are in [cli-reference.md](cli-reference.md).

1. [Shell inspection](#1-shell-inspection)
2. [Send a file with HID (`push`)](#2-send-a-file-with-hid-push)
3. [Korean and Unicode input](#3-korean-and-unicode-input)
4. [Read text back exactly (`pull-text`)](#4-read-text-back-exactly-pull-text)
5. [Receive files as 2D barcodes (`pull-optical`)](#5-receive-files-as-2d-barcodes-pull-optical)
6. [Wait, record, BIOS and recovery](#6-wait-record-bios-and-recovery)
7. [Opt-in: virtual media and Wake-on-LAN](#7-opt-in-virtual-media-and-wake-on-lan)
8. [JetKVM Mini `0.5.25` / `0.5.26`](#8-jetkvm-mini-0525--0526)
9. [Troubleshooting](#9-troubleshooting)

What the target needs, all of it normally present:

| | Linux | macOS | Windows |
|---|---|---|---|
| Shell to focus | sh, bash, zsh | Terminal (zsh) | **PowerShell**, not cmd |
| `push` | `base64`, `gzip`, `sha256sum` | `base64`, `gzip`, `shasum` | PowerShell only |
| `paste-utf8` | `wl-copy`, `xclip` or `xsel` and a desktop session | `pbcopy` | `Set-Clipboard` |
| `pull-text` | `python3` | `python3` | PowerShell only |
| `pull-optical` | `python3` or a browser | `python3` or a browser | PowerShell or a browser |

macOS has no `python3` until the Command Line Tools are installed; without them it opens an install dialog. Use the HTML sender of `pull-optical` there.

Opening a shell: Windows `jk key win+r`, then `jk type -e 'powershell\n'`. macOS `jk key cmd+space`, then `jk type -e 'terminal\n'`. Linux desktops often use `ctrl+alt+t`, and `ctrl+alt+f3` opens a text console. Take a `snap` after each step, and switch the IME to English first.

## 1. Shell Inspection

Keep output to about 35 lines and mark the end:

```bash
# Linux / macOS
jk type -e 'clear; df -h | head -n 30; echo "=== DONE ==="\n'
# Windows PowerShell
jk type -e 'cls; Get-Volume | Select-Object -First 30; "=== DONE ==="\n'

sleep 1.5; jk snap /tmp/jk.png && jk crop /tmp/jk.png /tmp/jk-zoom.png top-left
```

For long output, write it to a file and page: `sed -n '1,35p' /tmp/log.txt`, or `Get-Content $env:TEMP\log.txt | Select-Object -Skip 0 -First 35`.

With `type -e`, write Windows paths with `\\`: `C:\temp` would contain a Tab.

Stuck screens: `key q` leaves `less` and `man`; `key ctrl+c` interrupts; `key esc` and `type -e ':q!\n'` leave `vim` without saving.

## 2. Send a File with HID (`push`)

Focus a shell on the target, then:

```bash
jk push --file ./fix.sh  --dest /tmp/fix.sh          --os linux
jk push --file ./fix.sh  --dest '~/fix.sh'           --os macos
jk push --file ./fix.ps1 --dest 'C:\Users\Public\fix.ps1' --os windows
```

Quote `~` so that your own shell does not expand it. `$HOME` and `$env:TEMP` in `--dest` are taken literally. The directory of `--dest` must exist. File permissions are not transferred (`chmod +x` if needed).

**1. Estimate.** `--dry-run` prints `estimatedSeconds` for each speed. 10 KB of incompressible data takes about 14 minutes at `safe`, 10 at `fast` and 6 at `turbo` (measured key rates of a Mini `0.5.26`); text compresses well. Start with `safe`, and go faster only after a verified transfer on that target. For much larger files use [virtual media](#7-opt-in-virtual-media-and-wake-on-lan).

The chunks are staged in `/tmp`, or `$env:TEMP` on Windows. If that is full or not writable, choose another place, e.g. `--staging-dir /var/tmp` or `--staging-dir 'D:\Temp'`. The path must be absolute (or `~/...`, quoted), and variables in it are not expanded.

**2. Verify on the screen.** The CLI cannot see the result: `ok: true, verified: false` means typed.

```bash
sleep 2; jk snap /tmp/push.png
```

- `JK_PUSH_OK:<sha256>` equal to `expectedMarker`: done. The staged chunks have been removed.
- `JK_PUSH_FAIL:<hash>`: some characters were lost or changed. `--dest` was not written and the chunks remain.
- Neither: the command is still running, or a shell error is on the screen.

**3a. Resume an interrupted push.** Give `--resume-file` from the start, and repeat the same command after an interruption:

```bash
jk key ctrl+c        # clear a half-typed line
jk push --file ./fix.sh --dest /tmp/fix.sh --os linux --resume-file ./fix.resume.json
```

It skips chunks that were *typed*, not chunks that were verified. It therefore does not repair a `JK_PUSH_FAIL`.

**3b. Repair damaged chunks.** Chunks are in `/tmp/jk_<transferId>/c0000...`, or `$env:TEMP\jk_<transferId>\` on Windows (or in your `--staging-dir`). Every chunk except the last must be `--chunk-size` (1024) bytes long:

```bash
jk type -e 'clear; wc -c /tmp/jk_<transferId>/c*\n'                                        # Linux / macOS
jk type -e 'cls; Get-ChildItem $env:TEMP\\jk_<transferId> | Select-Object Name,Length\n'   # Windows
```

If all lengths are right, compare the CRC32 values with those in `--dry-run`. On Linux or macOS with `python3`:

```bash
jk type "$(cat <<'EOT'
clear; python3 -c 'import zlib,glob; [print(f[-5:], "%08x" % zlib.crc32(open(f,"rb").read())) for f in sorted(glob.glob("/tmp/jk_<transferId>/c*"))]'
EOT
)"
jk key enter
```

Then type only the bad chunks. Keep the file, `--dest`, `--os`, `--compress`, `--chunk-size` and `--staging-dir` the same, because they determine the transfer ID:

```bash
jk push --file ./fix.sh --dest /tmp/fix.sh --os linux --only-chunks 3,7
```

If you cannot find the damage, repeat the whole push at `--speed safe` without `--resume-file`.

## 3. Korean and Unicode Input

### Main path: `paste-utf8`

It types an ASCII command into a **shell**, which sets the clipboard. It works for Hangul, emoji and line breaks. The IME must be in English mode while the command is typed.

```bash
jk paste-utf8 '안녕하세요, 점검 결과입니다.' --os windows   # focus: PowerShell
jk mouse click 800 420                                   # focus the app that should receive it
jk key ctrl+v                                            # macOS: cmd+v; Linux terminals: ctrl+shift+v
```

- `--paste` pastes right away into whatever has focus, which is normally the shell itself. Use the separate steps above for another app.
- It replaces the user's clipboard contents.
- Long text: `--file report.txt`.
- On Linux, `JK_CLIP_ERROR` on the screen means that no clipboard tool works. A text console or a server without a desktop has no clipboard. To write a Korean file there, use `push`.

### GUI without a shell: `type-ko`

```bash
jk type-ko '홍길동 abc 123' --os windows --auto-toggle
```

| Target | Default toggle | Alternatives (`--toggle`) |
|---|---|---|
| Windows (Microsoft IME) | `Hangeul` | `RightAlt` on 101-key layouts |
| macOS | `CapsLock`, if "Use Caps Lock to switch to and from ABC" is on | `Ctrl+Space` |
| Linux (IBus/Fcitx) | `Shift+Space` | `Hangeul`, `RightAlt` |

1. Find the current mode on the screen (tray or menu bar icon, or type one letter). The CLI assumes English; add `--start-hangul` if it is Hangul.
2. `--auto-toggle` switches only between Hangul and Latin letters. Spaces, digits and punctuation do not cause a switch, except the backquote.
3. The JSON result has `endsInHangul`. Switch back with `jk key Hangeul` (or that OS's key) before you type shell commands.
4. Verify with `snap`. Hanja, emoji and other characters are refused; use `paste-utf8`.

## 4. Read Text Back Exactly (`pull-text`)

For logs and configs where a misread character matters. Each line carries a hash, so reading errors are detected.

```bash
# 1. Show lines 1-30 on the target (focus: shell, or PowerShell with --os windows)
jk type -e 'clear\n'
jk pull-text emit --path /var/log/app.log --os linux --start 1 --count 30 --type
sleep 1; jk snap /tmp/page.png

# 2. Read the image and write every JK|... line, including JK|END, to page.txt. Then:
jk pull-text verify --input page.txt --start 1 -o part1.txt
```

- Exit code 1: read the lines in `missingLines` again, from a tighter `crop`, and append them to the same file. A correct reading replaces a damaged one. Never "correct" a hash to make it match.
- Verify each range on its own with its `--start`, and concatenate the parts.
- Transcribe one `JK|` record per line. Join records that the terminal wrapped.
- Text mode normalizes line endings to LF and ends the output with a newline. Use **`--base64`** in both `emit` and `verify` for byte-exact copies and for text with tabs or control characters. Line numbers then count base64 lines of 76 characters.
- Without `--type`, `emit` only prints the command. To type it yourself, use `type` without `-e`, because the command contains backslashes.
- For binaries or many pages, use `pull-optical`.

## 5. Receive Files as 2D Barcodes (`pull-optical`)

The target shows a file as black and white barcode frames. The CLI decodes them from the video and pages the sender with keystrokes. Each frame has a CRC32 and a 16-bit transfer ID, the first 4 hex digits of the file's SHA-256, which the received file must match. That is not a check of the full hash, so do that yourself at the end ([below](#verify-the-received-file)). At the default 48x28 grid a frame carries 133 bytes, so this suits files of some KB to some tens of KB.

**Terminal sender** (Linux/macOS with Python 3, or PowerShell):

```bash
# Linux / macOS
jk pull-optical emit-encoder --mode ansi --os linux -o /tmp/jkopt.py
jk push --file /tmp/jkopt.py --dest /tmp/jkopt.py --os linux        # check JK_PUSH_OK
jk type -e 'python3 /tmp/jkopt.py /var/log/app.log\n'

# Windows
jk pull-optical emit-encoder --mode ansi --os windows -o /tmp/jkopt.ps1
jk push --file /tmp/jkopt.ps1 --dest 'C:\Users\Public\jkopt.ps1' --os windows
jk type 'powershell -ExecutionPolicy Bypass -File C:\Users\Public\jkopt.ps1 -Path C:\Logs\app.log -Gzip'
jk key enter

# Then, with the first frame fully visible
jk snap /tmp/frame.png
jk --timeout 30m pull-optical capture -o ./app.log
jk snap /tmp/frame.png                                               # compare sha256= with the CLI's output
jk type -e 'q\n'                                                     # close the sender
```

The terminal needs at least 104 columns and 34 rows. Maximize the window or reduce the font size.

**Browser sender** (any desktop OS, no Python needed):

```bash
jk pull-optical emit-encoder --mode html -o /tmp/jkopt.html
jk push --file /tmp/jkopt.html --dest /tmp/jkopt.html --os macos
jk type -e 'open /tmp/jkopt.html\n'          # Linux: xdg-open; Windows: start
```

1. Choose the file with the page's file button, and tick `gzip` *before* that if you want it.
2. **Click on the barcode.** While the file button or text box has focus, the page ignores the paging keys.
3. Make sure that the IME is in English and CapsLock is off; `capture` does not check them.
4. Run `capture` as above.

#### Verify the received file

The sender shows the first 16 digits as `sha256=...` on its screen, and `capture` prints the full `sha256`. Read the digits from a `snap` before you close the sender, and compare them with the start of the CLI's value. If they differ, discard the file and capture again.

If it does not finish:

- `Optical capture failed`: the connection, the proxy or the HDMI signal was lost, or the sender now shows another file. Fix that and start again.
- `no optical frame was recognized`: the frame is cut off, covered or scaled, or `--cols`/`--rows` differ. Test with `jk snap f.png` and `jk pull-optical decode-image f.png`.
- `Gave up after N frame requests`: the keys do not reach the sender. Check focus, or raise `--max-arq`.
- Frames received so far are not kept between runs.
- If typing is not possible, press `a` (autoplay) in the browser sender and use `--no-arq`.

Remove the sender from the target when you are done.

## 6. Wait, Record, BIOS and Recovery

### Wait for a region to change and settle

```bash
jk wait /tmp/after.png -t 10m --area bottom --settle 5s          # installer progress has stopped
jk wait /tmp/login.png -t 5m --area 800x400+560+340 --settle 3s  # login dialog has appeared
```

`--area` ignores clocks and spinners elsewhere. A blinking cursor inside the area can prevent settling; raise `--threshold` (e.g. `0.03`). For a small change in a large screen, narrow the area instead. If HDMI drops during a reboot, `wait` can fail: retry it once `info` shows `ready`.

### Record

```bash
jk record -o /tmp/boot.mp4 --duration 2m      # .mp4 needs ffmpeg; .h264 does not
```

Run `serve` first to send input while recording. Only one recording can run at a time.

### BIOS, boot menu and recovery

- Prefer keys: `f2`, `f12`, `delete`, `esc`, arrows, `enter`. After a reboot, repeat `jk key f2` or hold it with `jk key --hold 3000 f12`.
- If absolute positions are ignored, use relative movement. Go to a corner first, then move in small steps and check each with `snap`, because acceleration changes the distance:
  ```bash
  jk mouse rel -4000 -4000      # top-left corner
  jk mouse rel 300 200
  jk mouse rel -b left 0 0      # click in place
  ```
- `paste-utf8` and `push` need a shell of the running OS. A Linux rescue shell usually has what `push` needs; check for `base64` and `sha256sum`.

## 7. Opt-in: Virtual Media and Wake-on-LAN

These present a USB drive to the target or change its power state. Get the user's approval first.

### Local files as an ISO: `media push`

```bash
jk media push ./payload-dir --hold 30m &      # or a single file; runs until --hold or Ctrl-C
```

It builds an ISO 9660 + Joliet image in memory, serves it from this computer and mounts it as a CD-ROM. The JetKVM must be able to reach this computer: allow the port in the firewall, and set `--advertise-host` if the detected address is wrong (VPN, several interfaces). The files are read into memory, so each must be smaller than 2 GiB and the whole image must fit in memory. Symbolic links that lead out of `payload-dir` are refused: copy the files in instead.

| Target | Read it |
|---|---|
| Linux | `lsblk`, then `sudo mount -o ro /dev/sr0 /mnt`. Afterwards `sudo umount /mnt` |
| macOS | `/Volumes/JETKVM`. Afterwards `diskutil eject /Volumes/JETKVM` |
| Windows | `Get-Volume` shows the `JETKVM` CD drive. Eject it in Explorer |

Eject on the target, then end the command. It unmounts on exit; if it was killed, run `jk media unmount`.

### Boot images

**Do not use `media push` for an `.iso` or `.img`**: the target would see a disc with that file on it and could not boot. Instead:

```bash
jk media upload ./installer.iso
jk media mount-storage installer.iso CDROM       # .img: Disk
# or, without storage, from an HTTP server the JetKVM can reach
jk media mount-url http://192.168.0.10/installer.iso CDROM
```

`media upload` resumes a partial upload of the same name and warns about it. If the earlier file was different, run `jk media delete installer.iso.incomplete` and upload again.

### Waking the target

```bash
jk wake                              # USB wake from sleep
jk wol send aa:bb:cc:dd:ee:ff        # needs Wake-on-LAN in the BIOS and OS, and the same LAN as the JetKVM
```

## 8. JetKVM Mini `0.5.25` / `0.5.26`

- **HTTP API** (`JKVM_TOKEN_FILE`): `POST /api/rpc` accepts at most 64 KiB and one request at a time; the CLI queues its calls. Do not run several CLI processes with a token in parallel.
- **A person has priority**: for 5 seconds after human input the device refuses calls with `-32005`. The CLI retries up to 5 times, 1.2 s apart, then fails. Wait instead of looping. It never repeats a `runKeyboardMacro` call, because part of it may have been typed: check the screen first.
- **Token roles**: `-32002` means that the token's role (`view`, `control` or `admin`) does not allow the call. See [Token roles](cli-reference.md#global-flags).
- **`snap --http`** returns a JPEG of at most 1280x720. A full 1080p screen is scaled down and can lose up to 14 px at the right and bottom edges, which can hide a taskbar or prompt. `--region` is in pixels of that scaled image (about 1200x670 for 1080p), **not** of the screen, and a region outside it fails with HTTP 400. So take the full image first and choose the region within the size it prints:
  ```bash
  export JKVM_TOKEN_FILE="$TOKEN_FILE"
  jk snap --http /tmp/full.jpg                              # prints e.g. /tmp/full.jpg 1200x670
  jk snap --http --region 0,220,800,450 /tmp/part.jpg       # lower left part of that image
  ```
  The device does not enlarge the scaled image: it captures the region again from the original HDMI frame, at the highest scale that fits 1280x720. So a **smaller region shows more detail**, which helps with small text. The JPEG can be larger than the requested `W,H`: the 800x450 region above comes out at about 1280x720, the native resolution of a 1080p screen.

  Never use pixels of a `snap --http` image, full or region, as `mouse` coordinates. Take those from a plain `snap`, which has the size of the screen.
- **`info`** shows `getKeyboardTargetSystem` as `{error}` with `-32601 Method not found` on `0.5.26`, which does not have that method. Nothing is wrong with the device; pass `--os` yourself.
- **Storage** needs a TF (microSD) card. Without one, `media upload`, `mount-storage` and `download` do not work; `media status` shows `{error}` (`-32603`) for `space` and `files`; `media push` and `mount-url` do not need it.
- **Wi-Fi model (Mini W)**: video pauses during `media upload`. Do not take that for a lost connection.
- **Not supported**: ATX and DC power control, CDC-ACM serial, a shell on the device.
- **Video input**: at most 1080p at 30 Hz, or 720p at 60 Hz.

## 9. Troubleshooting

| Symptom | Check |
|---|---|
| `No HDMI signal detected` | `info` → `getVideoState`. Wake the display with a key press. On AMD mini PCs try the other HDMI port: one may use an internal DP-to-HDMI bridge that the capture chip dislikes |
| Letters in the wrong case | CapsLock: use `--fix-capslock` |
| Shell commands come out as Hangul | The IME is in Hangul mode. Press its toggle key, `ctrl+c`, and retype |
| Symbols wrong (`@` and `"` swapped) | The target's layout differs: `-l en-UK`, or set the layout on the JetKVM |
| Characters lost or repeated | Use `--speed safe`. For `type`, also try a larger `-d` |
| `Human currently has control` | The user is operating the target. Wait until they return control |
| `Timed out waiting for device lock` | Another command or a `serve` is using the device. Check `serve status` |
| Browser shows "Connecting to device" | A direct command took the only WebRTC session. Reload the tab, or use `serve` |
| `401` | Password file missing or wrong. For the HTTP API, check the token |
| `fetch failed (...)` | The reason is in the parentheses: `ECONNREFUSED`, `EHOSTUNREACH` or `ENOTFOUND` mean a wrong address or a network or VPN problem |
| `WebRTC session disconnected while waiting for keyframe` | The network connection to the JetKVM, not the HDMI cable. Retry, and check `status` |
| `timed out ...: waiting for keyboard macro completion` | The device did not confirm the input, which may have been typed in full or in part. The rest was cancelled. Take a `snap` before you repeat it |
| Absolute clicks land wrong | Multiple displays or a BIOS: use `mouse rel` or keys |
| Input still running | `jk cancel` |
