import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeBaseUrl } from "./session.js";

/**
 * Device metadata only. Passwords and API tokens are never stored here;
 * `passwordFile` / `tokenFile` merely point at files the user manages.
 */
export interface DeviceProfile {
  name: string;
  host: string;
  deviceId?: string;
  targetOs?: "linux" | "macos" | "windows";
  keyboardLayout?: string;
  passwordFile?: string;
  tokenFile?: string;
  notes?: string;
}

export interface ProfileStore {
  version: 1;
  defaultDevice?: string;
  devices: Record<string, DeviceProfile>;
}

const PROFILE_FIELDS = new Set([
  "name",
  "host",
  "deviceId",
  "targetOs",
  "keyboardLayout",
  "passwordFile",
  "tokenFile",
  "notes",
]);
const TARGET_OSES = new Set(["linux", "macos", "windows"]);
const API_TOKEN = /jk_[A-Za-z0-9_-]{8,}/;

export function defaultProfilesPath(): string {
  return process.env.JKVM_CONFIG || path.join(os.homedir(), ".config", "jetkvm", "profiles.json");
}

/** Expand a leading `~/`, which profile paths may contain. */
export function expandHomePath(filePath: string): string {
  return /^~[\\/]/.test(filePath) ? path.join(os.homedir(), filePath.slice(2)) : filePath;
}

// Error messages below name the offending field but never echo its value: it may be a secret.
export function validateProfile(profile: DeviceProfile): void {
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) {
    throw new Error("Device profile must be an object");
  }
  for (const [key, value] of Object.entries(profile)) {
    if (!PROFILE_FIELDS.has(key)) {
      throw new Error(
        `Device profile has an unsupported field${/^[A-Za-z]{1,32}$/.test(key) ? ` "${key}"` : ""}; ` +
          "secrets must be referenced through passwordFile/tokenFile",
      );
    }
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`Device profile field "${key}" must be a string`);
    }
  }

  const { name, host, targetOs } = profile;
  if (!name || !/^[a-zA-Z0-9._-]+$/.test(name) || name === "__proto__") {
    throw new Error("Device profile name must match [a-zA-Z0-9._-]+");
  }

  for (const key of ["passwordFile", "tokenFile"] as const) {
    const value = profile[key];
    if (value === undefined) continue;
    if (/[\r\n\0]/.test(value) || /^\s*jk_/.test(value)) {
      throw new Error(`Device profile field "${key}" must be a file path, not the secret itself`);
    }
    // A bare word would be ambiguous with a pasted password, and cwd-dependent anyway.
    if (!path.isAbsolute(value) && !/^(~|\.{1,2})[\\/]/.test(value)) {
      throw new Error(`Device profile field "${key}" must be a path starting with "/", "~/", "./" or "../"`);
    }
  }
  for (const key of ["name", "host", "deviceId", "keyboardLayout", "notes"] as const) {
    if (API_TOKEN.test(profile[key] ?? "")) {
      throw new Error(`Device profile field "${key}" appears to contain an API token; use tokenFile instead`);
    }
  }

  let url: URL | undefined;
  try {
    url = new URL(normalizeBaseUrl(host ?? ""));
  } catch {
    // Reported below.
  }
  if (!host?.trim() || !url?.hostname) {
    throw new Error("Device profile host must be a valid http(s) URL or hostname");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Device profile host must not contain credentials, a query or a fragment");
  }
  if (targetOs !== undefined && !TARGET_OSES.has(targetOs)) {
    throw new Error('Device profile targetOs must be "linux", "macos" or "windows"');
  }
}

function validateStore(store: ProfileStore): void {
  if (typeof store !== "object" || store === null || store.version !== 1) {
    throw new Error("Unsupported profile store version (expected 1)");
  }
  if (typeof store.devices !== "object" || store.devices === null || Array.isArray(store.devices)) {
    throw new Error("Profile store has no devices object");
  }
  for (const [key, profile] of Object.entries(store.devices)) {
    validateProfile(profile);
    if (profile.name !== key) throw new Error("Profile store key does not match its device name");
  }
  if (store.defaultDevice !== undefined && !Object.hasOwn(store.devices, store.defaultDevice)) {
    throw new Error("Profile store defaultDevice does not name a known device");
  }
}

export function loadProfileStore(filePath = defaultProfilesPath()): ProfileStore {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, devices: {} };
    throw err;
  }
  let store: ProfileStore;
  try {
    store = JSON.parse(raw) as ProfileStore;
  } catch {
    // JSON.parse messages quote file content, so do not forward them.
    throw new Error(`Profile store is not valid JSON: ${filePath}`);
  }
  validateStore(store);
  return store;
}

/** Atomically write the store as 0600. Directories created on the way are 0700. */
export function saveProfileStore(store: ProfileStore, filePath = defaultProfilesPath()): void {
  validateStore(store);
  // Rebuild so that stray top-level keys never reach the disk.
  const clean: ProfileStore = { version: 1, defaultDevice: store.defaultDevice, devices: store.devices };
  // An existing parent keeps its mode: with JKVM_CONFIG it may be a shared directory such as /tmp.
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmpPath, filePath);
  } catch (err: unknown) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** Insert or fully replace the profile with the same name. */
export function upsertProfile(
  profile: DeviceProfile,
  opts: { setDefault?: boolean; filePath?: string } = {},
): ProfileStore {
  validateProfile(profile);
  const store = loadProfileStore(opts.filePath);
  store.devices[profile.name] = { ...profile };
  if (opts.setDefault) store.defaultDevice = profile.name;
  saveProfileStore(store, opts.filePath);
  return store;
}

export function removeProfile(name: string, filePath?: string): { store: ProfileStore; removed: boolean } {
  const store = loadProfileStore(filePath);
  if (!Object.hasOwn(store.devices, name)) return { store, removed: false };
  delete store.devices[name];
  if (store.defaultDevice === name) delete store.defaultDevice;
  saveProfileStore(store, filePath);
  return { store, removed: true };
}

/**
 * Stable lock/proxy key. With a device ID, every alias (IP, `.local`, VPN address) of one
 * device maps to the same key; otherwise fall back to the normalized URL.
 */
export function resolveDeviceKey(opts: { hostUrl: string; deviceId?: string }): string {
  const deviceId = opts.deviceId?.trim();
  return deviceId ? `device:${deviceId}` : normalizeBaseUrl(opts.hostUrl);
}
