import { describe, expect, it, vi } from "vitest";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import type { StoredChatGoalRun } from "@goatcitadel/storage";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import { broughtSomethingNew, readReplyProgress, type GoalProgressStorage } from "./chat-goal-run-progress.js";

const toolRun = (overrides: Partial<ChatToolRunRecord>) =>
  ({ toolName: "shell.exec", status: "executed", args: {}, result: { ok: true }, ...overrides }) as ChatToolRunRecord;
const shell = (pid: number, stdout: string, command = "pnpm test") =>
  toolRun({ args: { command }, result: { pid, exitCode: 1, stdout, stderr: "" } });

describe("whether a reply brought something new", () => {
  it("does not count the same command again as new", () => {
    expect(broughtSomethingNew([shell(11, "3 failed in 4.2s")], [shell(12, "3 failed in 5.0s")])).toBe(false);
  });

  it("counts a different result, or a different command", () => {
    expect(broughtSomethingNew([shell(11, "3 failed in 4.2s")], [shell(12, "2 failed in 4.2s")])).toBe(true);
    expect(broughtSomethingNew([shell(11, "ok")], [shell(12, "ok", "pnpm lint")])).toBe(true);
  });

  it("counts nothing for a reply without tool calls, or with only failed ones", () => {
    expect(broughtSomethingNew([], [])).toBe(false);
    expect(broughtSomethingNew([shell(11, "x")], [])).toBe(false);
    expect(broughtSomethingNew([], [{ ...shell(11, "x"), status: "failed" }])).toBe(false);
  });

  it("evens out times deep inside a result, and leaves the records as they were", () => {
    const at = (time: string) => toolRun({ result: { files: [{ note: `saved at 10:00:${time}` }] } });
    const reply = at("07");
    expect(broughtSomethingNew([at("01")], [reply])).toBe(false);
    expect(reply.result).toEqual({ files: [{ note: "saved at 10:00:07" }] });
  });
});

describe("which earlier replies a reply is compared with", () => {
  const CREATED = "2026-12-24T10:00:00.000Z";
  const run = { sessionId: "chat-1", createdAt: CREATED } as StoredChatGoalRun;
  const goalTurn = (turnId: string, startedAt = "2026-12-24T11:00:00.000Z") => ({
    turnId,
    userMessageId: goalStepMessageId(turnId),
    startedAt,
  });

  function storageWith(lineage: object[], runs: Record<string, ChatToolRunRecord[]>) {
    const listByTurnIds = vi.fn(
      async (turnIds: string[]) => new Map(turnIds.flatMap((id) => (runs[id] ? [[id, runs[id]] as const] : []))),
    );
    const listLineageFrom = vi.fn(async () => lineage);
    const storage = { chatTurnTraces: { listLineageFrom }, chatToolRuns: { listByTurnIds } };
    return { listByTurnIds, listLineageFrom, storage: storage as unknown as GoalProgressStorage };
  }

  it("takes the 50 newest replies of this goal on this branch of the chat", async () => {
    const earlier = Array.from({ length: 60 }, (_, index) => goalTurn(`reply-${60 - index}`));
    const t = storageWith(
      [
        goalTurn("now"),
        { turnId: "mine", userMessageId: "user-1", startedAt: "2026-12-24T11:00:00.000Z" },
        ...earlier,
        goalTurn("older-goal", "2026-12-24T09:00:00.000Z"),
      ],
      {},
    );
    expect(await readReplyProgress(t.storage, run, "now")).toBe(false);
    expect(t.listLineageFrom).toHaveBeenCalledWith("chat-1", "now");
    expect(t.listByTurnIds).toHaveBeenCalledWith(["now", ...earlier.slice(0, 50).map(({ turnId }) => turnId)]);
  });

  it("does not count the operator's own messages, an older goal or another branch against a reply", async () => {
    const same = [shell(1, "3 failed")];
    const lineage = [
      goalTurn("now"),
      { turnId: "mine", userMessageId: "user-1", startedAt: "2026-12-24T11:00:00.000Z" },
      goalTurn("older-goal", "2026-12-24T09:00:00.000Z"),
    ];
    const runs = { now: same, mine: same, "older-goal": same, "other-branch": same };
    expect(await readReplyProgress(storageWith(lineage, runs).storage, run, "now")).toBe(true);
    const repeated = storageWith([...lineage, goalTurn("before")], { ...runs, before: same });
    expect(await readReplyProgress(repeated.storage, run, "now")).toBe(false);
  });
});
