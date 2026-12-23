/**
 * Boot-time retries (CHG-0002). After the nightly backup restart on 2026-12-23, the service started before 237
 * had an address: the metrics bind failed with EADDRNOTAVAIL and the spend read with ENETUNREACH, and neither
 * was tried again. Both are retried here in the background, so the API port never waits for them.
 */

/** Seconds between tries. The last one repeats. */
export const BACKOFF_S = [2, 5, 10, 30, 60];

/**
 * Calls `attempt` now and again after each delay until it returns true, or until `maxTries`. An attempt that
 * throws counts as a false. Returns whether it succeeded. The first try is made before the first `await`.
 */
export async function retryUntil(
  attempt: (n: number) => boolean | Promise<boolean>,
  opts: { maxTries?: number; delaysS?: number[]; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<boolean> {
  const delays = opts.delaysS ?? BACKOFF_S;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const max = opts.maxTries ?? Infinity;
  for (let n = 1; n <= max; n++) {
    try {
      if (await attempt(n)) return true;
    } catch {
      // The attempt logs its own reason.
    }
    if (n < max) await sleep(delays[Math.min(n, delays.length) - 1]! * 1000);
  }
  return false;
}
