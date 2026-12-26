import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationError } from "@goatcitadel/contracts";
import { buildAppWithRequestKeys } from "./commit-truth.test-support.js";
import { hooksRoutes } from "./hooks.js";

const hook = {
  hookId: "hook-1",
  workspaceId: "workspace-1",
  label: "Notify",
  action: { type: "webhook", webhook: { url: "https://hooks.example.test/in", secretRef: "keychain:hook:1" } },
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
});

/** Sends the same request, key included, as a client does that got no answer. */
async function setUp(method: "POST" | "PATCH", save: () => Promise<unknown>, onAnswer?: () => void) {
  const services = { hooks: { createWorkspaceHook: save, updateWorkspaceHook: save } };
  app = await buildAppWithRequestKeys(hooksRoutes, services, onAnswer);
  const { label, action } = hook;
  return async () => {
    const { statusCode, body } = await app!.inject({
      method,
      url: `/api/v1/workspaces/workspace-1/hooks${method === "PATCH" ? "/hook-1" : ""}`,
      headers: { "idempotency-key": "one-request" },
      payload: method === "PATCH" ? { label } : { label, action, trigger: "tool.call.after", mode: "observe" },
    });
    return { statusCode, error: (JSON.parse(body) as { error?: unknown }).error };
  };
}

describe.each([
  ["POST", 201],
  ["PATCH", 200],
] as const)("repeating the request that saves a hook (%s)", (method, saved) => {
  it("saves nothing twice when only the answer was lost", async () => {
    const save = vi.fn(async () => hook);
    let answers = 0;
    const send = await setUp(method, save, () => {
      answers += 1;
      if (answers === 1) throw new Error("socket closed");
    });
    expect((await send()).statusCode).toBe(500);
    expect((await send()).statusCode).toBe(409);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("saves nothing twice when something failed after the save", async () => {
    const save = vi.fn(async () => {
      throw Object.assign(new Error("The hook was saved, but its audit line couldn't be written."), {
        mutationCommitted: true,
      });
    });
    const send = await setUp(method, save);
    expect((await send()).statusCode).toBe(500);
    expect((await send()).statusCode).toBe(409);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("may be sent again after a refusal", async () => {
    const save = vi.fn(async (): Promise<unknown> => hook);
    save.mockRejectedValueOnce(new ValidationError({ message: "Hook signing secret is required." }));
    const send = await setUp(method, save);
    expect(await send()).toEqual({ statusCode: 400, error: "Hook signing secret is required." });
    expect((await send()).statusCode).toBe(saved);
    expect(save).toHaveBeenCalledTimes(2);
  });
});
