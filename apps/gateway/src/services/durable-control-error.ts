const DURABLE_CONTROL_ERROR_NAMES = new Set([
  "DurableWorkerInterruptionError",
  "DurableWorkflowTimeoutError",
  "DurableRunPausedError",
  "DurableRunCancelledError",
]);

export function isDurableControlError(error: unknown): error is Error {
  return error instanceof Error && DURABLE_CONTROL_ERROR_NAMES.has(error.name);
}

/** The step's execution deadline passed: the work did not finish in time, unlike
 * a worker interruption, pause or cancel, which stop work from outside. */
export function isDurableWorkflowTimeout(error: unknown): error is Error {
  return error instanceof Error && error.name === "DurableWorkflowTimeoutError";
}
