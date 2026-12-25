import { describe, expect, it, vi } from "vitest";
import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { SUBAGENT_FANOUT_TOOL_NAME } from "@goatcitadel/policy-engine";
import type { StoredChatGoalRun } from "@goatcitadel/storage";
import { goalStepMessageId } from "./chat-goal-run-messages.js";
import {
  broughtSomethingNew,
  readReplyProgress,
  withGoalComparisonKey,
  type GoalProgressStorage,
} from "./chat-goal-run-progress.js";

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

  /** A long result is kept as a file: what is left in the record names that file and differs on every run. */
  const stored = (pid: number, stdout: string) =>
    toolRun({
      args: { command: "pnpm test" },
      result: withGoalComparisonKey(
        { pid, exitCode: 1, stdout },
        {
          storedAsArtifact: true,
          artifactId: `a-${pid}`,
          artifactPath: `${pid}.json`,
          snippet: `{"pid":${pid}`,
          exitCode: 1,
        },
      ),
    });

  it("recognises the same long output again, and a long output that differs only at its end", () => {
    const long = "ok\n".repeat(20_000);
    expect(broughtSomethingNew([stored(11, `${long}3 failed in 4.2s`)], [stored(12, `${long}3 failed in 5.0s`)])).toBe(
      false,
    );
    expect(broughtSomethingNew([stored(11, `${long}3 failed`)], [stored(12, `${long}2 failed`)])).toBe(true);
  });

  it("does not count the same background command started or read again as new", () => {
    const started = (pid: number) =>
      toolRun({
        toolName: "shell.exec_background",
        args: { command: "pnpm dev" },
        result: { pid, outputId: `out-${pid}`, started: true, processIdentity: { creationFileTime: `${pid}` } },
      });
    expect(broughtSomethingNew([started(11)], [started(12)])).toBe(false);
    const read = (pid: number, stdout: string) =>
      toolRun({
        toolName: "shell.background_output",
        args: { outputId: `out-${pid}` },
        result: { pid, outputId: `out-${pid}`, command: "pnpm dev", stdout },
      });
    expect(broughtSomethingNew([read(11, "ready")], [read(12, "ready")])).toBe(false);
    expect(broughtSomethingNew([read(11, "ready")], [read(12, "crashed")])).toBe(true);
  });

  it("does not count reading the same stored output back as new", () => {
    const read = (id: string, pid: number) =>
      toolRun({
        toolName: "tool_artifact.read",
        args: { artifactId: id },
        result: { artifactId: id, content: `{ "outputId": "out-${pid}", "pid": ${pid}, "stdout": "3 failed" }` },
      });
    expect(broughtSomethingNew([read("a-1", 11)], [read("a-2", 12)])).toBe(false);
  });

  it("counts what helpers found, not that they were started again or failed", () => {
    const helpers = (id: string, status: string, output?: string) =>
      toolRun({
        toolName: SUBAGENT_FANOUT_TOOL_NAME,
        args: { subtasks: [{ objective: "Look" }] },
        result: { fanoutInvocationId: id, results: [{ index: 0, status, output, childSessionId: `chat-${id}` }] },
      });
    expect(broughtSomethingNew([], [helpers("1", "failed")])).toBe(false);
    expect(broughtSomethingNew([], [helpers("1", "completed", "Found A")])).toBe(true);
    expect(broughtSomethingNew([helpers("1", "completed", "Found A")], [helpers("2", "completed", "Found A")])).toBe(
      false,
    );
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
