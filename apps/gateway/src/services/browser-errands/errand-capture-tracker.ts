/** A caller's timeout does not cancel an in-flight screenshot or its overlay cleanup. */
export function createErrandCaptureTracker() {
  let pending = false;
  return {
    get pending() {
      return pending;
    },
    async run(capture: () => Promise<Buffer>): Promise<Buffer> {
      pending = true;
      try {
        return await capture();
      } finally {
        pending = false;
      }
    },
  };
}
