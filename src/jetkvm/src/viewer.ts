export interface ViewerTemplateOptions {
  host: string;
  token: string;
  initialControlMode: "agent" | "user";
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Self-contained single-page HTML viewer for the JetKVM multiplexing proxy.
 * Uses WebCodecs VideoDecoder over WebSocket (AVCC H.264 zero-transcode) with automatic PNG fallback.
 */
export function renderViewerHtml(opts: ViewerTemplateOptions): string {
  const safeHost = escapeHtml(opts.host);
  const bootConfig = JSON.stringify({
    host: opts.host,
    token: opts.token,
    controlMode: opts.initialControlMode,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>JetKVM Live — ${safeHost}</title>
<style>
  :root {
    --bg: #0b0d11;
    --bar: #131720;
    --border: #252c3a;
    --fg: #e6ebf5;
    --muted: #8b95a7;
    --green: #22c55e;
    --amber: #f59e0b;
    --red: #ef4444;
    --blue: #3b82f6;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 12px;
  }
  body { display: flex; flex-direction: column; }
  header {
    height: 40px;
    flex: 0 0 40px;
    background: var(--bar);
    border-bottom: 1px solid var(--border);
    padding: 0 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    user-select: none;
  }
  .group { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--amber);
    flex: 0 0 auto;
  }
  .dot.live { background: var(--green); box-shadow: 0 0 8px rgba(34,197,94,0.6); }
  .dot.err { background: var(--red); }
  .title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pill {
    padding: 2px 7px;
    border-radius: 999px;
    background: #1d2330;
    border: 1px solid var(--border);
    color: var(--muted);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .pill.active {
    background: rgba(59,130,246,0.16);
    border-color: rgba(59,130,246,0.5);
    color: #93c5fd;
  }
  .pill.human {
    background: rgba(245,158,11,0.18);
    border-color: rgba(245,158,11,0.55);
    color: #fcd34d;
  }
  button {
    appearance: none;
    background: #1d2330;
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 9px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  button:hover { background: #262f40; }
  button.primary { background: #1d4ed8; border-color: #2563eb; }
  button.primary:hover { background: #2563eb; }
  button.warn { background: #92400e; border-color: #b45309; }
  button.warn:hover { background: #b45309; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  main {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #000;
    overflow: hidden;
  }
  canvas {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    display: block;
    outline: none;
    background: #000;
  }
  canvas.control { cursor: crosshair; }
  #overlay {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(11,13,17,0.72);
    color: var(--fg);
    font-size: 14px;
    pointer-events: none;
    transition: opacity 0.15s ease;
  }
  #overlay.hidden { opacity: 0; }
  #toast {
    position: absolute;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    max-width: 80%;
    padding: 8px 14px;
    border-radius: 6px;
    background: #7f1d1d;
    border: 1px solid var(--red);
    color: #fff;
    font-size: 13px;
    overflow-wrap: anywhere;
    pointer-events: none;
    z-index: 1;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
<header>
  <div class="group">
    <span id="dot" class="dot"></span>
    <span class="title" id="hostLabel">${safeHost}</span>
    <span class="pill" id="resPill">--</span>
    <span class="pill" id="fpsPill">0 fps</span>
    <span class="pill" id="viewersPill">1 viewer</span>
    <span class="pill hidden" id="agentPill">Agent idle</span>
    <span class="pill human hidden" id="capsPill" title="Caps Lock is on">CAPS</span>
  </div>
  <div class="group">
    <span class="pill" id="modePill">View Only</span>
    <button id="toggleControlBtn" class="primary">Take Control</button>
    <button id="pasteBtn" class="hidden" title="Type clipboard or text via HID macro">Paste</button>
    <button id="cancelBtn" title="Stop the keyboard macro or text being typed">Cancel</button>
    <button id="pliBtn" title="Request fresh keyframe">Refresh</button>
    <button id="fsBtn" title="Toggle fullscreen">Fullscreen</button>
    <button id="cadBtn" class="warn hidden" title="Send Ctrl+Alt+Delete (prompts for confirmation)">Ctrl+Alt+Del</button>
  </div>
</header>
<main id="stage">
  <canvas id="screen" tabindex="0" width="1280" height="720"></canvas>
  <div id="overlay">Connecting to JetKVM stream...</div>
  <div id="toast" class="hidden" role="alert"></div>
</main>
<script>
(() => {
  const BOOT = ${bootConfig};
  const canvas = document.getElementById("screen");
  const ctx = canvas.getContext("2d");
  const overlay = document.getElementById("overlay");
  const dot = document.getElementById("dot");
  const resPill = document.getElementById("resPill");
  const fpsPill = document.getElementById("fpsPill");
  const viewersPill = document.getElementById("viewersPill");
  const agentPill = document.getElementById("agentPill");
  const modePill = document.getElementById("modePill");
  const toggleControlBtn = document.getElementById("toggleControlBtn");
  const pasteBtn = document.getElementById("pasteBtn");
  const cadBtn = document.getElementById("cadBtn");
  const cancelBtn = document.getElementById("cancelBtn");
  const capsPill = document.getElementById("capsPill");
  const toast = document.getElementById("toast");
  const pliBtn = document.getElementById("pliBtn");
  const fsBtn = document.getElementById("fsBtn");
  const stage = document.getElementById("stage");

  let ws = null;
  let decoder = null;
  let waitingForKeyframe = true;
  let controlMode = BOOT.controlMode || "agent";
  let connected = false;
  let videoReady = false;
  let videoHasSignal = true;
  let useFallback = typeof VideoDecoder === "undefined";
  let fallbackTimer = null;
  let framesThisSec = 0;
  let lastFpsAt = performance.now();
  let lastDecodedAt = 0;
  let lastRecoverAt = 0;
  let lastConfig = null;
  let lastConfigKey = "";

  // Track currently pressed keys for HID keyboardReport
  const pressedKeys = new Set();
  let pressedMods = 0;

  // Browser KeyboardEvent.code -> USB HID usage ID
  const CODE_TO_HID = {
    KeyA:0x04,KeyB:0x05,KeyC:0x06,KeyD:0x07,KeyE:0x08,KeyF:0x09,KeyG:0x0a,KeyH:0x0b,
    KeyI:0x0c,KeyJ:0x0d,KeyK:0x0e,KeyL:0x0f,KeyM:0x10,KeyN:0x11,KeyO:0x12,KeyP:0x13,
    KeyQ:0x14,KeyR:0x15,KeyS:0x16,KeyT:0x17,KeyU:0x18,KeyV:0x19,KeyW:0x1a,KeyX:0x1b,
    KeyY:0x1c,KeyZ:0x1d,
    Digit1:0x1e,Digit2:0x1f,Digit3:0x20,Digit4:0x21,Digit5:0x22,Digit6:0x23,
    Digit7:0x24,Digit8:0x25,Digit9:0x26,Digit0:0x27,
    Enter:0x28,Escape:0x29,Backspace:0x2a,Tab:0x2b,Space:0x2c,
    Minus:0x2d,Equal:0x2e,BracketLeft:0x2f,BracketRight:0x30,Backslash:0x31,
    Semicolon:0x33,Quote:0x34,Backquote:0x35,Comma:0x36,Period:0x37,Slash:0x38,
    CapsLock:0x39,
    F1:0x3a,F2:0x3b,F3:0x3c,F4:0x3d,F5:0x3e,F6:0x3f,
    F7:0x40,F8:0x41,F9:0x42,F10:0x43,F11:0x44,F12:0x45,
    PrintScreen:0x46,ScrollLock:0x47,Pause:0x48,Insert:0x49,Home:0x4a,PageUp:0x4b,
    Delete:0x4c,End:0x4d,PageDown:0x4e,ArrowRight:0x4f,ArrowLeft:0x50,ArrowDown:0x51,ArrowUp:0x52,
    NumLock:0x53,NumpadDivide:0x54,NumpadMultiply:0x55,NumpadSubtract:0x56,NumpadAdd:0x57,
    NumpadEnter:0x58,Numpad1:0x59,Numpad2:0x5a,Numpad3:0x5b,Numpad4:0x5c,Numpad5:0x5d,
    Numpad6:0x5e,Numpad7:0x5f,Numpad8:0x60,Numpad9:0x61,Numpad0:0x62,NumpadDecimal:0x63,
    IntlBackslash:0x64,ContextMenu:0x65
  };
  const CODE_TO_MOD = {
    ControlLeft:0x01,ShiftLeft:0x02,AltLeft:0x04,MetaLeft:0x08,
    ControlRight:0x10,ShiftRight:0x20,AltRight:0x40,MetaRight:0x80
  };

  function setOverlay(text) {
    if (!text) {
      overlay.classList.add("hidden");
    } else {
      overlay.textContent = text;
      overlay.classList.remove("hidden");
    }
  }

  let toastTimer = null;
  function showError(message) {
    toast.textContent = message;
    toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add("hidden"), 6000);
  }

  function updateControlUi() {
    const isUser = controlMode === "user";
    modePill.textContent = isUser ? "Interactive (Human)" : "View Only (Agent)";
    modePill.className = isUser ? "pill human" : "pill";
    toggleControlBtn.textContent = isUser ? "Return to Agent" : "Take Control";
    toggleControlBtn.className = isUser ? "warn" : "primary";
    pasteBtn.classList.toggle("hidden", !isUser);
    cadBtn.classList.toggle("hidden", !isUser);
    canvas.classList.toggle("control", isUser);
    if (isUser) {
      canvas.focus();
    } else {
      releaseAllKeys();
    }
  }

  function wsSend(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function releaseAllKeys() {
    if (pressedMods !== 0 || pressedKeys.size > 0) {
      pressedMods = 0;
      pressedKeys.clear();
      wsSend({ type: "keyState", modifier: 0, keys: [] });
    }
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function resetDecoder() {
    if (decoder) {
      try { decoder.close(); } catch {}
      decoder = null;
    }
    waitingForKeyframe = true;
    lastConfigKey = "";
  }

  function recoverDecoder(forceRecreate = false) {
    if (useFallback) return;
    const now = performance.now();
    if (!forceRecreate && now - lastRecoverAt < 250) return;
    lastRecoverAt = now;
    waitingForKeyframe = true;
    if (lastConfig && (forceRecreate || !decoder || decoder.state !== "configured")) {
      lastConfigKey = "";
      void configureDecoder(lastConfig, true);
    } else {
      wsSend({ type: "pli" });
    }
  }

  function startPngFallback() {
    if (fallbackTimer) return;
    useFallback = true;
    resetDecoder();
    fpsPill.textContent = "PNG fallback";
    const tick = async () => {
      try {
        const q = BOOT.token ? ("?token=" + encodeURIComponent(BOOT.token) + "&t=" + Date.now()) : ("?t=" + Date.now());
        const res = await fetch("/api/snap.png" + q);
        if (res.ok) {
          const blob = await res.blob();
          const bmp = await createImageBitmap(blob);
          if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
            canvas.width = bmp.width;
            canvas.height = bmp.height;
          }
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
          videoReady = true;
          setOverlay("");
        }
      } catch {}
    };
    tick();
    fallbackTimer = setInterval(tick, 600);
  }

  async function configureDecoder(cfg, force = false) {
    if (useFallback) return;
    lastConfig = cfg;
    const key = cfg.codec + ":" + cfg.avcc;
    if (!force && decoder && decoder.state === "configured" && lastConfigKey === key) return;
    lastConfigKey = key;

    const description = base64ToBytes(cfg.avcc);
    const config = {
      codec: cfg.codec,
      description,
      optimizeForLatency: true,
    };

    try {
      const support = await VideoDecoder.isConfigSupported(config);
      if (!support.supported) {
        startPngFallback();
        return;
      }
    } catch {
      startPngFallback();
      return;
    }

    if (decoder) {
      try { decoder.close(); } catch {}
    }
    waitingForKeyframe = true;
    decoder = new VideoDecoder({
      output(frame) {
        const w = frame.displayWidth || frame.codedWidth;
        const h = frame.displayHeight || frame.codedHeight;
        if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
          canvas.width = w;
          canvas.height = h;
          resPill.textContent = w + "x" + h;
        }
        ctx.drawImage(frame, 0, 0, w, h);
        frame.close();
        videoReady = true;
        lastDecodedAt = performance.now();
        setOverlay("");
        framesThisSec++;
      },
      error() {
        // WebCodecs permanently transitions VideoDecoder to "closed" on decode errors;
        // immediately recreate and reconfigure from lastConfig and request a fresh IDR keyframe.
        recoverDecoder(true);
      },
    });
    decoder.configure(config);
    wsSend({ type: "pli" });
  }

  function handleVideoFrame(buf) {
    if (useFallback) return;
    if (!decoder || decoder.state !== "configured") {
      if (lastConfig) recoverDecoder(true);
      return;
    }
    const view = new DataView(buf);
    if (buf.byteLength <= 5) return;
    const flags = view.getUint8(0);
    const isKey = (flags & 1) !== 0;
    const tsMs = view.getUint32(1, true);
    const sample = new Uint8Array(buf, 5);

    if (waitingForKeyframe) {
      if (!isKey) return;
      waitingForKeyframe = false;
    } else if (!isKey && decoder.decodeQueueSize > 8) {
      waitingForKeyframe = true;
      wsSend({ type: "pli" });
      return;
    }

    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? "key" : "delta",
          timestamp: tsMs * 1000,
          data: sample,
        }),
      );
    } catch {
      recoverDecoder(true);
    }
  }

  // Periodic FPS refresh & stall watchdog so frozen decoders self-heal automatically
  setInterval(() => {
    if (useFallback) return;
    const now = performance.now();
    const dt = Math.max(1, now - lastFpsAt);
    const fps = Math.round((framesThisSec * 1000) / dt);
    fpsPill.textContent = fps + " fps";
    framesThisSec = 0;
    lastFpsAt = now;

    if (connected && videoHasSignal && !document.hidden) {
      if (decoder && decoder.state !== "configured" && lastConfig) {
        recoverDecoder(true);
      } else if (lastDecodedAt > 0 && now - lastDecodedAt > 2500) {
        recoverDecoder(false);
      }
    }
  }, 1000);

  function handleStatus(msg) {
    connected = Boolean(msg.connected);
    videoHasSignal = !(msg.video && msg.video.ready === false);
    dot.className = "dot " + (connected ? "live" : "err");
    if (msg.video && msg.video.width && msg.video.height) {
      resPill.textContent = msg.video.width + "x" + msg.video.height;
    }
    if (typeof msg.viewers === "number") {
      viewersPill.textContent = msg.viewers + (msg.viewers === 1 ? " viewer" : " viewers");
    }
    if (msg.controlMode && msg.controlMode !== controlMode) {
      controlMode = msg.controlMode;
      updateControlUi();
    }
    if (msg.agentActivity) {
      agentPill.textContent = "Agent: " + msg.agentActivity;
      agentPill.className = "pill active";
    } else {
      agentPill.className = "pill hidden";
    }
    if (!connected) {
      setOverlay(msg.error ? ("Reconnecting to JetKVM (" + msg.error + ")...") : "Reconnecting to JetKVM...");
    } else if (msg.video && msg.video.ready === false) {
      setOverlay("No HDMI signal detected");
    } else if (!videoReady) {
      setOverlay("Waiting for keyframe...");
    }
  }

  function connectWs() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const q = BOOT.token ? ("?token=" + encodeURIComponent(BOOT.token)) : "";
    ws = new WebSocket(proto + "//" + location.host + "/ws" + q);
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      if (useFallback) startPngFallback();
      wsSend({ type: "pli" });
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === "config") {
          void configureDecoder(msg);
        } else if (msg.type === "status") {
          handleStatus(msg);
        } else if (msg.type === "error") {
          showError(msg.message || "Command failed");
        } else if (msg.type === "led") {
          capsPill.classList.toggle("hidden", !msg.capsLock);
        }
      } else if (ev.data instanceof ArrayBuffer) {
        handleVideoFrame(ev.data);
      }
    };
    ws.onclose = () => {
      dot.className = "dot err";
      setOverlay("Disconnected from local proxy — reconnecting...");
      resetDecoder();
      setTimeout(connectWs, 1500);
    };
  }

  // Toolbar controls
  toggleControlBtn.addEventListener("click", () => {
    const next = controlMode === "user" ? "agent" : "user";
    wsSend({ type: "setControlMode", mode: next });
  });
  cancelBtn.addEventListener("click", () => {
    wsSend({ type: "cancelMacro" });
  });
  pliBtn.addEventListener("click", () => {
    recoverDecoder(true);
  });
  fsBtn.addEventListener("click", () => {
    if (!document.fullscreenElement) {
      void stage.requestFullscreen?.();
    } else {
      void document.exitFullscreen?.();
    }
  });
  cadBtn.addEventListener("click", () => {
    if (controlMode !== "user") return;
    if (!window.confirm("Send Ctrl+Alt+Delete to the target machine?")) return;
    wsSend({ type: "combo", combos: ["ctrl+alt+delete"] });
  });
  pasteBtn.addEventListener("click", () => {
    if (controlMode !== "user") return;
    const text = window.prompt("Text to type via USB HID macro (ASCII):");
    if (text) wsSend({ type: "paste", text });
  });

  // Keyboard forwarding (only when controlMode === "user")
  window.addEventListener("keydown", (ev) => {
    if (controlMode !== "user") return;
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
    const mod = CODE_TO_MOD[ev.code];
    const hid = CODE_TO_HID[ev.code];
    if (mod === undefined && hid === undefined) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (mod !== undefined) pressedMods |= mod;
    if (hid !== undefined && pressedKeys.size < 6) pressedKeys.add(hid);
    wsSend({ type: "keyState", modifier: pressedMods, keys: Array.from(pressedKeys) });
  }, true);

  window.addEventListener("keyup", (ev) => {
    if (controlMode !== "user") return;
    const mod = CODE_TO_MOD[ev.code];
    const hid = CODE_TO_HID[ev.code];
    if (mod === undefined && hid === undefined) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (mod !== undefined) pressedMods &= ~mod;
    if (hid !== undefined) pressedKeys.delete(hid);
    wsSend({ type: "keyState", modifier: pressedMods, keys: Array.from(pressedKeys) });
  }, true);

  window.addEventListener("blur", releaseAllKeys);

  // Pointer forwarding (only when controlMode === "user")
  let lastMoveSent = 0;
  function mapPointer(ev) {
    const r = canvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const nx = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    const ny = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
    // Map DOM buttons bitmask (1=left, 2=right, 4=middle) directly to HID pointer buttons
    const buttons = ev.buttons & 0x07;
    return { xAbs: Math.round(nx * 32767), yAbs: Math.round(ny * 32767), buttons };
  }

  canvas.addEventListener("pointermove", (ev) => {
    if (controlMode !== "user") return;
    const now = performance.now();
    if (now - lastMoveSent < 16) return;
    lastMoveSent = now;
    const p = mapPointer(ev);
    if (p) wsSend({ type: "pointer", ...p });
  });
  canvas.addEventListener("pointerdown", (ev) => {
    if (controlMode !== "user") return;
    canvas.focus();
    ev.preventDefault();
    const p = mapPointer(ev);
    if (p) wsSend({ type: "pointer", ...p });
  });
  canvas.addEventListener("pointerup", (ev) => {
    if (controlMode !== "user") return;
    ev.preventDefault();
    const p = mapPointer(ev);
    if (p) wsSend({ type: "pointer", ...p });
  });
  canvas.addEventListener("contextmenu", (ev) => {
    if (controlMode === "user") ev.preventDefault();
  });
  canvas.addEventListener("wheel", (ev) => {
    if (controlMode !== "user") return;
    ev.preventDefault();
    const dy = ev.deltaY < 0 ? 1 : ev.deltaY > 0 ? -1 : 0;
    if (dy !== 0) wsSend({ type: "wheel", wheelY: dy });
  }, { passive: false });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      recoverDecoder(false);
    }
  });

  updateControlUi();
  connectWs();
})();
</script>
</body>
</html>`;
}
