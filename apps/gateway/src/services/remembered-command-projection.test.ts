import { describe, expect, it, vi } from "vitest";
import type { ApprovalReplayEvent, ToolGrantRecord } from "@goatcitadel/contracts";
import { withRememberedCommands } from "./remembered-command-projection.js";

const grant = (overrides: Partial<ToolGrantRecord> = {}): ToolGrantRecord => ({
  grantId: "grant-1",
  toolPattern: "shell.exec",
  decision: "allow",
  scope: "session",
  scopeRef: "session-1",
  grantType: "persistent",
  createdBy: "operator",
  createdAt: "2026-12-20T00:00:00.000Z",
  sourceApprovalId: "approval-1",
  argsSha256: "a".repeat(64),
  ...overrides,
});

describe("withRememberedCommands", () => {
  const events = (payload: Record<string, unknown>) =>
    vi.fn(async () => [
      { eventType: "created", payload: { rememberedCommand: { command: "not this one" } } },
      { eventType: "pending_action_registered", payload },
    ]) as unknown as (id: string) => Promise<ApprovalReplayEvent[]>;

  it("adds the registered command and folder to a remembered shell grant only", async () => {
    const listByApprovalId = events({ rememberedCommand: { command: "pnpm test", cwd: "C:/work" } });
    const others = [grant({ toolPattern: "http.get" }), grant({ sourceApprovalId: undefined })];
    const [shell, ...rest] = await withRememberedCommands({ listByApprovalId }, [grant(), ...others]);
    expect(shell?.rememberedCommand).toEqual({ command: "pnpm test", cwd: "C:/work" });
    expect(rest).toEqual(others);
    expect(listByApprovalId).toHaveBeenCalledExactlyOnceWith("approval-1");
  });

  it("still lists the grant when its registration is gone or unreadable", async () => {
    const missing = { listByApprovalId: async () => Promise.reject(new Error("not found")) };
    expect(await withRememberedCommands(missing, [grant()])).toEqual([grant()]);
    for (const payload of [{}, { rememberedCommand: "pnpm test" }, { rememberedCommand: { command: 1 } }]) {
      expect(await withRememberedCommands({ listByApprovalId: events(payload) }, [grant()])).toEqual([grant()]);
    }
  });
});
