# Air-Gapped & Physical Machine Recipes

Practical patterns for driving an air-gapped Linux server, GUI desktop, or BIOS/UEFI reliably via `node <skill-dir>/scripts/jetkvm.mjs`.

## 1. Reliable Linux CLI Inspection (Avoid Scroll Overflow)

Because the agent reads the screen visually at 1080p, keep every output bounded to ~30–35 lines and clearly delimited:

```bash
CLI="node $SKILL_DIR/scripts/jetkvm.mjs"

# Clear screen, run command, print exit status and an end marker
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" \
  type -e 'clear; systemctl status nginx --no-pager | head -n 30; echo "=== DONE:$? ==="\n'
sleep 1.5
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" snap /tmp/jetkvm-latest.png
$CLI crop /tmp/jetkvm-latest.png /tmp/jetkvm-zoom.png top-left
```

Then read `/tmp/jetkvm-zoom.png` (much sharper legibility than full 1920x1080).

### Reading Long Output in Pages

```bash
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" \
  type -e 'journalctl -u myservice -n 200 --no-pager > /tmp/log.txt; wc -l /tmp/log.txt\n'
sleep 1
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" \
  type -e 'clear; sed -n "1,35p" /tmp/log.txt\n'
sleep 1
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" snap /tmp/jetkvm-page1.png
$CLI crop /tmp/jetkvm-page1.png /tmp/jetkvm-page1-crop.png top-left
```

### Escaping Stuck Pagers or Prompts

If the screen is stuck inside `less`, `man`, or a running command:
- `key q` (exit `less`/`man`)
- `key ctrl+c` (interrupt foreground process)
- `key esc` then `type -e ':q!\n'` (exit `vim` without saving)

## 2. Transferring Small Scripts/Files Without Network (Base64 + SHA256)

For small text scripts (a few KB), base64 avoids shell quoting and keyboard layout issues:

1. Locally on remote host B, encode `script.sh` as single-line base64 and compute its SHA256.
2. On target A via JetKVM (split into ~500-char chunks if long):
   ```bash
   JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" \
     type -e "printf '%s' '$B64' | base64 -d > /tmp/script.sh && sha256sum /tmp/script.sh\n"
   ```
3. Snapshot and verify the printed SHA256 matches before executing.

## 3. Transferring Large Files or ISOs (Virtual Media)

For packages, archives, or bootable ISOs hosted on an HTTP server reachable by JetKVM (requires user approval before mounting):

```bash
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" media mount-url --mode CDROM http://<host-b>/payload.iso
# On target Linux A: lsblk -> mount /dev/sr0 /mnt
# Always eject when done:
JKVM_PASSWORD_FILE="$SECRET_FILE" $CLI --host "$HOST" media unmount
```

## 4. BIOS / Boot Menu / Recovery

- Many BIOS/UEFI screens ignore absolute mouse coordinates; drive them exclusively with `key` (`f2`, `f12`, `delete`, `esc`, `up`, `down`, `left`, `right`, `enter`).
- Use `key --hold 3000 f12` or repeat `key f2` right after reboot when entering firmware setup.
- Use `wait` to block until a boot loader or login prompt finishes rendering.

## 5. Troubleshooting Quick Checks

- **No HDMI signal on Linux (`amdgpu` / headless boot)**:
  - Check `info` → look at `getVideoState.ready`, `width`, `height`, `fps`.
  - On multi-HDMI AMD mini PCs, one port may use an internal DP→HDMI bridge that conflicts with JetKVM's capture chip; switching to the other HDMI port often fixes it immediately.
  - JetKVM Mini native HDMI capture maxes out at **1080p@30Hz** or **720p@60Hz**.
- **Browser UI says "Connecting to device"**:
  - Expected briefly while the CLI holds the single WebRTC session. Refresh/click the browser tab after the CLI finishes.
