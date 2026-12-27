import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** How long an unreadable lock file is left alone: its owner may still be writing it. */
const STALE_LOCK_MS = 90_000;
const POLL_MS = 150;

interface LockInfo {
  pid: number;
  /** Tells apart the locks that one process, or a later one with the same PID, has held. */
  nonce: string;
  createdAt: number;
  persistent?: boolean;
}

/** Canonical lock key: a `device:<id>` key or a host URL, lowercased, without trailing slashes on URLs. */
export function normalizeLockKey(hostOrKey: string): string {
  const key = hostOrKey.trim().toLowerCase();
  return key.startsWith("device:") ? key : key.replace(/\/+$/, "");
}

export function hostHash(hostOrKey: string): string {
  return createHash("sha256").update(normalizeLockKey(hostOrKey)).digest("hex").slice(0, 16);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means process exists but owned by another user.
    return code === "EPERM";
  }
}

/** The content of a lock file, or null if it is missing or unreadable. */
function readLock(lockPath: string): Partial<LockInfo> | null {
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockInfo> | null;
    return typeof info?.pid === "number" ? info : null;
  } catch {
    return null;
  }
}

/** Remove the lock of a dead process, or an old unreadable one. A live process keeps its lock at any age. */
function tryClearStaleLock(lockPath: string): void {
  try {
    const info = readLock(lockPath);
    const stale = info ? !isPidAlive(info.pid!) : Date.now() - fs.statSync(lockPath).mtimeMs > STALE_LOCK_MS;
    if (stale) fs.unlinkSync(lockPath);
  } catch {
    // Lock disappeared concurrently.
  }
}

export async function acquireDeviceLock(
  hostOrKey: string,
  timeoutMs: number,
  opts?: { persistent?: boolean },
): Promise<() => void> {
  const hash = hostHash(hostOrKey);
  const lockPath = path.join(os.tmpdir(), `jetkvm-${hash}.lock`);
  const deadline = Date.now() + timeoutMs;
  const nonce = randomBytes(12).toString("hex");

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        const payload: LockInfo = {
          pid: process.pid,
          nonce,
          createdAt: Date.now(),
          ...(opts?.persistent ? { persistent: true } : {}),
        };
        fs.writeFileSync(fd, JSON.stringify(payload) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return () => {
        if (released) return;
        released = true;
        // The file may have been removed by hand and now belong to someone else.
        const current = readLock(lockPath);
        if (current?.pid !== process.pid || current.nonce !== nonce) return;
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Ignore if already removed.
        }
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      tryClearStaleLock(lockPath);
      if (Date.now() >= deadline) {
        const pid = readLock(lockPath)?.pid;
        throw new Error(
          `Timed out waiting for device lock ${lockPath}${pid === undefined ? "" : ` (held by process ${pid})`}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
}
