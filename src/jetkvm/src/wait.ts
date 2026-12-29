import { VideoState, currentVideoState, isCaptureTimeout } from "./session.js";
import { ScreenSettleTracker, decodeAnnexBToThumb, thumbDiffFraction } from "./video.js";

export interface WaitOptions {
  /** Counted from the call, so it includes the capture of the baseline. */
  waitMs: number;
  intervalMs: number;
  /** Fraction of changed thumbnail cells; 0 means any change. */
  threshold: number;
  area?: string;
  settleMs: number;
}

interface WaitSession {
  rpc<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  captureKeyframe(timeoutMs?: number, fresh?: boolean): Promise<Buffer>;
}

const MIN_CAPTURE_MS = 250;
const MAX_CAPTURE_MS = 10_000;

/** Time that one capture may take, so that a wait ends at most MIN_CAPTURE_MS after its deadline. */
export function captureBudgetMs(remainingMs: number): number {
  return Math.max(MIN_CAPTURE_MS, Math.min(remainingMs, MAX_CAPTURE_MS));
}

/**
 * Wait until the screen (or `area`) differs from how it looked at the call, and then has stayed still for
 * `settleMs`. `check` runs before each capture and may throw to end the wait.
 */
export async function waitForScreenChange(
  session: WaitSession,
  vs: VideoState,
  opts: WaitOptions,
  check: () => void = () => {},
): Promise<{ frame: Buffer; video: VideoState; diff: number }> {
  const { waitMs, intervalMs, area, settleMs } = opts;
  const deadline = Date.now() + waitMs;
  const remaining = () => deadline - Date.now();
  // Always fresh: a cached frame can predate input that was sent just before the wait.
  const capture = async () => {
    const frame = await session.captureKeyframe(captureBudgetMs(remaining()), true);
    return { frame, thumb: await decodeAnnexBToThumb(frame, vs.width, vs.height, area) };
  };

  const base = await capture();
  const tracker = new ScreenSettleTracker({ threshold: Math.max(opts.threshold, Number.EPSILON), settleMs });
  let prev: Buffer | null = null; // The previous frame, once the screen has changed.
  let lastError = "";
  while (remaining() > 0) {
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(0, remaining()))));
    check();
    let next: Awaited<ReturnType<typeof capture>>;
    try {
      next = await capture();
    } catch (err) {
      // The capture was cut short by the deadline of the wait; anything else is a real failure.
      if (!isCaptureTimeout(err) || remaining() > MIN_CAPTURE_MS) throw err;
      lastError = `; the last capture ${(err as Error).message}`;
      break;
    }
    const diff = thumbDiffFraction(base.thumb, next.thumb);
    const { changed, settled } = tracker.update(prev ? thumbDiffFraction(prev, next.thumb) : diff, Date.now());
    if (settled) {
      // The change may have been a new resolution.
      const video = await currentVideoState(session, vs, Math.max(1000, Math.min(remaining(), 5000)));
      return { frame: next.frame, video, diff };
    }
    if (changed) prev = next.thumb;
  }
  throw new Error(
    (prev
      ? `Screen changed but did not settle for ${settleMs}ms within ${waitMs}ms`
      : `Screen did not change by >=${opts.threshold} within ${waitMs}ms`) + lastError,
  );
}
