import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { normalizeTargetOs } from "./hangul.js";
import {
  Globals,
  RpcCaller,
  Target,
  UsageError,
  armSignals,
  asUsage,
  errorMessage,
  expectArgs,
  isUnknownMethod,
  note,
  parseArgs,
  parseDurationMs,
  printJson,
  readPassword,
  resolveTarget,
  withRpc,
} from "./cli-common.js";
import { uploadStorageFileHttp } from "./http-api.js";
import { buildIso9660Image, collectIsoEntriesFromPath, detectOutboundIpv4, startEphemeralIsoServer } from "./iso9660.js";
import { DeviceProfile, defaultProfilesPath, loadProfileStore, removeProfile, upsertProfile, validateProfile } from "./profiles.js";
import { ControlMode, JetKvmProxyServer, discoverRunningProxy } from "./proxy.js";
import { VideoState, fetchDeviceStatus, loginLocal } from "./session.js";

export async function cmdStatus(g: Globals): Promise<void> {
  printJson(await fetchDeviceStatus(resolveTarget(g).baseUrl, Math.min(g.timeoutMs, 8000)));
}

// ---------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------

export async function cmdServe(g: Globals, args: string[]): Promise<void> {
  const target = resolveTarget(g);
  const host = target.baseUrl;
  const discover = () => discoverRunningProxy(target.baseUrl, target.deviceId);
  const sub = args[0];

  if (sub === "status") {
    const found = await discover();
    printJson(found ? { running: true, ...(await found.client.health(2000)) } : { running: false, host });
    return;
  }
  if (sub === "stop") {
    const found = await discover();
    if (!found) {
      printJson({ stopped: false, host, reason: "not running" });
      return;
    }
    await found.client.shutdown(5000);
    printJson({ stopped: true, host, pid: found.entry.pid });
    return;
  }
  if (sub === "control") {
    const mode = args[1];
    if (mode !== "agent" && mode !== "user") throw new UsageError("Usage: serve control agent|user");
    const found = await discover();
    if (!found) throw new Error(`No running proxy found for ${host}`);
    await found.client.setControlMode(mode);
    printJson({ ok: true, controlMode: mode });
    return;
  }

  const p = parseArgs("serve", args, {
    values: { port: "p", bind: "", "idle-timeout": "", "connect-retries": "" },
    bools: { "no-token": "", control: "" },
  });
  if (p.pos.length > 0) throw new UsageError(`Unknown serve subcommand: ${p.pos[0]}`);
  const port = p.int("port", 0, 65_535, 0);
  const idleTimeoutMs = p.duration("idle-timeout") ?? 30 * 60_000;
  const initialConnectRetries = p.int("connect-retries", 0, 100);
  const controlMode: ControlMode = p.has("control") ? "user" : "agent";

  const existing = await discover();
  if (existing) {
    printJson({ ...(await existing.client.health(2000)), alreadyRunning: true });
    return;
  }
  const server = new JetKvmProxyServer({
    baseUrl: target.baseUrl,
    password: readPassword(target),
    port,
    bind: p.str("bind") ?? "127.0.0.1",
    idleTimeoutMs,
    timeoutMs: g.timeoutMs,
    noToken: p.has("no-token"),
    initialControlMode: controlMode,
    verbose: g.verbose,
    deviceId: target.deviceId,
    lockKey: target.lockKey,
    initialConnectRetries,
  });
  const entry = await server.start();
  printJson({
    url: entry.url,
    port: entry.port,
    bind: entry.bind,
    host: entry.host,
    pid: entry.pid,
    controlMode,
    idleTimeoutMs,
  });

  const onSignal = () => void server.stop();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  await server.waitUntilStopped();
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
}

// ---------------------------------------------------------------------------
// Plain RPC commands
// ---------------------------------------------------------------------------

export async function cmdInfo(g: Globals): Promise<void> {
  // The last three are missing on some firmware (0.5.26 has no getKeyboardTargetSystem).
  const methods = [
    "getDeviceID",
    "getLocalVersion",
    "getVideoState",
    "getUSBState",
    "getUsbDevices",
    "getKeyboardLayout",
    "getVirtualMediaState",
    "getDeviceCapabilities",
    "getKeyboardTargetSystem",
    "getKeyboardLedState",
  ];
  await withRpc(g, async (client) => {
    const result: Record<string, unknown> = {};
    let firstError: unknown;
    let succeeded = 0;
    for (const method of methods) {
      try {
        result[method] = await client.rpc(method);
        succeeded++;
      } catch (err) {
        firstError ??= err;
        result[method] = { error: errorMessage(err) };
      }
    }
    if (succeeded === 0) throw firstError;
    printJson(result, true);
  });
}

export async function cmdRpc(g: Globals, args: string[]): Promise<void> {
  const [method, json] = args;
  if (!method) throw new UsageError("Usage: rpc METHOD [JSON_PARAMS]");
  let params: Record<string, unknown> | undefined;
  if (json) {
    try {
      params = JSON.parse(json) as Record<string, unknown>;
    } catch {
      throw new UsageError("RPC params must be valid JSON");
    }
  }
  await withRpc(g, async (client) => printJson((await client.rpc(method, params, g.timeoutMs)) ?? null, true));
}

export async function cmdWake(g: Globals, args: string[]): Promise<void> {
  expectArgs(parseArgs("wake", args), 0, 0, "wake");
  await withRpc(g, (client) => client.rpc("wakeHost"));
  printJson({ ok: true });
}

export async function cmdJiggler(g: Globals, args: string[]): Promise<void> {
  const sub = args[0] ?? "status";
  const p = parseArgs(`jiggler ${sub}`, args.slice(1), {
    values: sub === "config" ? { inactivity: "", jitter: "" } : {},
  });
  if (!["status", "on", "off", "config"].includes(sub) || p.pos.length > 0) {
    throw new UsageError("Usage: jiggler status|on|off|config [--inactivity SECONDS] [--jitter PERCENT]");
  }
  const inactivity = p.int("inactivity", 1, 86_400);
  const jitter = p.int("jitter", 0, 100);

  await withRpc(g, async (client) => {
    if (sub === "on" || sub === "off") {
      await client.rpc("setJigglerState", { enabled: sub === "on" });
      printJson({ ok: true, enabled: sub === "on" });
      return;
    }
    if (sub === "status") {
      const enabled = await client.rpc("getJigglerState");
      printJson({ enabled, config: await client.rpc("getJigglerConfig").catch(() => null) });
      return;
    }
    // The device replaces the whole config, so keep its schedule and the fields that were not given.
    const config = { ...(await client.rpc<Record<string, unknown>>("getJigglerConfig")) };
    if (inactivity !== undefined) config.inactivity_limit_seconds = inactivity;
    if (jitter !== undefined) config.jitter_percentage = jitter;
    if (inactivity !== undefined || jitter !== undefined) {
      await client.rpc("setJigglerConfig", { jigglerConfig: config });
    }
    printJson({ config });
  });
}

const isMac = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/i.test(v);

function parseWolDevices(raw: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError("wol set requires valid JSON");
  }
  const devices = Array.isArray(parsed) ? parsed : (parsed as { devices?: unknown } | null)?.devices;
  const valid = (d: unknown) => {
    const { name, macAddress } = (d ?? {}) as { name?: unknown; macAddress?: unknown };
    return typeof name === "string" && name !== "" && isMac(macAddress);
  };
  if (!Array.isArray(devices) || !devices.every(valid)) {
    throw new UsageError('wol set expects [{"name":"pc","macAddress":"aa:bb:cc:dd:ee:ff"}, ...]');
  }
  return devices;
}

export async function cmdWol(g: Globals, args: string[]): Promise<void> {
  const [sub, value] = args;
  if (sub === "list" && args.length === 1) {
    await withRpc(g, async (client) => printJson((await client.rpc("getWakeOnLanDevices")) ?? [], true));
  } else if (sub === "send" && args.length === 2) {
    if (!isMac(value)) throw new UsageError("Invalid MAC address (expected aa:bb:cc:dd:ee:ff)");
    await withRpc(g, (client) => client.rpc("sendWOLMagicPacket", { macAddress: value }));
    printJson({ ok: true, macAddress: value });
  } else if (sub === "set" && args.length === 2) {
    const devices = parseWolDevices(value);
    await withRpc(g, (client) => client.rpc("setWakeOnLanDevices", { params: { devices } }));
    printJson({ ok: true, devices });
  } else {
    throw new UsageError("Usage: wol list | wol send MAC | wol set JSON");
  }
}

type EdidPreset = { name: string; edid: string };

export async function cmdDisplay(g: Globals, args: string[]): Promise<void> {
  const sub = args[0] ?? "status";
  if (!["status", "presets", "set", "reset"].includes(sub)) throw new UsageError(`Unknown display subcommand: ${sub}`);
  if (sub === "set" && !args[1]) throw new UsageError("Usage: display set <PRESET|HEX>");
  await withRpc(g, async (client) => {
    const getPresets = () => client.rpc<EdidPreset[]>("getEDIDPresets");
    if (sub === "status") {
      const [video, edid, presets] = await Promise.all([
        client.rpc<VideoState>("getVideoState"),
        client.rpc<string>("getEDID"),
        getPresets().catch((): EdidPreset[] => []),
      ]);
      const match = presets.find((p) => p.edid.toLowerCase() === edid.toLowerCase());
      printJson({ video, preset: match?.name ?? "Custom", edid }, true);
    } else if (sub === "presets") {
      printJson(await getPresets(), true);
    } else if (sub === "reset") {
      const presets = await getPresets();
      const def = presets.find((p) => p.name.toLowerCase().includes("default")) ?? presets[0];
      if (!def) throw new Error("No EDID presets available");
      await client.rpc("setEDID", { edid: def.edid });
      printJson({ preset: def.name });
    } else {
      const wanted = args[1];
      let edid = wanted;
      if (!/^[0-9a-fA-F]{256,}$/.test(wanted)) {
        const presets = await getPresets();
        const match = presets.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
        if (!match) {
          throw new UsageError(`Unknown EDID preset "${wanted}". Available: ${presets.map((p) => p.name).join(", ")}`);
        }
        edid = match.edid;
      }
      await client.rpc("setEDID", { edid });
      printJson({ ok: true });
    }
  });
}

// ---------------------------------------------------------------------------
// Virtual media
// ---------------------------------------------------------------------------

type MediaMode = "CDROM" | "Disk";

function parseMode(raw: string | undefined): MediaMode {
  const mode = raw ?? "CDROM";
  if (mode !== "CDROM" && mode !== "Disk") throw new UsageError("The media mode must be CDROM or Disk");
  return mode;
}

/** The mode of a command that takes it as `-m MODE` or as its second argument. */
function modeArg(p: ReturnType<typeof parseArgs>): MediaMode {
  const [flag, positional] = [p.str("mode"), p.pos[1]];
  if (flag !== undefined && positional !== undefined && flag !== positional) throw new UsageError("Two media modes were given");
  return parseMode(flag ?? positional);
}

function requireHttpUrl(raw: string): string {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    // Reported below.
  }
  if (!url?.hostname || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new UsageError("The media URL must be a valid http:// or https:// URL");
  }
  return raw;
}

function requireStorageName(name: string): string {
  if (!name || name === "." || name === ".." || /[/\\\x00-\x1f]/.test(name)) {
    throw new UsageError("The storage file name must not be empty or contain slashes or control characters");
  }
  return name;
}

const MEDIA_USAGE = `media status
  media mount-url URL [CDROM|Disk]
  media unmount
  media push FILE_OR_DIR [--mode CDROM|Disk] [--volume-id ID] [--bind IP] [--advertise-host IP] [--port N] [--hold DUR]
  media upload FILE [--name NAME]
  media mount-storage NAME [CDROM|Disk]
  media delete NAME
  media download URL NAME
  media download-status
  media download-cancel`;

export async function cmdMedia(g: Globals, args: string[]): Promise<void> {
  const [sub = "status", ...rest] = args;
  const plain = (min: number, max: number, values: Record<string, string> = {}) => {
    const p = parseArgs(`media ${sub}`, rest, { values });
    expectArgs(p, min, max, MEDIA_USAGE);
    return p;
  };
  switch (sub) {
    case "status":
      plain(0, 0);
      await withRpc(g, async (client) => {
        // These fail e.g. without a TF card, which is not the same as empty storage.
        const asError = (err: unknown) => ({ error: errorMessage(err) });
        const [mounted, space, files] = await Promise.all([
          client.rpc("getVirtualMediaState"),
          client.rpc("getStorageSpace").catch(asError),
          client.rpc("listStorageFiles").catch(asError),
        ]);
        printJson({ mounted, space, files }, true);
      });
      return;
    case "mount-url": {
      const p = plain(1, 2, { mode: "m" });
      const url = requireHttpUrl(p.pos[0]);
      const mode = modeArg(p);
      await withRpc(g, async (client) => {
        await checkMountUrl(client, url);
        await client.rpc("mountWithHTTP", { url, mode }, g.timeoutMs);
      });
      printJson({ mounted: url, mode });
      return;
    }
    case "unmount":
      plain(0, 0);
      await withRpc(g, (client) => client.rpc("unmountImage"));
      printJson({ unmounted: true });
      return;
    case "push":
      await mediaPush(g, rest);
      return;
    case "upload":
      await mediaUpload(g, rest);
      return;
    case "mount-storage": {
      const p = plain(1, 2, { mode: "m" });
      const filename = requireStorageName(p.pos[0]);
      const mode = modeArg(p);
      await withRpc(g, (client) => client.rpc("mountWithStorage", { filename, mode }, g.timeoutMs));
      printJson({ mounted: filename, mode });
      return;
    }
    case "delete": {
      const filename = requireStorageName(plain(1, 1).pos[0]);
      await withRpc(g, (client) => client.rpc("deleteStorageFile", { filename }));
      printJson({ deleted: filename });
      return;
    }
    case "download": {
      const p = plain(2, 2);
      const url = requireHttpUrl(p.pos[0]);
      const filename = requireStorageName(p.pos[1]);
      const state = await withRpc(g, (client) => client.rpc("startStorageDownload", { url, filename }, g.timeoutMs));
      printJson({ started: true, filename, state: state ?? null });
      return;
    }
    case "download-status":
      plain(0, 0);
      await withRpc(g, async (client) => printJson((await client.rpc("getStorageDownloadState")) ?? null, true));
      return;
    case "download-cancel":
      plain(0, 0);
      await withRpc(g, (client) => client.rpc("cancelStorageDownload"));
      printJson({ cancelled: true });
      return;
    default:
      throw new UsageError(`Unknown media subcommand: ${sub}\nUsage: ${MEDIA_USAGE}`);
  }
}

async function checkMountUrl(client: RpcCaller, url: string): Promise<void> {
  let info: { usable?: boolean; reason?: string } | null;
  try {
    info = await client.rpc("checkMountUrl", { url });
  } catch (err) {
    if (isUnknownMethod(err)) return;
    throw err;
  }
  if (info?.usable === false) throw new Error(`The device cannot use this URL: ${info.reason ?? "unknown reason"}`);
}

/** The local address that the device can fetch from. */
async function outboundAddress(target: Target): Promise<string> {
  const host = new URL(target.baseUrl).hostname;
  if (net.isIPv4(host)) return detectOutboundIpv4(host);
  try {
    return detectOutboundIpv4((await dns.lookup(host, { family: 4 })).address);
  } catch {
    return detectOutboundIpv4(host);
  }
}

/** Unmount our image, but nothing else: media from the device's storage has no URL. Fails if the state is unknown. */
async function unmountOurs(client: RpcCaller, url: string): Promise<boolean> {
  const state = await client.rpc<{ url?: string } | null>("getVirtualMediaState");
  if (state?.url !== url) return false;
  await client.rpc("unmountImage");
  return true;
}

async function mediaPush(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("media push", args, {
    values: { mode: "m", "volume-id": "", bind: "", "advertise-host": "", port: "", hold: "" },
  });
  expectArgs(p, 1, 1, MEDIA_USAGE);
  const mode = parseMode(p.str("mode"));
  const holdMs = p.has("hold") ? parseDurationMs(p.str("hold")!) : undefined;
  const port = p.int("port", 0, 65_535);
  const source = p.pos[0];
  if (!fs.existsSync(source)) throw new UsageError(`No such file or directory: ${source}`);
  const target = resolveTarget(g);
  if (/\.(iso|img)$/i.test(source)) {
    note("the image will be wrapped as a file inside a new ISO; to boot from it, use `media upload` and `media mount-storage`");
  }
  const entries = await collectIsoEntriesFromPath(source);
  const image = asUsage(() => buildIso9660Image(entries, { volumeId: p.str("volume-id") }));

  let [bind, advertiseHost] = [p.str("bind"), p.str("advertise-host")];
  if (!advertiseHost && (bind === undefined || bind === "0.0.0.0" || bind === "::")) {
    advertiseHost = await outboundAddress(target);
    bind ??= advertiseHost;
  }
  // Armed before mounting, so that an early Ctrl-C still unmounts.
  const signals = armSignals();
  const server = await startEphemeralIsoServer(image, { bind, advertiseHost, port, filename: path.basename(path.resolve(source)) });
  const { url } = server;
  try {
    // Each step connects on its own, so other commands can use the device while the image is mounted.
    try {
      await withRpc(g, (client) => client.rpc("mountWithHTTP", { url, mode }, g.timeoutMs));
    } catch (err) {
      // After a timeout the device may still have mounted it.
      if (server.requestCount() > 0) {
        await withRpc(g, (client) => unmountOurs(client, url)).catch(() => undefined);
      }
      throw err;
    }
    printJson({ mounted: url, mode, files: entries.length, sizeBytes: server.sizeBytes, sha256: server.sha256, holdMs });
    if (holdMs === undefined) note("serving the image until Ctrl-C; it is unmounted on exit");
    await signals.wait(holdMs);
    let unmounted: boolean;
    try {
      unmounted = await withRpc(g, (client) => unmountOurs(client, url));
    } catch (err) {
      throw new Error(
        `Could not unmount the image (${errorMessage(err)}); if \`media status\` still shows ${url}, run \`media unmount\``,
      );
    }
    printJson({ unmounted, requests: server.requestCount() });
  } finally {
    await server.close();
    signals.dispose();
  }
}

async function mediaUpload(g: Globals, args: string[]): Promise<void> {
  const p = parseArgs("media upload", args, { values: { name: "" } });
  expectArgs(p, 1, 1, MEDIA_USAGE);
  const filePath = p.pos[0];
  const filename = requireStorageName(p.str("name") ?? path.basename(filePath));
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new UsageError(`Not a regular file: ${filePath}`);
  const target = resolveTarget(g);
  note("the JetKVM Mini needs a TF card for storage, and the Mini W pauses its video during an upload");

  await withRpc(g, async (client, session) => {
    const started = await client.rpc<{ alreadyUploadedBytes?: number; dataChannel: string }>(
      "startStorageFileUpload",
      { filename, size: stat.size },
      g.timeoutMs,
    );
    if (!started?.dataChannel) throw new Error("The device did not return an upload ID");
    const offset = started.alreadyUploadedBytes ?? 0;
    if (offset > 0) {
      note(
        `resuming at byte ${offset} of an earlier partial upload; if that was a different file, ` +
          `run \`media delete ${filename}.incomplete\` and upload again`,
      );
    }
    // The upload endpoint takes the login cookie, not an API token.
    const password = readPassword(target);
    const cookie = session?.getAuthCookie() ?? (password ? await loginLocal(target.baseUrl, password) : "");
    let shown = -1;
    const { bytesSent } = await uploadStorageFileHttp({
      baseUrl: target.baseUrl,
      cookie,
      uploadId: started.dataChannel,
      filePath,
      offset,
      onProgress: (sent, total) => {
        const step = Math.floor((sent / total) * 10);
        if (g.verbose && step !== shown) note(`uploaded ${step * 10}%`);
        shown = step;
      },
    });
    printJson({ uploaded: filename, sizeBytes: stat.size, bytesSent, resumedFrom: offset });
  });
}

// ---------------------------------------------------------------------------
// Device profiles
// ---------------------------------------------------------------------------

const DEVICE_USAGE = `device list
  device show NAME
  device add NAME --host URL [--device-id ID] [--os linux|macos|windows] [-l LAYOUT] [--password-file PATH]
             [--token-file PATH] [--notes TEXT] [--default]
  device remove NAME`;

export function cmdDevice(g: Globals, args: string[]): void {
  const [sub, ...rest] = args;
  const p = parseArgs(`device ${sub ?? ""}`.trim(), rest, {
    values:
      sub === "add"
        ? { "device-id": "", os: "", layout: "l", "password-file": "", "token-file": "", notes: "" }
        : {},
    bools: sub === "add" ? { default: "" } : {},
  });
  const nameArg = () => {
    expectArgs(p, 1, 1, DEVICE_USAGE);
    return p.pos[0];
  };
  if (sub === "list") {
    expectArgs(p, 0, 0, DEVICE_USAGE);
    const store = loadProfileStore();
    printJson({ path: defaultProfilesPath(), defaultDevice: store.defaultDevice ?? null, devices: Object.values(store.devices) }, true);
  } else if (sub === "show") {
    const name = nameArg();
    const store = loadProfileStore();
    if (!Object.hasOwn(store.devices, name)) throw new Error(`Unknown device "${name}"`);
    printJson({ ...store.devices[name], default: store.defaultDevice === name }, true);
  } else if (sub === "add") {
    const name = nameArg();
    if (g.token !== undefined) throw new UsageError("Tokens are never stored; save the token in a file and use --token-file");
    if (!g.host) throw new UsageError("device add requires --host URL");
    const os = p.str("os");
    const profile: DeviceProfile = {
      name,
      host: g.host,
      deviceId: p.str("device-id"),
      targetOs: os === undefined ? undefined : asUsage(() => normalizeTargetOs(os)),
      keyboardLayout: p.str("layout"),
      passwordFile: absoluteIfRelative(p.str("password-file")),
      tokenFile: absoluteIfRelative(p.str("token-file")),
      notes: p.str("notes"),
    };
    asUsage(() => validateProfile(profile));
    const store = upsertProfile(profile, { setDefault: p.has("default") });
    printJson({ saved: name, default: store.defaultDevice === name, path: defaultProfilesPath() });
  } else if (sub === "remove") {
    const name = nameArg();
    if (!removeProfile(name).removed) throw new Error(`Unknown device "${name}"`);
    printJson({ removed: name });
  } else {
    throw new UsageError(`Usage: ${DEVICE_USAGE}`);
  }
}

/** `./x` would depend on the directory of each later command. Anything else is left to validateProfile. */
function absoluteIfRelative(file: string | undefined): string | undefined {
  return file !== undefined && /^\.{1,2}[\\/]/.test(file) ? path.resolve(file) : file;
}
