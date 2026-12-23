/**
 * Tasks one background worker is running side by side, plus the signal that wakes the loop feeding
 * them. The owner decides what may start; this only tracks what is running and when that changes.
 */
export class WorkerLanes<Facts> {
  private readonly running = new Map<string, { facts: Facts; task: Promise<void> }>();
  private wakeWaiter: (() => void) | undefined;
  private changed = false;

  public get size(): number {
    return this.running.size;
  }

  public has(id: string): boolean {
    return this.running.has(id);
  }

  public facts(): Facts[] {
    return [...this.running.values()].map((entry) => entry.facts);
  }

  /** `run` must settle its own failures: a rejection here has no owner left to report to. */
  public start(id: string, facts: Facts, run: () => Promise<void>): void {
    if (this.running.has(id)) throw new Error(`Background work ${id} is already running.`);
    const task = run().finally(() => {
      this.running.delete(id);
      this.wake();
    });
    this.running.set(id, { facts, task });
  }

  /** Ends the current wait, or the next one when the loop is not waiting yet. */
  public wake(): void {
    this.changed = true;
    this.wakeWaiter?.();
  }

  /** Resolves once a task ends or `wake` is called. */
  public async waitForChange(): Promise<void> {
    if (!this.changed) {
      await new Promise<void>((resolve) => {
        this.wakeWaiter = resolve;
      });
      this.wakeWaiter = undefined;
    }
    this.changed = false;
  }

  public async settled(): Promise<void> {
    await Promise.allSettled([...this.running.values()].map((entry) => entry.task));
  }
}
