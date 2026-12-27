import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net, { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const SECTOR = 2048;
const PVD_SECTOR = 16;
const SVD_SECTOR = 17;
const TERMINATOR_SECTOR = 18;
const FIRST_FREE_SECTOR = 19;
const MAX_U32 = 0xffffffff;
/** Joliet proper says 64; 103 is the de-facto limit (mkisofs -joliet-long) that OS drivers accept. */
const MAX_JOLIET_NAME_UNITS = 103;
const DIR_FLAG = 0x02;

export interface IsoEntry {
  /** Relative POSIX path inside the image, e.g. `drivers/readme.txt`. */
  path: string;
  data: Buffer;
}

interface FileNode {
  kind: "file";
  name: string;
  data: Buffer;
  isoName: string;
  extent: number;
}

interface DirNode {
  kind: "dir";
  name: string;
  isoName: string;
  children: Map<string, FileNode | DirNode>;
}

type Node = FileNode | DirNode;

/** One directory hierarchy (primary or Joliet) with its own extents. */
interface DirLayout {
  node: DirNode;
  parent: DirLayout | null;
  id: Buffer;
  number: number;
  children: { id: Buffer; node: Node }[];
  extent: number;
  size: number;
}

interface TreeLayout {
  dirs: DirLayout[];
  byNode: Map<DirNode, DirLayout>;
  pathTableSize: number;
  lPathTable: number;
  mPathTable: number;
}

type EncodeName = (node: Node) => Buffer;

// ---------------------------------------------------------------------------
// Field encoding
// ---------------------------------------------------------------------------

function both16(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt16LE(value, offset);
  buf.writeUInt16BE(value, offset + 2);
}

function both32(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt32LE(value, offset);
  buf.writeUInt32BE(value, offset + 4);
}

function utf16be(text: string): Buffer {
  return Buffer.from(text, "utf16le").swap16();
}

function sectorsFor(bytes: number): number {
  return Math.ceil(bytes / SECTOR);
}

/** 7-byte directory record timestamp (UTC). */
function recordDate(d: Date): Buffer {
  return Buffer.from([
    d.getUTCFullYear() - 1900,
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    0,
  ]);
}

/** 17-byte volume descriptor timestamp (UTC); `null` means "not specified". */
function volumeDate(d: Date | null): Buffer {
  const digits = d ? d.toISOString().replace(/\D/g, "").slice(0, 16) : "0".repeat(16);
  return Buffer.concat([Buffer.from(digits, "ascii"), Buffer.from([0])]);
}

// ---------------------------------------------------------------------------
// Tree construction and naming
// ---------------------------------------------------------------------------

function splitEntryPath(entryPath: string): string[] {
  const label = JSON.stringify(entryPath);
  if (!entryPath) throw new Error("ISO entry path must not be empty");
  if (entryPath.startsWith("/")) throw new Error(`ISO entry path must be relative: ${label}`);
  return entryPath.split("/").map((raw) => {
    if (raw === "" || raw === "." || raw === "..") {
      throw new Error(`ISO entry path has an empty, "." or ".." segment: ${label}`);
    }
    // NFC so that decomposed Hangul coming from macOS renders correctly on Windows/Linux.
    const name = raw.normalize("NFC");
    if (/[\x00-\x1f*/:;?\\]/.test(name)) {
      throw new Error(`ISO entry name contains a character Joliet forbids (control * : ; ? \\): ${label}`);
    }
    if (name.length > MAX_JOLIET_NAME_UNITS) {
      throw new Error(`ISO entry name exceeds ${MAX_JOLIET_NAME_UNITS} UTF-16 units: ${label}`);
    }
    return name;
  });
}

function newDir(name: string): DirNode {
  return { kind: "dir", name, isoName: "", children: new Map() };
}

function buildTree(entries: IsoEntry[]): DirNode {
  const root = newDir("");
  for (const entry of entries) {
    const segments = splitEntryPath(entry.path);
    const fileName = segments.pop()!;
    if (entry.data.length > MAX_U32) {
      throw new Error(`ISO entry is larger than 4 GiB: ${JSON.stringify(entry.path)}`);
    }
    let dir = root;
    for (const segment of segments) {
      let next = dir.children.get(segment);
      if (!next) {
        next = newDir(segment);
        dir.children.set(segment, next);
      }
      if (next.kind !== "dir") {
        throw new Error(`ISO entry path uses a file as a directory: ${JSON.stringify(entry.path)}`);
      }
      dir = next;
    }
    if (dir.children.has(fileName)) {
      throw new Error(`Duplicate ISO entry path: ${JSON.stringify(entry.path)}`);
    }
    dir.children.set(fileName, { kind: "file", name: fileName, data: entry.data, isoName: "", extent: 0 });
  }
  assignIsoNames(root);
  return root;
}

function isoChars(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/** Assign unique ISO 9660 Level 2 names (30 characters + separator) within every directory. */
function assignIsoNames(dir: DirNode): void {
  const used = new Set<string>();
  for (const node of dir.children.values()) {
    const dot = node.kind === "file" ? node.name.lastIndexOf(".") : -1;
    const ext = dot > 0 ? isoChars(node.name.slice(dot + 1)).slice(0, 8) : "";
    const base = isoChars(dot > 0 ? node.name.slice(0, dot) : node.name);
    for (let n = 0; ; n++) {
      const suffix = n === 0 ? "" : `_${n}`;
      const stem = base.slice(0, 30 - ext.length - suffix.length) + suffix;
      const key = ext ? `${stem}.${ext}` : stem;
      if (used.has(key)) continue;
      used.add(key);
      node.isoName = node.kind === "dir" ? stem : `${stem}.${ext}`;
      break;
    }
    if (node.kind === "dir") assignIsoNames(node);
  }
}

const primaryName: EncodeName = (node) =>
  Buffer.from(node.kind === "dir" ? node.isoName : `${node.isoName};1`, "ascii");
const jolietName: EncodeName = (node) => utf16be(node.kind === "dir" ? node.name : `${node.name};1`);

/** ECMA-119 9.3 order: file name, then extension; a shorter prefix sorts first. */
function compareNodes(nameOf: (node: Node) => string): (a: Node, b: Node) => number {
  const split = (node: Node): [Buffer, Buffer] => {
    const name = nameOf(node);
    const dot = node.kind === "file" ? name.lastIndexOf(".") : -1;
    return dot < 0 ? [utf16be(name), Buffer.alloc(0)] : [utf16be(name.slice(0, dot)), utf16be(name.slice(dot + 1))];
  };
  return (a, b) => {
    const [aBase, aExt] = split(a);
    const [bBase, bExt] = split(b);
    return Buffer.compare(aBase, bBase) || Buffer.compare(aExt, bExt);
  };
}

// ---------------------------------------------------------------------------
// Directory records, path tables and descriptors
// ---------------------------------------------------------------------------

function recordLength(idLength: number): number {
  return 33 + idLength + (idLength % 2 === 0 ? 1 : 0);
}

function directoryRecord(id: Buffer, extent: number, size: number, isDir: boolean, date: Date): Buffer {
  const rec = Buffer.alloc(recordLength(id.length));
  rec[0] = rec.length;
  both32(rec, 2, extent);
  both32(rec, 10, size);
  recordDate(date).copy(rec, 18);
  rec[25] = isDir ? DIR_FLAG : 0;
  both16(rec, 28, 1);
  rec[32] = id.length;
  id.copy(rec, 33);
  return rec;
}

/** Offset for the next record; records must not straddle a sector boundary. */
function placeRecord(offset: number, length: number): number {
  const room = SECTOR - (offset % SECTOR);
  return length > room ? offset + room : offset;
}

function layoutTree(root: DirNode, encode: EncodeName, compare: (a: Node, b: Node) => number): TreeLayout {
  const rootLayout: DirLayout = {
    node: root,
    parent: null,
    id: Buffer.from([0]),
    number: 1,
    children: [],
    extent: 0,
    size: 0,
  };
  // Breadth-first over sorted children is exactly the order path tables require.
  const dirs = [rootLayout];
  const byNode = new Map<DirNode, DirLayout>([[root, rootLayout]]);
  let pathTableSize = 0;
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs[i];
    pathTableSize += 8 + dir.id.length + (dir.id.length % 2);
    let offset = recordLength(1) * 2;
    for (const node of [...dir.node.children.values()].sort(compare)) {
      const id = encode(node);
      dir.children.push({ id, node });
      const length = recordLength(id.length);
      offset = placeRecord(offset, length) + length;
      if (node.kind === "dir") {
        const child: DirLayout = {
          node,
          parent: dir,
          id,
          number: dirs.length + 1,
          children: [],
          extent: 0,
          size: 0,
        };
        dirs.push(child);
        byNode.set(node, child);
      }
    }
    dir.size = sectorsFor(offset) * SECTOR;
  }
  if (dirs.length > 0xffff) throw new Error("ISO image has too many directories");
  return { dirs, byNode, pathTableSize, lPathTable: 0, mPathTable: 0 };
}

function writeDirectory(image: Buffer, dir: DirLayout, tree: TreeLayout, date: Date): void {
  const start = dir.extent * SECTOR;
  const parent = dir.parent ?? dir;
  let offset = 0;
  const put = (rec: Buffer): void => {
    offset = placeRecord(offset, rec.length);
    rec.copy(image, start + offset);
    offset += rec.length;
  };
  put(directoryRecord(Buffer.from([0]), dir.extent, dir.size, true, date));
  put(directoryRecord(Buffer.from([1]), parent.extent, parent.size, true, date));
  for (const { id, node } of dir.children) {
    if (node.kind === "dir") {
      const child = tree.byNode.get(node)!;
      put(directoryRecord(id, child.extent, child.size, true, date));
    } else {
      put(directoryRecord(id, node.extent, node.data.length, false, date));
    }
  }
}

function writePathTable(image: Buffer, tree: TreeLayout, sector: number, bigEndian: boolean): void {
  let offset = sector * SECTOR;
  for (const dir of tree.dirs) {
    const parentNumber = (dir.parent ?? dir).number;
    image[offset] = dir.id.length;
    if (bigEndian) {
      image.writeUInt32BE(dir.extent, offset + 2);
      image.writeUInt16BE(parentNumber, offset + 6);
    } else {
      image.writeUInt32LE(dir.extent, offset + 2);
      image.writeUInt16LE(parentNumber, offset + 6);
    }
    dir.id.copy(image, offset + 8);
    offset += 8 + dir.id.length + (dir.id.length % 2);
  }
}

function volumeDescriptor(
  joliet: boolean,
  volumeId: string,
  totalSectors: number,
  tree: TreeLayout,
  date: Date,
): Buffer {
  const vd = Buffer.alloc(SECTOR);
  const putText = (offset: number, length: number, text: string): void => {
    if (joliet) {
      const units = Math.floor(length / 2);
      utf16be(text.slice(0, units).padEnd(units, " ")).copy(vd, offset);
    } else {
      vd.write(text.slice(0, length).padEnd(length, " "), offset, "ascii");
    }
  };
  vd[0] = joliet ? 2 : 1;
  vd.write("CD001", 1, "ascii");
  vd[6] = 1;
  putText(8, 32, "");
  putText(40, 32, volumeId);
  both32(vd, 80, totalSectors);
  if (joliet) Buffer.from("%/E", "ascii").copy(vd, 88);
  both16(vd, 120, 1);
  both16(vd, 124, 1);
  both16(vd, 128, SECTOR);
  both32(vd, 132, tree.pathTableSize);
  vd.writeUInt32LE(tree.lPathTable, 140);
  vd.writeUInt32BE(tree.mPathTable, 148);
  const root = tree.dirs[0];
  directoryRecord(root.id, root.extent, root.size, true, date).copy(vd, 156);
  for (const offset of [190, 318, 446, 574]) putText(offset, 128, "");
  for (const offset of [702, 739, 776]) putText(offset, 37, "");
  volumeDate(date).copy(vd, 813);
  volumeDate(date).copy(vd, 830);
  volumeDate(null).copy(vd, 847);
  volumeDate(null).copy(vd, 864);
  vd[881] = 1;
  return vd;
}

/** Build an ISO 9660 Level 2 image with a Joliet Level 3 tree sharing the same file extents. */
export function buildIso9660Image(entries: IsoEntry[], opts: { volumeId?: string } = {}): Buffer {
  const root = buildTree(entries);
  const primary = layoutTree(root, primaryName, compareNodes((n) => n.isoName));
  const joliet = layoutTree(root, jolietName, compareNodes((n) => n.name));

  let next = FIRST_FREE_SECTOR;
  const allocate = (bytes: number): number => {
    const sector = next;
    // Empty files still get a sector so that no two files share an extent.
    next += Math.max(1, sectorsFor(bytes));
    return sector;
  };
  for (const tree of [primary, joliet]) {
    tree.lPathTable = allocate(tree.pathTableSize);
    tree.mPathTable = allocate(tree.pathTableSize);
  }
  const files: FileNode[] = [];
  for (const tree of [primary, joliet]) {
    for (const dir of tree.dirs) dir.extent = allocate(dir.size);
  }
  for (const dir of primary.dirs) {
    for (const { node } of dir.children) {
      if (node.kind !== "file") continue;
      node.extent = allocate(node.data.length);
      files.push(node);
    }
  }

  const now = new Date();
  const volumeId = (opts.volumeId ?? "JETKVM").normalize("NFC").replace(/[\x00-\x1f*/:;?\\]/g, "_");
  const image = Buffer.alloc(next * SECTOR);
  volumeDescriptor(false, isoChars(volumeId), next, primary, now).copy(image, PVD_SECTOR * SECTOR);
  volumeDescriptor(true, volumeId, next, joliet, now).copy(image, SVD_SECTOR * SECTOR);
  const terminator = TERMINATOR_SECTOR * SECTOR;
  image[terminator] = 0xff;
  image.write("CD001", terminator + 1, "ascii");
  image[terminator + 6] = 1;

  for (const tree of [primary, joliet]) {
    writePathTable(image, tree, tree.lPathTable, false);
    writePathTable(image, tree, tree.mPathTable, true);
    for (const dir of tree.dirs) writeDirectory(image, dir, tree, now);
  }
  for (const file of files) file.data.copy(image, file.extent * SECTOR);
  return image;
}

// ---------------------------------------------------------------------------
// Collecting files from disk
// ---------------------------------------------------------------------------

/**
 * Read a file, or a directory recursively, into ISO entries. Symlinks are followed;
 * a link back to one of its own ancestors is skipped, and one that leads out of the given directory is an
 * error, so that no unrelated file gets into the image. Empty directories are not represented.
 */
export async function collectIsoEntriesFromPath(
  inputPath: string,
  opts: { excludeDsStore?: boolean } = {},
): Promise<IsoEntry[]> {
  const excludeDsStore = opts.excludeDsStore ?? true;
  const rootPath = path.resolve(inputPath);
  const realRoot = await fs.realpath(rootPath);
  const entries: IsoEntry[] = [];

  const visit = async (absPath: string, isoPath: string, ancestors: string[]): Promise<void> => {
    const real = await fs.realpath(absPath);
    const fromRoot = path.relative(realRoot, real);
    if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
      throw new Error(`Symbolic link leads out of ${rootPath}: ${absPath}`);
    }
    const stat = await fs.stat(real);
    if (stat.isFile()) {
      entries.push({ path: isoPath || path.basename(absPath), data: await fs.readFile(real) });
      return;
    }
    if (!stat.isDirectory()) {
      throw new Error(`Not a regular file or directory: ${absPath}`);
    }
    if (ancestors.includes(real)) return;
    for (const name of (await fs.readdir(absPath)).sort()) {
      if (excludeDsStore && name === ".DS_Store") continue;
      await visit(path.join(absPath, name), isoPath ? `${isoPath}/${name}` : name, [...ancestors, real]);
    }
  };

  await visit(rootPath, "", []);
  return entries;
}

// ---------------------------------------------------------------------------
// Ephemeral HTTP Range server
// ---------------------------------------------------------------------------

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

function hostnameOf(target: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`).hostname;
  } catch {
    return target;
  }
}

function isCgnat(ip: string): boolean {
  return ip.startsWith("100.") && (ipv4ToInt(ip) >>> 22) === (ipv4ToInt("100.64.0.0") >>> 22);
}

/**
 * Best local IPv4 for `targetHost` to reach us on, inferred from interface subnets.
 * Only IPv4 literals can be matched (no DNS or routing-table lookup); for other hosts
 * the first physical-looking interface wins, so callers should allow an override.
 */
export function detectOutboundIpv4(targetHost?: string): string {
  const target = targetHost ? hostnameOf(targetHost) : "";
  if (target === "localhost" || (net.isIPv4(target) && target.startsWith("127."))) return "127.0.0.1";

  const candidates = Object.entries(os.networkInterfaces()).flatMap(([nic, addrs]) =>
    (addrs ?? [])
      .filter((a) => a.family === "IPv4" && !a.internal)
      .map((a) => ({ nic, address: a.address, netmask: a.netmask })),
  );

  if (net.isIPv4(target)) {
    const targetInt = ipv4ToInt(target);
    const sameSubnet = candidates
      .filter((c) => {
        const mask = ipv4ToInt(c.netmask);
        return mask !== 0 && ((ipv4ToInt(c.address) & mask) >>> 0) === ((targetInt & mask) >>> 0);
      })
      .sort((a, b) => ipv4ToInt(b.netmask) - ipv4ToInt(a.netmask))[0];
    if (sameSubnet) return sameSubnet.address;
    // Tailscale-style overlays give the interface a /32, so the subnet check cannot match.
    const overlay = isCgnat(target) ? candidates.find((c) => isCgnat(c.address)) : undefined;
    if (overlay) return overlay.address;
  }

  const penalty = (c: { nic: string; address: string }): number =>
    (/^(utun|tun|tap|tailscale|wg|docker|br-|bridge|veth|virbr|vmnet|vEthernet)/i.test(c.nic) ? 1 : 0) +
    (c.address.startsWith("169.254.") ? 2 : 0);
  return candidates.sort((a, b) => penalty(a) - penalty(b))[0]?.address ?? "127.0.0.1";
}

export interface EphemeralIsoServer {
  url: string;
  bind: string;
  port: number;
  sizeBytes: number;
  sha256: string;
  /** Requests that reached the image URL (scans of other paths are not counted). */
  requestCount(): number;
  close(): Promise<void>;
}

type ByteRange = { start: number; end: number } | "unsatisfiable" | null;

/** Parse a single byte range. `null` means "ignore the header and send everything" (RFC 7233 3.1). */
function parseRange(header: string | undefined, total: number): ByteRange {
  const match = /^bytes=[ \t]*(\d*)-(\d*)[ \t]*$/i.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix === 0 || total === 0) return "unsatisfiable";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : Infinity;
  if (end < start) return null;
  if (start >= total) return "unsatisfiable";
  return { start, end: Math.min(end, total - 1) };
}

function safeIsoFilename(filename: string | undefined): string {
  const stem = (filename ?? "image")
    .replace(/\.iso$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return `${stem || "image"}.iso`;
}

/**
 * Serve an image at an unguessable URL. Binds to the detected outbound address by default,
 * or to all interfaces when only `advertiseHost` is given.
 */
export async function startEphemeralIsoServer(
  image: Buffer,
  opts: { bind?: string; advertiseHost?: string; port?: number; filename?: string } = {},
): Promise<EphemeralIsoServer> {
  const bind = opts.bind ?? (opts.advertiseHost ? "0.0.0.0" : detectOutboundIpv4());
  const isWildcard = bind === "0.0.0.0" || bind === "::";
  const advertiseHost = opts.advertiseHost ?? (isWildcard ? detectOutboundIpv4() : bind);
  const sha256 = createHash("sha256").update(image).digest("hex");
  const etag = `"${sha256}"`;
  const urlPath = `/${randomBytes(12).toString("hex")}/${safeIsoFilename(opts.filename)}`;
  let requests = 0;

  const server = http.createServer((req, res) => {
    if ((req.url ?? "").split("?", 1)[0] !== urlPath) {
      res.writeHead(404, { "Content-Length": 0 }).end();
      return;
    }
    requests++;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Length": 0 }).end();
      return;
    }
    const headers = {
      "Accept-Ranges": "bytes",
      "Content-Type": "application/octet-stream",
      ETag: etag,
    };
    const ifRange = req.headers["if-range"];
    // Range is only defined for GET, and a stale If-Range validator voids it.
    const useRange = req.method === "GET" && (ifRange === undefined || ifRange === etag);
    const range = useRange ? parseRange(req.headers.range, image.length) : null;
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${image.length}`, "Content-Length": 0 }).end();
    } else if (range) {
      const body = image.subarray(range.start, range.end + 1);
      res
        .writeHead(206, {
          ...headers,
          "Content-Range": `bytes ${range.start}-${range.end}/${image.length}`,
          "Content-Length": body.length,
        })
        .end(body);
    } else {
      res.writeHead(200, { ...headers, "Content-Length": image.length });
      res.end(req.method === "HEAD" ? undefined : image);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, bind, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  const urlHost = net.isIPv6(advertiseHost) ? `[${advertiseHost}]` : advertiseHost;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${urlHost}:${port}${urlPath}`,
    bind,
    port,
    sizeBytes: image.length,
    sha256,
    requestCount: () => requests,
    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      })),
  };
}
