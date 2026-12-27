import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STALE_LOCK_MS = 90_000;
const POLL_MS = 150;

interface LockInfo {
  pid: number;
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

function tryClearStaleLock(lockPath: string): void {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const info = JSON.parse(raw) as Partial<LockInfo>;
    const age = typeof info.createdAt === "number" ? Date.now() - info.createdAt : Infinity;
    const alive = typeof info.pid === "number" ? isPidAlive(info.pid) : false;
    if (!alive || (!info.persistent && age > STALE_LOCK_MS)) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock disappeared concurrently.
    }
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

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        const payload: LockInfo = {
          pid: process.pid,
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
        throw new Error(`Timed out waiting for device lock ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
}
