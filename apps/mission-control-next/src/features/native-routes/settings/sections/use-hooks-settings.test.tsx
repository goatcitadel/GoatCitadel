import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECRET_REDACTION_MARKER,
  type HookRecord,
  type HookRunRecord,
  type HookUpdateInput,
} from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { useHooksSettings } from "./use-hooks-settings";
import { __resetSessionDraftsForTests } from "../../library/session-drafts";
import { __resetIntegrationConnectionMutationsForTests } from "../integration-connection-mutation";
const api = vi.hoisted(() => ({
  createWorkspaceHook: vi.fn(),
  deleteWorkspaceHook: vi.fn(),
  fetchWorkspaceHookRuns: vi.fn(),
  fetchWorkspaceHooks: vi.fn(),
  redriveWorkspaceHookRun: vi.fn(),
  testWorkspaceHook: vi.fn(),
  updateWorkspaceHook: vi.fn(),
}));
vi.mock("./hooks-api", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({
  getGatewayApiBaseUrl: () => "http://hook-fixture",
  // Owner writes are attempt-tracked; these tests do not identify attempts, so dispatch passes straight through.
  captureMutationAttempt: (dispatch: () => Promise<unknown>) => dispatch(),
}));
const stamp = "2026-09-30T12:00:00.000Z";
const form = {
  label: "Observer",
  trigger: "tool.call.after" as const,
  mode: "observe" as const,
  url: "https://fixture.invalid/private-path",
  secret: "synthetic-not-retained",
};
const hook: HookRecord = {
  hookId: "hook",
  workspaceId: "one",
  label: "Observer",
  trigger: "tool.call.after",
  phase: "after",
  mode: "observe",
  enabled: true,
  priority: 100,
  timeoutMs: 5000,
  failPolicy: "open",
  dataScope: "metadata",
  action: { type: "webhook", webhook: { url: SECRET_REDACTION_MARKER, secretRef: "keychain:fixture" } },
  createdAt: stamp,
  updatedAt: stamp,
};
const run: HookRunRecord = {
  runId: "run",
  hookId: hook.hookId,
  workspaceId: "one",
  trigger: hook.trigger,
  entityType: "hook_test",
  entityId: hook.hookId,
  mode: "observe",
  status: "completed",
  idempotencyKey: "fixture-run",
  attemptCount: 1,
  createdAt: stamp,
  updatedAt: stamp,
};
/** What the Gateway answers after an edit: the address stays hidden, and a new secret becomes a new reference. */
function saved(current: HookRecord, { action, ...fields }: HookUpdateInput): HookRecord {
  const rotated = action?.type === "webhook" && action.webhook.secret;
  return {
    ...current,
    ...fields,
    ...(rotated
      ? { action: { type: "webhook", webhook: { url: SECRET_REDACTION_MARKER, secretRef: "keychain:rotated" } } }
      : {}),
    updatedAt: "2026-09-30T12:05:00.000Z",
  };
}
const refusal = (status: number, error: string) =>
  new ApiRequestError(`API error ${status}`, {
    kind: "http",
    method: "PATCH",
    path: "/api/v1/workspaces/one/hooks/hook",
    status,
    body: { error },
  });
let root: ReactTestRenderer, s: ReturnType<typeof useHooksSettings>, hooks: HookRecord[], runs: HookRunRecord[];
function Harness({ workspaceId = "one" }) {
  s = useHooksSettings(workspaceId);
  return null;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
async function mount(workspaceId = "one") {
  await act(async () => {
    root = create(<Harness workspaceId={workspaceId} />);
  });
}
async function createReview() {
  await act(async () => s.openView("new"));
  await act(async () => s.setForm(form));
  await act(async () => s.reviewCreate());
}
beforeEach(() => {
  vi.resetAllMocks();
  __resetSessionDraftsForTests();
  __resetIntegrationConnectionMutationsForTests();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No live transport in hook lifecycle tests");
    }),
  );
  hooks = [];
  runs = [];
  api.fetchWorkspaceHooks.mockImplementation(async (workspaceId: string) => ({
    items: structuredClone(hooks.filter((item) => item.workspaceId === workspaceId)),
  }));
  api.fetchWorkspaceHookRuns.mockImplementation(async (workspaceId: string) => ({
    items: structuredClone(runs.filter((item) => item.workspaceId === workspaceId)),
  }));
  api.createWorkspaceHook.mockImplementation(async () => {
    hooks = [hook];
    return structuredClone(hook);
  });
  api.deleteWorkspaceHook.mockImplementation(async () => {
    hooks = [];
    return { deleted: true };
  });
  api.testWorkspaceHook.mockImplementation(async () => {
    runs = [run];
    return structuredClone(run);
  });
  api.updateWorkspaceHook.mockImplementation(async (_workspaceId: string, hookId: string, input: HookUpdateInput) => {
    hooks = hooks.map((item) => (item.hookId === hookId ? saved(item, input) : item));
    return structuredClone(hooks.find((item) => item.hookId === hookId)!);
  });
  api.redriveWorkspaceHookRun.mockImplementation(async () => {
    const receipt: HookRunRecord = {
      ...run,
      runId: "redrive",
      status: "queued",
      idempotencyKey: "fixture-redrive",
      attemptCount: 0,
    };
    runs = [receipt, run];
    return receipt;
  });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
});
describe("shared reviewed hook lifecycle", () => {
  it("cancels before writes and retains public fields without endpoint or signing secret", async () => {
    await mount();
    await createReview();
    expect(s.review?.description).toContain("Future matching events may send metadata");
    expect(s.review?.description).not.toContain(form.secret);
    await act(async () => s.cancelReview());
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.createWorkspaceHook).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    await mount();
    expect(s.form.label).toBe(form.label);
    expect(s.form.url).toBe("");
    expect(s.form.secret).toBe("");
  });
  it("admits one reviewed create and verifies public receipt/custody plus canonical readback", async () => {
    await mount();
    await createReview();
    expect(api.createWorkspaceHook).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.all([s.confirmReview(), s.confirmReview()]);
    });
    expect(api.createWorkspaceHook).toHaveBeenCalledExactlyOnceWith("one", {
      label: form.label,
      trigger: form.trigger,
      mode: form.mode,
      enabled: true,
      priority: 100,
      timeoutMs: 5000,
      failPolicy: "open",
      dataScope: "metadata",
      action: { type: "webhook", webhook: { url: form.url, secret: form.secret } },
    });
    expect(s.notice?.message).toContain("private endpoint and secret values are hidden");
    expect(s.notice?.message).not.toContain(form.secret);
    expect(s.form.secret).toBe("");
    expect(s.form.url).toBe("");
    expect(s.mutation.locked).toBe(false);
    expect(s.review).toBeNull();
  });
  it("withholds a create after a workspace round trip during preflight", async () => {
    await mount();
    await createReview();
    const pending = deferred<{ items: HookRecord[] }>();
    api.fetchWorkspaceHooks.mockReturnValueOnce(pending.promise);
    let action!: Promise<boolean>;
    await act(async () => {
      action = s.confirmReview();
    });
    await act(async () => root.update(<Harness workspaceId="two" />));
    await act(async () => root.update(<Harness workspaceId="one" />));
    await act(async () => {
      pending.resolve({ items: [] });
      await action;
    });
    expect(api.createWorkspaceHook).not.toHaveBeenCalled();
    expect(s.mutation.locked).toBe(false);
    expect(s.form.url).toBe("");
    expect(s.form.secret).toBe("");
  });
  it("withholds a create after editing away and back during preflight", async () => {
    await mount();
    await createReview();
    const pending = deferred<{ items: HookRecord[] }>();
    api.fetchWorkspaceHooks.mockReturnValueOnce(pending.promise);
    let action!: Promise<boolean>;
    await act(async () => {
      action = s.confirmReview();
    });
    await act(async () => s.setForm({ ...form, label: "Different" }));
    await act(async () => s.setForm(form));
    await act(async () => {
      pending.resolve({ items: [] });
      await action;
    });
    expect(api.createWorkspaceHook).not.toHaveBeenCalled();
  });
  it("acknowledges the late origin without clearing newer inputs or publishing old notices", async () => {
    await mount();
    await createReview();
    const pending = deferred<HookRecord>();
    api.createWorkspaceHook.mockReturnValueOnce(pending.promise);
    let action!: Promise<boolean>;
    await act(async () => {
      action = s.confirmReview();
    });
    await act(async () => s.setForm({ ...form, label: "New input", secret: "new-secret" }));
    await act(async () => {
      hooks = [hook];
      pending.resolve(hook);
      await action;
    });
    expect(s.form.label).toBe("New input");
    expect(s.form.secret).toBe("new-secret");
    expect(s.notice).toBeNull();
    expect(s.mutation.locked).toBe(false);
  });
  for (const failure of ["lost response", "foreign receipt", "unconfirmed readback"] as const)
    it(`retains shared workspace uncertainty after ${failure}`, async () => {
      await mount();
      await createReview();
      if (failure === "lost response") api.createWorkspaceHook.mockRejectedValueOnce(new Error("Response lost"));
      if (failure === "foreign receipt")
        api.createWorkspaceHook.mockResolvedValueOnce({ ...hook, workspaceId: "other" });
      if (failure === "unconfirmed readback") api.createWorkspaceHook.mockResolvedValueOnce(hook);
      await act(async () => {
        await s.confirmReview();
      });
      expect(s.mutation.phase).toBe("uncertain");
      await act(async () => root.unmount());
      await mount();
      expect(s.mutation.locked).toBe(true);
      await createReview();
      expect(s.review).toBeNull();
      expect(api.createWorkspaceHook).toHaveBeenCalledOnce();
      await act(async () => root.unmount());
      await mount("two");
      expect(s.mutation.locked).toBe(false);
    });
  it("reviews a real test and reports the exact failed delivery rather than success", async () => {
    hooks = [hook];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.reviewHook("test", hook));
    expect(s.review?.description).toContain("real configured delivery path");
    expect(api.testWorkspaceHook).not.toHaveBeenCalled();
    api.testWorkspaceHook.mockImplementationOnce(async () => {
      const saved = { ...run, status: "failed" as const };
      runs = [saved];
      return saved;
    });
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.testWorkspaceHook).toHaveBeenCalledExactlyOnceWith("one", "hook");
    expect(s.notice?.message).toContain("failed, attempt 1");
    expect(s.mutation.locked).toBe(false);
  });
  it("only replays a fresh completed observer and preserves queued outcome truth", async () => {
    hooks = [hook];
    runs = [run];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.reviewRedrive({ ...run, status: "running" }));
    expect(s.review).toBeNull();
    await act(async () => s.reviewRedrive(run));
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.redriveWorkspaceHookRun).toHaveBeenCalledExactlyOnceWith("one", "run");
    expect(s.notice?.message).toContain("queued, attempt 0");
    expect(s.notice?.message).toContain("does not prove delivery");
  });
  it("turns a hook off and on at once, then lists the record it read back", async () => {
    hooks = [{ ...hook, fromPlugin: { pluginId: "meeting-tools", name: "Meeting tools" } }];
    await mount();
    await act(async () => s.selectHook("hook"));
    api.fetchWorkspaceHooks.mockClear();
    api.fetchWorkspaceHookRuns.mockClear();
    let done!: Promise<boolean>;
    const answer = deferred<void>();
    api.updateWorkspaceHook.mockImplementationOnce(async (_workspaceId: string, _hookId: string, input) => {
      await answer.promise;
      hooks = [saved(hooks[0]!, input)];
      return structuredClone(hooks[0]!);
    });
    await act(async () => {
      done = s.switchHook(s.selectedHook!);
    });
    expect(s.review).toBeNull();
    expect(s.switching).toBe("hook");
    // A second press while the first is saving sends nothing.
    await act(async () => {
      await expect(s.switchHook(s.selectedHook!)).resolves.toBe(false);
    });
    await act(async () => {
      answer.resolve();
      await expect(done).resolves.toBe(true);
    });
    expect(api.updateWorkspaceHook).toHaveBeenCalledExactlyOnceWith("one", "hook", { enabled: false });
    expect(s.selectedHook).toMatchObject({ enabled: false, fromPlugin: { name: "Meeting tools" } });
    expect(s.notice).toMatchObject({ tone: "success" });
    expect(s.notice?.message).toContain("Observer is turned off");
    expect(s.switching).toBeNull();
    expect(s.mutation.locked).toBe(false);
    // One read back, and no reload of the page around it.
    expect(api.fetchWorkspaceHooks).toHaveBeenCalledOnce();
    expect(api.fetchWorkspaceHookRuns).not.toHaveBeenCalled();
    await act(async () => {
      await s.switchHook(s.selectedHook!);
    });
    expect(api.updateWorkspaceHook).toHaveBeenLastCalledWith("one", "hook", { enabled: true });
    expect(s.selectedHook?.enabled).toBe(true);
    expect(s.notice?.message).toContain("Observer is turned on");
  });
  it("says why a hook was not turned on and stays usable, but locks when the answer is lost or contradicted", async () => {
    hooks = [{ ...hook, enabled: false }];
    await mount();
    await act(async () => s.selectHook("hook"));
    api.updateWorkspaceHook.mockRejectedValueOnce(
      refusal(400, "This hook's signing secret is missing, so it can't be turned on. Give it a new one first."),
    );
    await act(async () => {
      await expect(s.switchHook(s.selectedHook!)).resolves.toBe(false);
    });
    expect(s.notice).toMatchObject({ tone: "error" });
    expect(s.notice?.message).toContain("signing secret is missing");
    expect(s.mutation.locked).toBe(false);
    expect(s.selectedHook?.enabled).toBe(false);

    // The Gateway says it saved the change, but the list it then sends still has the hook off.
    api.updateWorkspaceHook.mockResolvedValueOnce({ ...hook, enabled: true });
    await act(async () => {
      await s.switchHook(s.selectedHook!);
    });
    expect(s.mutation.phase).toBe("uncertain");
    expect(s.notice?.tone).toBe("error");
  });
  it.each([
    ["a dropped connection", new Error("Response lost")],
    [
      "an attempt the Gateway may already have carried out",
      refusal(409, "Request already in progress for this Idempotency-Key"),
    ],
    ["a server failure", refusal(500, "Internal error")],
  ])("keeps the page locked after %s", async (_name, error) => {
    hooks = [hook];
    await mount();
    await act(async () => s.selectHook("hook"));
    api.updateWorkspaceHook.mockRejectedValueOnce(error);
    await act(async () => {
      await s.switchHook(s.selectedHook!);
    });
    expect(s.mutation.phase).toBe("uncertain");
  });
  it("reviews an edit in plain words, then sends only what changed", async () => {
    hooks = [hook];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.openEdit());
    expect(s.view).toBe("edit");
    expect(s.editForm).toEqual({
      label: "Observer",
      failPolicy: "open",
      priority: "100",
      timeoutSeconds: "5",
      url: "",
      secret: "",
    });
    await act(async () => s.reviewEdit());
    expect(s.review).toBeNull();
    expect(s.notice?.message).toContain("Nothing has changed");
    await act(async () =>
      s.setEditForm({
        ...s.editForm!,
        label: " Renamed ",
        priority: "-5",
        timeoutSeconds: "0.25",
        secret: "rotated-secret",
      }),
    );
    await act(async () => s.reviewEdit());
    expect(s.review?.title).toBe("Save changes to Observer?");
    for (const line of ["Renamed", "from 100 to -5", "from 5 s to 250 ms", "signing secret is replaced"])
      expect(s.review?.description).toContain(line);
    expect(s.review?.description).not.toContain("rotated-secret");
    expect(api.updateWorkspaceHook).not.toHaveBeenCalled();
    await act(async () => {
      await Promise.all([s.confirmReview(), s.confirmReview()]);
    });
    expect(api.updateWorkspaceHook).toHaveBeenCalledExactlyOnceWith("one", "hook", {
      label: "Renamed",
      priority: -5,
      timeoutMs: 250,
      action: { type: "webhook", webhook: { url: SECRET_REDACTION_MARKER, secret: "rotated-secret" } },
    });
    expect(s.view).toBe("hook");
    expect(s.editForm).toBeNull();
    expect(s.selectedHook).toMatchObject({ label: "Renamed", priority: -5, timeoutMs: 250 });
    expect(s.notice?.message).toBe("Changes to Renamed saved.");
    // Only a new address: the saved secret isn't named, so the Gateway keeps it.
    await act(async () => s.openEdit());
    await act(async () => s.setEditForm({ ...s.editForm!, url: "https://new.example.com/path" }));
    await act(async () => s.reviewEdit());
    expect(s.review?.description).toContain("https://new.example.com/path");
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.updateWorkspaceHook).toHaveBeenLastCalledWith("one", "hook", {
      action: { type: "webhook", webhook: { url: "https://new.example.com/path" } },
    });
  });
  it.each([
    ["label", "  ", /label/i],
    ["priority", "1.5", /whole number/i],
    ["priority", "10001", /whole number/i],
    ["timeoutSeconds", "0.1", /0\.25 to 60/],
    ["timeoutSeconds", "", /0\.25 to 60/],
    ["url", "http://plain.example.com", /https/i],
    ["url", "https://user:pass@example.com", /user name or password/i],
  ] as const)("refuses an edit whose %s is %j before the Gateway sees it", async (field, value, reason) => {
    hooks = [hook];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.openEdit());
    await act(async () => s.setEditForm({ ...s.editForm!, [field]: value }));
    await act(async () => s.reviewEdit());
    expect(s.review).toBeNull();
    expect(s.notice?.message).toMatch(reason);
    expect(s.editForm?.[field]).toBe(value);
  });
  it("keeps the typed changes when the Gateway refuses them or the hook changed meanwhile", async () => {
    hooks = [hook];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.openEdit());
    await act(async () => s.setEditForm({ ...s.editForm!, url: "https://other.example.com/x" }));
    await act(async () => s.reviewEdit());
    api.updateWorkspaceHook.mockRejectedValueOnce(refusal(400, "Hook host other.example.com is not yet allowlisted."));
    await act(async () => {
      await s.confirmReview();
    });
    expect(s.notice).toMatchObject({ tone: "error", message: "Hook host other.example.com is not yet allowlisted." });
    expect(s.view).toBe("edit");
    expect(s.editForm?.url).toBe("https://other.example.com/x");
    expect(s.mutation.locked).toBe(false);

    // Someone else changed the priority: the first try stops, the next one only carries this edit.
    await act(async () => s.reviewEdit());
    hooks = [{ ...hook, priority: 7 }];
    await act(async () => {
      await s.confirmReview();
    });
    expect(s.notice?.message).toContain("The hook changed");
    expect(api.updateWorkspaceHook).toHaveBeenCalledOnce();
    await act(async () => s.reload());
    await act(async () => s.reviewEdit());
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.updateWorkspaceHook).toHaveBeenLastCalledWith("one", "hook", {
      action: { type: "webhook", webhook: { url: "https://other.example.com/x" } },
    });
    expect(s.selectedHook?.priority).toBe(7);
  });
  it("asks before typed changes are dropped, and offers no edit of a plugin's hook", async () => {
    hooks = [hook, { ...hook, hookId: "added", fromPlugin: { pluginId: "meeting-tools", name: "Meeting tools" } }];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.openEdit());
    await act(async () => s.setEditForm({ ...s.editForm!, secret: "typed" }));
    await act(async () => s.selectHook("added"));
    expect(s.leave.dialogProps.open).toBe(true);
    expect(s.view).toBe("edit");
    await act(async () => s.leave.dialogProps.onDiscard!());
    expect(s.view).toBe("hook");
    expect(s.selectedHook?.hookId).toBe("added");
    expect(s.editForm).toBeNull();
    await act(async () => s.openEdit());
    expect(s.view).toBe("hook");
    expect(s.editForm).toBeNull();
  });
  it("withholds stale delete then verifies exact record absence without claiming secret destruction", async () => {
    hooks = [hook];
    await mount();
    await act(async () => s.selectHook("hook"));
    await act(async () => s.reviewHook("delete", hook));
    hooks = [{ ...hook, label: "Changed" }];
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.deleteWorkspaceHook).not.toHaveBeenCalled();
    expect(s.review).toBeNull();
    expect(s.notice?.message).toContain("The hook changed");
    hooks = [hook];
    await act(async () => s.reviewHook("delete", hook));
    await act(async () => {
      await s.confirmReview();
    });
    expect(api.deleteWorkspaceHook).toHaveBeenCalledExactlyOnceWith("one", "hook");
    expect(s.notice?.message).toContain("secret cleanup is unverified");
    expect(s.hooks).toEqual([]);
  });
});
