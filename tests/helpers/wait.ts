/**
 * Deterministic replacement for fixed `setTimeout` sleeps in integration tests.
 *
 * A fixed sleep is both slow (it always pays the worst-case latency) and flaky
 * (it still fails when the machine is slower than the author guessed). Polling
 * a real readiness predicate pays only for the work that actually happens and
 * fails with a message that names what was being awaited.
 */
export interface WaitForOptions {
  /** Maximum time to keep polling before rejecting. Default 5000 ms. */
  timeoutMs?: number;
  /** Delay between polls. Default 25 ms. */
  intervalMs?: number;
  /** Human-readable name for the awaited condition, used in the timeout error. */
  description?: string;
}

/**
 * Polls `predicate` until it returns a truthy value, then resolves with it.
 * Rejects with a descriptive error when `timeoutMs` elapses first. A predicate
 * that throws is treated as "not ready yet"; the most recent error is included
 * in the timeout message.
 */
export async function waitFor<T>(
  predicate: () => T | Promise<T>,
  opts: WaitForOptions = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = Math.max(1, opts.intervalMs ?? 25);
  const description = opts.description ?? 'condition';
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const detail =
        lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
      throw new Error(
        `waitFor: ${description} did not become true within ${timeoutMs}ms${detail}`
      );
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
