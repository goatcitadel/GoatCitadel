import type { ComputerAction } from "@goatcitadel/policy-engine";
import { createHash } from "node:crypto";

/** Keep only short-lived digests. No typed text or screen bytes in the action history. */
export class ErrandStalls {
  private recent: string[] = [];
  private redirects = 0;
  private frame = "";
  reset() {
    this.recent = [];
    this.redirects = 0;
  }
  see(png: Buffer) {
    this.frame = createHash("sha256").update(png).digest("hex");
  }
  check(actions: ComputerAction[], url: string) {
    const a = actions[0];
    if (actions.length !== 1 || !a || !(a.type === "navigate" || a.type === "scroll" || a.type === "click")) {
      this.recent = [];
      return;
    }
    const key = createHash("sha256")
      .update(JSON.stringify([url, a, this.frame]))
      .digest("hex");
    const n = this.recent.length;
    const repeat = this.recent[n - 1] === key;
    const cycle = n >= 3 && this.recent[n - 2] === key && this.recent[n - 3] === this.recent[n - 1];
    const blocked = (repeat && this.recent[n - 2] === key) || (cycle && this.recent[n - 4] === key);
    if (blocked) return ++this.redirects > 1 ? "end" : "block";
    this.recent.push(key);
    if (this.recent.length > 5) this.recent.shift();
    return repeat || cycle ? "warn" : undefined;
  }
}
