import { setTimeout as delay } from "node:timers/promises";
import { ErrandBrowserLaunchError, type ErrandBrowserSession } from "@goatcitadel/policy-engine";

// The launcher releases its profile lock before rejecting. No steps have run yet.
export async function launchWithRetry(launch: () => Promise<ErrandBrowserSession>, signal: AbortSignal) {
  try {
    return await launch();
  } catch (error) {
    if (
      !(error instanceof ErrandBrowserLaunchError) ||
      error.code !== "launch_failed" ||
      !/timeout|timed out|ETIMEDOUT|EBUSY|EPIPE|target page, context or browser has been closed/i.test(error.message)
    )
      throw error;
    await delay(200, undefined, { signal });
    signal.throwIfAborted();
    return launch();
  }
}
