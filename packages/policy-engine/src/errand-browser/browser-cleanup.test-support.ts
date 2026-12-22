import { rm } from "node:fs/promises";

// Snapshot both lists in the caller. A slow teardown must never pick up the next test's
// profiles. The existing hook deadline still owns failure, including a rejected close.
export async function finishBrowserCleanup(closes: Promise<void>[], profiles: string[]): Promise<void> {
  const started = performance.now();
  let closedAt: number | undefined;
  const report = () => {
    const now = performance.now();
    const timings = {
      close: Math.round((closedAt ?? now) - started),
      removeProfiles: closedAt === undefined ? "pending" : Math.round(now - closedAt),
    };
    process.stderr.write(`[errand-browser] cleanup (ms) ${JSON.stringify(timings)}\n`);
  };
  const slow = setTimeout(report, 5_000);
  try {
    const results = await Promise.allSettled(closes);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    closedAt = performance.now();
    // Chromium can flush late files after close. Async rm rechecks contents on each retry.
    await Promise.all(profiles.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
  } finally {
    clearTimeout(slow);
    if (performance.now() - started >= 1_000) report();
  }
}
