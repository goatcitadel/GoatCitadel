import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequest, ToolGrantRecord } from "@goatcitadel/contracts";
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
  it("adds the reviewed command and folder to a remembered shell grant only", async () => {
    const get = vi.fn(async () => ({
      kind: "shell.exec",
      preview: { command: "pnpm test", workingPath: "C:/work" },
    })) as unknown as (id: string) => Promise<ApprovalRequest>;
    const others = [grant({ toolPattern: "http.get" }), grant({ sourceApprovalId: undefined })];
    const [shell, ...rest] = await withRememberedCommands({ get }, [grant(), ...others]);
    expect(shell?.rememberedCommand).toEqual({ command: "pnpm test", cwd: "C:/work" });
    expect(rest).toEqual(others);
    expect(get).toHaveBeenCalledExactlyOnceWith("approval-1");
  });

  it("still lists the grant when its approval is gone or unreadable", async () => {
    const missing = { get: async () => Promise.reject(new Error("not found")) };
    expect(await withRememberedCommands(missing, [grant()])).toEqual([grant()]);
    const blank = { get: async () => ({ kind: "shell.exec", preview: {} }) as ApprovalRequest };
    expect(await withRememberedCommands(blank, [grant()])).toEqual([grant()]);
  });
});
