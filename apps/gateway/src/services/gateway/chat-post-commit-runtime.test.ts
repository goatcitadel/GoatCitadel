import { expect, it, vi } from "vitest";
import { deferCommittedChatWork } from "./chat-post-commit-runtime.js";

it("tracks committed work before returning to the foreground and lets shutdown drain it", async () => {
  const tracked: Promise<void>[] = [];
  const save = vi.fn(async (_turnId: string) => {});
  const handoff = deferCommittedChatWork((task) => tracked.push(task), save);
  await handoff("turn-1");
  expect(tracked).toHaveLength(1);
  expect(save).not.toHaveBeenCalled();
  await Promise.all(tracked);
  expect(save).toHaveBeenCalledExactlyOnceWith("turn-1");
});

it("leaves background failures observable without retrying the committed turn", async () => {
  const tracked: Promise<void>[] = [];
  const handoff = deferCommittedChatWork(
    (task) => tracked.push(task),
    async () => {
      throw new Error("downstream failure");
    },
  );
  await expect(handoff()).resolves.toBeUndefined();
  await expect(tracked[0]).rejects.toThrow("downstream failure");
});
