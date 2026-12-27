/** Lets a few calls run at once. The others wait in line, and leave it when they are stopped. */
export class CallGate {
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  public constructor(private readonly mostAtOnce: number) {}

  public async run<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    await this.enter(signal);
    try {
      signal.throwIfAborted();
      return await call();
    } finally {
      this.leave();
    }
  }

  private async enter(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.running < this.mostAtOnce) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const goAhead = () => {
        signal.removeEventListener("abort", giveUp);
        resolve();
      };
      const giveUp = () => {
        this.waiting.splice(this.waiting.indexOf(goAhead), 1);
        reject(signal.reason as Error);
      };
      this.waiting.push(goAhead);
      signal.addEventListener("abort", giveUp, { once: true });
    });
  }

  /** The next one in line takes over the place itself, so nobody who comes later can slip in. */
  private leave(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running -= 1;
  }
}
