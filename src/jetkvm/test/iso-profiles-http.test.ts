import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { TestContext, describe, it } from "node:test";
import {
  ERR_PERSON_CONTROL,
  JetKvmHttpApiClient,
  JetKvmRpcError,
  MINI_API_MAX_BODY_BYTES,
  readTokenFromEnv,
  uploadStorageFileHttp,
} from "../src/http-api.js";
import {
  IsoEntry,
  buildIso9660Image,
  collectIsoEntriesFromPath,
  detectOutboundIpv4,
  startEphemeralIsoServer,
} from "../src/iso9660.js";
import {
  DeviceProfile,
  ProfileStore,
  defaultProfilesPath,
  loadProfileStore,
  removeProfile,
  resolveDeviceKey,
  saveProfileStore,
  upsertProfile,
  validateProfile,
} from "../src/profiles.js";

const FAKE_TOKEN = "jk_FAKE_test_token_0123456789";
const SECTOR = 2048;

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jetkvm-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const apply = (vars: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(values);
  t.after(() => apply(saved));
}

// --- Minimal independent ISO reader ----------------------------------------

function readBoth32(buf: Buffer, offset: number): number {
  const value = buf.readUInt32LE(offset);
  assert.equal(buf.readUInt32BE(offset + 4), value, `both-endian u32 mismatch at ${offset}`);
  return value;
}

function readBoth16(buf: Buffer, offset: number): number {
  const value = buf.readUInt16LE(offset);
  assert.equal(buf.readUInt16BE(offset + 2), value, `both-endian u16 mismatch at ${offset}`);
  return value;
}

interface ParsedImage {
  files: Map<string, Buffer>;
  /** Directory path -> extent, from walking directory records. */
  dirs: Map<string, number>;
  /** Directory paths -> extent, from the L path table (checked against the M table). */
  pathTable: Map<string, number>;
}

function parseIso(image: Buffer, descriptorSector: number, joliet: boolean): ParsedImage {
  const vd = image.subarray(descriptorSector * SECTOR, (descriptorSector + 1) * SECTOR);
  assert.equal(readBoth32(vd, 80) * SECTOR, image.length);
  assert.equal(readBoth16(vd, 128), SECTOR);
  const decode = (raw: Buffer): string =>
    joliet ? Buffer.from(raw).swap16().toString("utf16le") : raw.toString("ascii");

  const files = new Map<string, Buffer>();
  const dirs = new Map<string, number>();
  const walk = (extent: number, size: number, parentExtent: number, prefix: string): void => {
    dirs.set(prefix, extent);
    assert.equal(size % SECTOR, 0);
    let index = 0;
    for (let offset = 0; offset < size; ) {
      const pos = extent * SECTOR + offset;
      const length = image[pos];
      if (length === 0) {
        offset = (Math.floor(offset / SECTOR) + 1) * SECTOR;
        continue;
      }
      assert.ok((offset % SECTOR) + length <= SECTOR, "record crosses a sector boundary");
      assert.equal(length % 2, 0);
      const childExtent = readBoth32(image, pos + 2);
      const childSize = readBoth32(image, pos + 10);
      const isDir = (image[pos + 25] & 2) !== 0;
      const id = image.subarray(pos + 33, pos + 33 + image[pos + 32]);
      if (index < 2) {
        assert.deepEqual([...id], [index]);
        assert.equal(childExtent, index === 0 ? extent : parentExtent);
      } else if (isDir) {
        walk(childExtent, childSize, extent, `${prefix}${decode(id)}/`);
      } else {
        const name = decode(id);
        assert.match(name, /;1$/);
        const start = childExtent * SECTOR;
        files.set(prefix + name.slice(0, -2), image.subarray(start, start + childSize));
      }
      index++;
      offset += length;
    }
  };
  const rootExtent = readBoth32(vd, 156 + 2);
  walk(rootExtent, readBoth32(vd, 156 + 10), rootExtent, "");

  const readTable = (start: number, bigEndian: boolean): Map<string, number> => {
    const table = image.subarray(start * SECTOR, start * SECTOR + readBoth32(vd, 132));
    const paths: string[] = [];
    const result = new Map<string, number>();
    for (let offset = 0; offset < table.length; ) {
      const idLength = table[offset];
      const extent = bigEndian ? table.readUInt32BE(offset + 2) : table.readUInt32LE(offset + 2);
      const parent = bigEndian ? table.readUInt16BE(offset + 6) : table.readUInt16LE(offset + 6);
      const name = decode(table.subarray(offset + 8, offset + 8 + (paths.length ? idLength : 0)));
      paths.push(paths.length ? `${paths[parent - 1]}${name}/` : "");
      result.set(paths[paths.length - 1], extent);
      offset += 8 + idLength + (idLength % 2);
    }
    return result;
  };
  const pathTable = readTable(vd.readUInt32LE(140), false);
  assert.deepEqual(readTable(vd.readUInt32BE(148), true), pathTable);
  return { files, dirs, pathTable };
}

const LONG_NAME = `Long Mixed-Case name ${"x".repeat(70)}.tar.gz`;

function sampleEntries(): IsoEntry[] {
  return [
    { path: "readme.txt", data: Buffer.from("hello iso\n") },
    { path: "한글 폴더/설치 안내서.txt", data: Buffer.from("안녕하세요") },
    { path: "한글 폴더/Nested/deep.bin", data: randomBytes(SECTOR * 2 + 7) },
    { path: LONG_NAME, data: Buffer.from("long") },
    { path: "empty.dat", data: Buffer.alloc(0) },
    { path: "exact.bin", data: randomBytes(SECTOR) },
  ];
}

function hasCommand(command: string): boolean {
  return !spawnSync(command, ["--version"], { stdio: "ignore" }).error;
}

describe("ISO 9660 + Joliet builder", () => {
  it("writes standard volume descriptors", () => {
    const image = buildIso9660Image(sampleEntries(), { volumeId: "Tools 도구" });
    assert.equal(image.length % SECTOR, 0);
    assert.ok(image.subarray(0, 16 * SECTOR).every((b) => b === 0));
    for (const [sector, type] of [[16, 1], [17, 2], [18, 0xff]]) {
      const offset = sector * SECTOR;
      assert.equal(image[offset], type);
      assert.equal(image.toString("ascii", offset + 1, offset + 6), "CD001");
      assert.equal(image[offset + 6], 1);
    }
    assert.equal(image.toString("ascii", 16 * SECTOR + 40, 16 * SECTOR + 72).trimEnd(), "TOOLS___");
    assert.deepEqual([...image.subarray(17 * SECTOR + 88, 17 * SECTOR + 91)], [0x25, 0x2f, 0x45]);
    const jolietVolume = Buffer.from(image.subarray(17 * SECTOR + 40, 17 * SECTOR + 72)).swap16();
    assert.equal(jolietVolume.toString("utf16le").trimEnd(), "Tools 도구");
  });

  it("stores a single file sector-aligned with identical bytes", () => {
    const data = randomBytes(3000);
    const image = buildIso9660Image([{ path: "a.bin", data }]);
    const offset = image.indexOf(data);
    assert.ok(offset > 18 * SECTOR);
    assert.equal(offset % SECTOR, 0);
    assert.deepEqual(parseIso(image, 16, false).files, new Map([["A.BIN", data]]));
  });

  it("round-trips nested, Hangul and long names through both trees", () => {
    const entries = sampleEntries();
    const image = buildIso9660Image(entries);
    const joliet = parseIso(image, 17, true);
    assert.deepEqual(
      new Map([...joliet.files].sort()),
      new Map(entries.map((e): [string, Buffer] => [e.path, e.data]).sort()),
    );
    assert.deepEqual([...joliet.dirs.keys()].sort(), ["", "한글 폴더/", "한글 폴더/Nested/"]);
    assert.deepEqual(joliet.pathTable, joliet.dirs);

    const primary = parseIso(image, 16, false);
    assert.equal(primary.files.size, entries.length);
    assert.deepEqual(primary.pathTable, primary.dirs);
    for (const name of primary.files.keys()) assert.match(name, /^([A-Z0-9_]+\/)*[A-Z0-9_]+\.[A-Z0-9_]*$/);
  });

  it("spans directories over several sectors, sorted, with unique primary names", () => {
    const entries = Array.from({ length: 200 }, (_, i) => ({
      path: `same-very-long-prefix-for-every-single-file-${i}.txt`,
      data: Buffer.from(String(i)),
    }));
    const image = buildIso9660Image(entries.reverse());
    const primary = [...parseIso(image, 16, false).files.keys()];
    assert.equal(primary.length, 200);
    assert.deepEqual(primary, [...primary].sort());
    const joliet = [...parseIso(image, 17, true).files.keys()];
    assert.deepEqual(joliet, entries.map((e) => e.path.slice(0, -4)).sort().map((n) => `${n}.txt`));
  });

  it("normalizes decomposed Hangul to NFC", () => {
    const image = buildIso9660Image([{ path: "한글.txt".normalize("NFD"), data: Buffer.from("x") }]);
    assert.deepEqual([...parseIso(image, 17, true).files.keys()], ["한글.txt"]);
  });

  it("rejects unsafe, duplicate and conflicting paths", () => {
    const data = Buffer.from("x");
    for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "a/", "./a", "a\\b", "C:/x", "n\0", "y".repeat(104)]) {
      assert.throws(() => buildIso9660Image([{ path: bad, data }]), /ISO entry/, JSON.stringify(bad));
    }
    assert.throws(() => buildIso9660Image([{ path: "a", data }, { path: "a", data }]), /Duplicate/);
    assert.throws(() => buildIso9660Image([{ path: "a", data }, { path: "a/b", data }]), /file as a directory/);
    assert.throws(() => buildIso9660Image([{ path: "a/b", data }, { path: "a", data }]), /Duplicate/);
  });

  it("is readable by bsdtar", { skip: !hasCommand("bsdtar") }, (t) => {
    const dir = tempDir(t);
    const isoPath = path.join(dir, "test.iso");
    const entries = sampleEntries();
    fs.writeFileSync(isoPath, buildIso9660Image(entries));
    const env = { ...process.env, LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" };
    const out = path.join(dir, "out");
    fs.mkdirSync(out);
    execFileSync("bsdtar", ["-xf", isoPath, "-C", out], { env });
    for (const entry of entries) {
      assert.deepEqual(fs.readFileSync(path.join(out, entry.path)), entry.data, entry.path);
    }
  });

  it("collects files and directories without looping on symlinks", async (t) => {
    const dir = tempDir(t);
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "a.txt"), "a");
    fs.writeFileSync(path.join(dir, ".DS_Store"), "junk");
    fs.writeFileSync(path.join(dir, "sub", "b.txt"), "b");
    fs.symlinkSync(dir, path.join(dir, "sub", "loop"));
    fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "sub", "link.txt"));

    const paths = async (opts?: { excludeDsStore?: boolean }): Promise<string[]> =>
      (await collectIsoEntriesFromPath(dir, opts)).map((e) => e.path).sort();
    assert.deepEqual(await paths(), ["a.txt", "sub/b.txt", "sub/link.txt"]);
    assert.ok((await paths({ excludeDsStore: false })).includes(".DS_Store"));
    assert.deepEqual(await collectIsoEntriesFromPath(path.join(dir, "a.txt")), [
      { path: "a.txt", data: Buffer.from("a") },
    ]);
  });
});

describe("ISO sources", () => {
  it("refuses symlinks that lead out of the given directory", async (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, "root");
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.mkdirSync(path.join(dir, "root-other"));
    fs.writeFileSync(path.join(dir, "root-other", "secret"), "secret");
    fs.writeFileSync(path.join(root, "..data"), "inside");
    const link = path.join(root, "sub", "link");
    for (const target of [path.join(dir, "root-other", "secret"), path.join(dir, "root-other"), dir, "../../root-other/secret"]) {
      fs.symlinkSync(target, link);
      await assert.rejects(collectIsoEntriesFromPath(root), /leads out of/, target);
      fs.unlinkSync(link);
    }

    // A link given directly is what the user asked for, whether to a file or to the directory itself.
    fs.symlinkSync(path.join(dir, "root-other", "secret"), path.join(dir, "direct"));
    assert.deepEqual(await collectIsoEntriesFromPath(path.join(dir, "direct")), [{ path: "direct", data: Buffer.from("secret") }]);
    fs.symlinkSync(root, path.join(dir, "root-link"));
    assert.deepEqual((await collectIsoEntriesFromPath(path.join(dir, "root-link"))).map((e) => e.path), ["..data"]);
  });
});

describe("Ephemeral ISO server", () => {
  it("detects a local IPv4", () => {
    assert.equal(detectOutboundIpv4("http://127.0.0.1:8080"), "127.0.0.1");
    const local = Object.values(os.networkInterfaces()).flatMap((a) => a ?? []).map((a) => a.address);
    assert.ok([...local, "127.0.0.1"].includes(detectOutboundIpv4()));
    assert.ok([...local, "127.0.0.1"].includes(detectOutboundIpv4("jetkvm.local")));
  });

  it("serves HEAD, GET and byte ranges only at the token URL", async (t) => {
    const image = buildIso9660Image([{ path: "a.bin", data: randomBytes(5000) }]);
    const total = image.length;
    const server = await startEphemeralIsoServer(image, { bind: "127.0.0.1", filename: "../my tools.iso" });
    t.after(() => server.close());
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{24}\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.iso$/);
    assert.equal(server.sizeBytes, total);
    assert.equal(server.sha256, createHash("sha256").update(image).digest("hex"));

    const head = await fetch(server.url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("accept-ranges"), "bytes");
    assert.equal(head.headers.get("content-type"), "application/octet-stream");
    assert.equal(head.headers.get("content-length"), String(total));

    const full = await fetch(server.url);
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), image);

    const cases: [string, number, number][] = [
      ["bytes=0-2047", 0, 2047],
      ["bytes=32768-32775", 32768, 32775],
      [`bytes=${total - 10}-`, total - 10, total - 1],
      [`bytes=${total - 10}-${total + 999}`, total - 10, total - 1],
      ["bytes=-16", total - 16, total - 1],
      [`bytes=-${total + 5}`, 0, total - 1],
    ];
    for (const [range, start, end] of cases) {
      const res = await fetch(server.url, { headers: { Range: range } });
      assert.equal(res.status, 206, range);
      assert.equal(res.headers.get("content-range"), `bytes ${start}-${end}/${total}`);
      assert.equal(res.headers.get("content-length"), String(end - start + 1));
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), image.subarray(start, end + 1));
    }
    for (const range of [`bytes=${total}-`, "bytes=-0"]) {
      const res = await fetch(server.url, { headers: { Range: range } });
      assert.equal(res.status, 416, range);
      assert.equal(res.headers.get("content-range"), `bytes */${total}`);
    }
    for (const range of ["bytes=9-2", "bytes=-", "items=0-1"]) {
      const res = await fetch(server.url, { headers: { Range: range } });
      assert.equal(res.status, 200, range);
      await res.arrayBuffer();
    }
    const stale = await fetch(server.url, { headers: { Range: "bytes=0-1", "If-Range": '"old"' } });
    assert.equal(stale.status, 200);
    await stale.arrayBuffer();
    assert.equal((await fetch(server.url, { method: "POST" })).status, 405);

    const served = server.requestCount();
    assert.equal(served, 2 + cases.length + 2 + 3 + 1 + 1);
    const { origin, pathname } = new URL(server.url);
    const wrongToken = `/${"0".repeat(24)}/${pathname.split("/")[2]}`;
    for (const wrong of ["/", wrongToken, pathname.slice(0, -4)]) {
      assert.equal((await fetch(origin + wrong)).status, 404);
    }
    assert.equal(server.requestCount(), served);

    await server.close();
    await server.close();
    await assert.rejects(fetch(server.url));
  });
});

describe("Device profiles", () => {
  const lab: DeviceProfile = {
    name: "lab-1",
    host: "http://192.168.1.50",
    deviceId: "dev123",
    targetOs: "linux",
    tokenFile: "~/.secrets/lab.token",
  };

  it("creates, updates and removes profiles in a 0600 file", (t) => {
    const configDir = path.join(tempDir(t), "nested", "jetkvm");
    const filePath = path.join(configDir, "profiles.json");
    setEnv(t, { JKVM_CONFIG: filePath });
    assert.equal(defaultProfilesPath(), filePath);
    assert.deepEqual(loadProfileStore(), { version: 1, devices: {} });

    upsertProfile(lab, { setDefault: true });
    upsertProfile({ name: "mini", host: "jetkvm.local" });
    upsertProfile({ ...lab, notes: "rack 2" });
    assert.deepEqual(loadProfileStore(filePath), {
      version: 1,
      defaultDevice: "lab-1",
      devices: { "lab-1": { ...lab, notes: "rack 2" }, mini: { name: "mini", host: "jetkvm.local" } },
    });
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(configDir).mode & 0o777, 0o700);
    }

    assert.equal(removeProfile("nope").removed, false);
    const { store, removed } = removeProfile("lab-1");
    assert.equal(removed, true);
    assert.equal(store.defaultDevice, undefined);
    assert.deepEqual(Object.keys(loadProfileStore().devices), ["mini"]);
    assert.deepEqual(fs.readdirSync(configDir), ["profiles.json"], "no temp files left behind");
  });

  it("defaults to ~/.config/jetkvm/profiles.json", (t) => {
    setEnv(t, { JKVM_CONFIG: undefined });
    assert.equal(defaultProfilesPath(), path.join(os.homedir(), ".config", "jetkvm", "profiles.json"));
  });

  it("never writes plaintext secrets, nor echoes them in errors", (t) => {
    const filePath = path.join(tempDir(t), "profiles.json");
    const secret = "hunter2-secret";
    const bad: Record<string, unknown>[] = [
      { ...lab, tokenFile: FAKE_TOKEN },
      { ...lab, passwordFile: FAKE_TOKEN },
      { ...lab, passwordFile: `/tmp/x\n${secret}` },
      { ...lab, passwordFile: secret },
      { ...lab, password: secret },
      { ...lab, token: FAKE_TOKEN },
      { ...lab, notes: `token is ${FAKE_TOKEN}` },
      { ...lab, host: `http://admin:${secret}@192.168.1.50` },
      { ...lab, host: `http://192.168.1.50/?t=${FAKE_TOKEN}` },
    ];
    const noLeak = (err: unknown): boolean => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secret) && !err.message.includes(FAKE_TOKEN), "error leaks the secret");
      return true;
    };
    for (const profile of bad) {
      const typed = profile as unknown as DeviceProfile;
      assert.throws(() => upsertProfile(typed, { filePath }), noLeak);
      const store: ProfileStore = { version: 1, devices: { "lab-1": typed } };
      assert.throws(() => saveProfileStore(store, filePath), noLeak);
    }
    assert.equal(fs.existsSync(filePath), false);

    fs.writeFileSync(filePath, `{"password": ${secret}`);
    assert.throws(() => loadProfileStore(filePath), noLeak);
  });

  it("validates names, hosts and target OS", () => {
    for (const name of ["", "a b", "../x", "한글", "__proto__"]) {
      assert.throws(() => validateProfile({ ...lab, name }), /name/);
    }
    for (const host of ["", "http://", "http://a b"]) {
      assert.throws(() => validateProfile({ ...lab, host }), /host/);
    }
    assert.throws(() => validateProfile({ ...lab, targetOs: "beos" as "linux" }), /targetOs/);
    validateProfile(lab);
  });

  it("uses the device ID as key regardless of the address", () => {
    const byIp = resolveDeviceKey({ hostUrl: "http://192.168.1.50", deviceId: "dev123" });
    assert.equal(byIp, "device:dev123");
    assert.equal(resolveDeviceKey({ hostUrl: "jetkvm.local", deviceId: "dev123" }), byIp);
    assert.equal(resolveDeviceKey({ hostUrl: "192.168.1.50/", deviceId: " " }), "http://192.168.1.50");
  });
});

// --- HTTP API ---------------------------------------------------------------

type Handler = (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void | Promise<void>;

async function mockDevice(t: TestContext, handler: Handler): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    await handler(req, Buffer.concat(chunks), res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function json(res: http.ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

const busy = { jsonrpc: "2.0", error: { code: ERR_PERSON_CONTROL, message: "person in control" }, id: 1 };

describe("HTTP API client", () => {
  it("resolves the token by priority and trims line endings", (t) => {
    const dir = tempDir(t);
    const argFile = path.join(dir, "arg");
    const envFile = path.join(dir, "env");
    fs.writeFileSync(argFile, "jk_arg\r\n");
    fs.writeFileSync(envFile, "jk_envfile\n");
    setEnv(t, { JKVM_TOKEN: "jk_env\n", JKVM_TOKEN_FILE: envFile });
    assert.equal(readTokenFromEnv("jk_cli", argFile), "jk_cli");
    assert.equal(readTokenFromEnv("", argFile), "jk_env");
    delete process.env.JKVM_TOKEN;
    assert.equal(readTokenFromEnv(undefined, argFile), "jk_arg");
    assert.equal(readTokenFromEnv(), "jk_envfile");
    fs.writeFileSync(envFile, "\r\n");
    assert.equal(readTokenFromEnv(), undefined);
    delete process.env.JKVM_TOKEN_FILE;
    assert.equal(readTokenFromEnv(), undefined);
    assert.throws(
      () => readTokenFromEnv(undefined, FAKE_TOKEN),
      (err: Error) => /ENOENT/.test(err.message) && !err.message.includes(FAKE_TOKEN),
    );
  });

  it("sends Bearer JSON-RPC and enforces the body limit before sending", async (t) => {
    const bodies: Buffer[] = [];
    const baseUrl = await mockDevice(t, (req, body, res) => {
      bodies.push(body);
      assert.equal(`${req.method} ${req.url}`, "POST /api/rpc");
      assert.equal(req.headers.authorization, `Bearer ${FAKE_TOKEN}`);
      assert.equal(req.headers["content-type"], "application/json");
      const call = JSON.parse(body.toString()) as { id: number; method: string; params?: unknown };
      json(res, { jsonrpc: "2.0", id: call.id, result: { method: call.method, params: call.params } });
    });
    const client = new JetKvmHttpApiClient(`${baseUrl}/`, FAKE_TOKEN);
    assert.deepEqual(await client.rpc("ping", { a: 1 }), { method: "ping", params: { a: 1 } });

    // Hangul is 3 bytes per character, so the limit must be on bytes rather than characters.
    const overhead = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", method: "m", params: { t: "" }, id: 2 }));
    const room = MINI_API_MAX_BODY_BYTES - overhead;
    const exact = "가".repeat(Math.floor(room / 3)) + "a".repeat(room % 3);
    await client.rpc("m", { t: exact });
    assert.equal(bodies[1].length, MINI_API_MAX_BODY_BYTES);
    await assert.rejects(client.rpc("m", { t: exact + "a" }), /65537 bytes/);
    assert.equal(bodies.length, 2);
  });

  it("runs concurrent calls one at a time, in order, and survives failures", async (t) => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const baseUrl = await mockDevice(t, async (_req, body, res) => {
      const { method, id } = JSON.parse(body.toString()) as { method: string; id: number };
      maxActive = Math.max(maxActive, ++active);
      order.push(method);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
      if (method === "m1") json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "no such method" } });
      else json(res, { jsonrpc: "2.0", id, result: method });
    });
    const client = new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN);
    const results = await Promise.allSettled(["m0", "m1", "m2", "m3"].map((m) => client.rpc(m)));
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ["m0", "m1", "m2", "m3"]);
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  });

  it("retries -32005 and gives a clear error when the person stays active", async (t) => {
    let requests = 0;
    let busyResponses = 2;
    const baseUrl = await mockDevice(t, (_req, _body, res) => {
      requests++;
      if (busyResponses-- > 0) json(res, busy, requests % 2 ? 200 : 409);
      else json(res, { jsonrpc: "2.0", id: 1, result: "ok" });
    });
    const client = new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN, { busyRetryDelayMs: 20, maxBusyRetries: 3 });
    const started = Date.now();
    assert.equal(await client.rpc("keypress"), "ok");
    assert.equal(requests, 3);
    assert.ok(Date.now() - started >= 35);

    const isBusy = (err: unknown): boolean =>
      err instanceof JetKvmRpcError && err.code === ERR_PERSON_CONTROL && /person is using/.test(err.message);
    requests = 0;
    busyResponses = Infinity;
    await assert.rejects(client.rpc("keypress"), isBusy);
    assert.equal(requests, 4);

    requests = 0;
    await assert.rejects(new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN, { retryOnBusy: false }).rpc("x"), isBusy);
    assert.equal(requests, 1);
  });

  it("does not repeat a keyboard macro that a person interrupted", async (t) => {
    let requests = 0;
    const baseUrl = await mockDevice(t, (_req, _body, res) => {
      requests++;
      json(res, busy);
    });
    const client = new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN, { busyRetryDelayMs: 1 });
    await assert.rejects(client.rpc("runKeyboardMacro", { steps: [] }), (err: unknown) => {
      assert.ok(err instanceof JetKvmRpcError && err.code === ERR_PERSON_CONTROL);
      assert.match(err.message, /may have been typed/);
      return true;
    });
    assert.equal(requests, 1);
  });

  it("explains token roles when a call is not allowed", async (t) => {
    const baseUrl = await mockDevice(t, (_req, _body, res) =>
      json(res, { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "forbidden" } }, 403),
    );
    await assert.rejects(new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN).rpc("setEDID"), (err: unknown) => {
      assert.ok(err instanceof JetKvmRpcError && err.code === -32002);
      for (const word of ["forbidden", "view", "control", "admin", "password", "WebRTC"]) assert.ok(err.message.includes(word), word);
      return true;
    });
  });

  it("keeps the token out of errors and times out", async (t) => {
    const baseUrl = await mockDevice(t, (req, body, res) => {
      if (body.includes("hang")) return;
      res.writeHead(401).end(`${"x".repeat(290)} ${req.headers.authorization}`);
    });
    const client = new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN);
    await assert.rejects(client.rpc("x"), (err: Error) => {
      assert.match(err.message, /HTTP 401/);
      assert.ok(!err.message.includes("jk_"));
      return true;
    });
    await assert.rejects(client.rpc("hang", undefined, 50), /timed out after 50 ms/);
    assert.throws(
      () => new JetKvmHttpApiClient(baseUrl, `${FAKE_TOKEN}\n`),
      (err: Error) => !err.message.includes(FAKE_TOKEN),
    );
  });

  it("requests screenshots with regions in screenshot pixels and the edge-loss warning", async (t) => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    const urls: string[] = [];
    const baseUrl = await mockDevice(t, (req, _body, res) => {
      urls.push(`${req.method} ${req.url}`);
      assert.equal(req.headers.authorization, `Bearer ${FAKE_TOKEN}`);
      // Like a Mini with a 1080p source, whose screenshot is 1200x670.
      const [x, y, w, h] = (new URL(req.url!, "http://x").searchParams.get("region") ?? "0,0,1,1").split(",").map(Number);
      if (x + w > 1200 || y + h > 670) res.writeHead(400).end("region out of bounds");
      else res.writeHead(200, { "Content-Type": "image/jpeg" }).end(jpeg);
    });
    const client = new JetKvmHttpApiClient(baseUrl, FAKE_TOKEN);
    assert.deepEqual(await client.screenshot({ region: { x: 0, y: 220, w: 800, h: 450 } }), {
      jpeg,
      contentType: "image/jpeg",
    });
    const { warning = "" } = await client.screenshot();
    assert.match(warning, /14px/);
    assert.match(warning, /pixels of this scaled image/);
    assert.match(warning, /smaller one shows more detail/);
    assert.match(warning, /larger than the requested size.*mouse coordinates/);
    assert.doesNotMatch(warning, /lossless|1:1/);
    await assert.rejects(client.screenshot({ region: { x: 0, y: 360, w: 1280, h: 720 } }), /HTTP 400.*inside the full screenshot/);
    assert.deepEqual(urls, [
      "GET /api/screenshot?region=0,220,800,450",
      "GET /api/screenshot",
      "GET /api/screenshot?region=0,360,1280,720",
    ]);
    for (const region of [
      { x: 0, y: 0, w: 31, h: 32 },
      { x: 0, y: 0, w: 32, h: 31 },
      { x: -1, y: 0, w: 32, h: 32 },
      { x: 0, y: 0.5, w: 32, h: 32 },
      { x: 0, y: 0, w: NaN, h: 32 },
    ]) {
      await assert.rejects(client.screenshot({ region }), /region/);
    }
    assert.equal(urls.length, 3);
  });
});

describe("Storage upload", () => {
  it("streams the file with cookie, length and progress", async (t) => {
    const filePath = path.join(tempDir(t), "disk.iso");
    const uploads: { req: http.IncomingMessage; body: Buffer }[] = [];
    const baseUrl = await mockDevice(t, (req, body, res) => {
      uploads.push({ req, body });
      json(res, { message: "ok" });
    });
    for (const size of [1024 * 1024 + 123, 0]) {
      const data = randomBytes(size);
      fs.writeFileSync(filePath, data);
      const progress: number[] = [];
      const result = await uploadStorageFileHttp({
        baseUrl,
        cookie: "authToken=fake-cookie",
        uploadId: "id/1 &x",
        filePath,
        onProgress: (sent, total) => {
          assert.equal(total, size);
          progress.push(sent);
        },
      });
      assert.deepEqual(result, { bytesSent: size });
      const { req, body } = uploads.pop()!;
      assert.equal(`${req.method} ${req.url}`, "POST /storage/upload?uploadId=id%2F1%20%26x");
      assert.equal(req.headers.cookie, "authToken=fake-cookie");
      assert.equal(req.headers.origin, baseUrl);
      assert.equal(req.headers["content-type"], "application/octet-stream");
      assert.equal(req.headers["content-length"], String(size));
      assert.equal(req.headers["transfer-encoding"], undefined);
      assert.ok(body.equals(data));
      if (size > 0) {
        assert.ok(progress.length > 1, "expected chunked progress");
        assert.equal(progress.at(-1), size);
        assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
      }
    }
  });

  it("reports device errors, early rejection, stalls and missing files", async (t) => {
    const filePath = path.join(tempDir(t), "disk.iso");
    fs.writeFileSync(filePath, Buffer.alloc(16 * 1024 * 1024));
    // Never reads the body, so the client is still blocked on backpressure when the reply arrives.
    let reply = true;
    const server = http.createServer((_req, res) => {
      if (reply) res.writeHead(401).end("unauthorized");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const opts = { baseUrl, cookie: "authToken=x", uploadId: "1", filePath, timeoutMs: 300 };
    await assert.rejects(uploadStorageFileHttp(opts), /HTTP 401: unauthorized/);
    reply = false;
    await assert.rejects(uploadStorageFileHttp(opts), /stalled for 300 ms/);
    await assert.rejects(uploadStorageFileHttp({ ...opts, filePath: `${filePath}.missing` }), /ENOENT/);
  });
});
