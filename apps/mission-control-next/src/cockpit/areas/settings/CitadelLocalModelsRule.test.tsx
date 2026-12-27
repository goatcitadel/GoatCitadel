// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CitadelAccessSnapshot, CitadelWardInput, CitadelWardRecord } from "@goatcitadel/contracts";
import { __resetCitadelAccessAttemptsForTests } from "../../../features/native-routes/library/citadel-access-state";
import { accessReviewSnapshot } from "../../../features/native-routes/library/citadel-overview.test-support";
import { CitadelLocalModelsRule } from "./CitadelLocalModelsRule";

const api = vi.hoisted(() => ({
  getCitadelAccessSnapshot: vi.fn(),
  addCitadelWard: vi.fn(),
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => api);
vi.mock("@goatcitadel/mission-control-shared/api/client-core", () => ({ getGatewayApiBaseUrl: () => "http://one" }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => ({ activeWorkspaceId: "workspace", activeCitadelId: "one" }),
}));

const ADD = "Keep chats on this computer";
const NO_RULE = "no rule enforces it";
const UNKNOWN = "The model policy says local models only. It isn't known whether a rule enforces it.";
const KEPT = "A rule keeps chats in this Citadel on models on this computer.";
const NOT_COVERED = "Making images and videos isn't covered, and neither is memory maintenance on a cloud model.";
let root: Root, container: HTMLDivElement, saved: CitadelAccessSnapshot;

function rule(input: Partial<CitadelWardRecord>): CitadelWardRecord {
  return {
    wardId: "ward-chat",
    citadelId: "one",
    name: "Chat rule",
    actionPattern: "model.chat.*",
    effect: "route_local",
    createdAt: "2026-09-30T00:00:00.000Z",
    ...input,
  };
}
function localOnly(wards: CitadelWardRecord[] = []): CitadelAccessSnapshot {
  const base = accessReviewSnapshot();
  return {
    ...base,
    wards,
    structure: { ...base.structure, charter: { ...base.structure.charter!, modelPolicyDefault: "local_only" } },
  };
}
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label);
const alert = () => container.querySelector('[role="alert"]')?.textContent;
/** The page body contains this line too, so its text alone wouldn't show where focus is. */
const focusedLine = () => (document.activeElement?.tagName === "P" ? document.activeElement.textContent : undefined);
async function render() {
  await act(async () => root.render(<CitadelLocalModelsRule citadelId="one" />));
}
async function press(label: string) {
  const target = button(label);
  if (!target) throw new Error(`Missing ${label} in: ${container.textContent}`);
  target.focus();
  await act(async () => target.click());
}

beforeEach(() => {
  vi.resetAllMocks();
  __resetCitadelAccessAttemptsForTests();
  saved = localOnly();
  api.getCitadelAccessSnapshot.mockImplementation(async () => structuredClone(saved));
  api.addCitadelWard.mockImplementation(async (_id: string, input: CitadelWardInput) => {
    const { name, actionPattern, effect } = input;
    saved = { ...saved, revision: "e".repeat(64), wards: [...saved.wards, rule({ name, actionPattern, effect })] };
    return structuredClone(saved);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the rule behind a local-only model policy", () => {
  it("says that the policy alone enforces nothing, and what a rule would do", async () => {
    await render();
    expect(container.textContent).toContain("The model policy says local models only, but no rule enforces it.");
    expect(container.textContent).toContain(
      `With a rule, every chat in this Citadel uses a model on this computer, or stops with a message. ${NOT_COVERED}`,
    );
    expect(button(ADD)?.disabled).toBe(false);
    expect(api.addCitadelWard).not.toHaveBeenCalled();
  });

  it("adds one rule for every chat model with one click, then says that it is there", async () => {
    await render();
    await press(ADD);
    expect(api.addCitadelWard).toHaveBeenCalledExactlyOnceWith("one", {
      name: ADD,
      actionPattern: "model.chat.*",
      effect: "route_local",
      expectedRevision: "d".repeat(64),
    });
    expect(container.textContent).toContain(`${KEPT} ${NOT_COVERED}`);
    expect(button(ADD)).toBeUndefined();
    expect(focusedLine()).toContain(KEPT);
    expect(container.querySelector("a")?.getAttribute("href")).toMatch(/^\/settings\/citadel\b.*#citadel-wards$/u);
  });

  it("shows nothing for another model policy, an archived Citadel, or chats that a rule already denies", async () => {
    saved = accessReviewSnapshot();
    await render();
    expect(container.textContent).toBe("");

    for (const next of [
      localOnly([rule({ effect: "deny" })]),
      { ...localOnly(), structure: { ...localOnly().structure, record: { lifecycleStatus: "archived" } } },
    ]) {
      await act(async () => root.unmount());
      saved = next as CitadelAccessSnapshot;
      root = createRoot(container);
      await render();
      expect(container.textContent).toBe("");
    }
  });

  it("still offers the rule when the saved one covers a single provider or asks for something else", async () => {
    saved = localOnly([
      rule({ actionPattern: "model.chat.openai" }),
      rule({ wardId: "ward-two", actionPattern: "model.*", effect: "redact" }),
    ]);
    await render();
    expect(button(ADD)?.disabled).toBe(false);
  });

  it("knows a wider rule already keeps chats local", async () => {
    saved = localOnly([rule({ actionPattern: "model.*" })]);
    await render();
    expect(container.textContent).toContain(KEPT);
    expect(button(ADD)).toBeUndefined();
    expect(document.activeElement).toBe(document.body);
  });

  it("saves nothing when the check before saving fails, and reads the rules again on request", async () => {
    await render();
    api.getCitadelAccessSnapshot.mockRejectedValueOnce(new Error("Connection lost"));
    await press(ADD);
    expect(alert()).toBe("Couldn't check this Citadel's rules, so nothing was saved. Connection lost");
    expect(container.textContent).toContain(UNKNOWN);
    expect(container.textContent).not.toContain(NO_RULE);
    await press("Check again");
    expect(alert()).toBeUndefined();
    expect(container.textContent).toContain(NO_RULE);
    await press(ADD);
    expect(api.addCitadelWard).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(KEPT);
  });

  it("keeps the reason on screen when the Gateway refuses the save because the Citadel changed", async () => {
    await render();
    api.addCitadelWard.mockRejectedValueOnce({
      status: 409,
      message: "The Citadel changed.",
      body: { code: "WRITE_CONFLICT", details: { reason: "CITADEL_ACCESS_REVISION_CONFLICT" } },
    });
    await press(ADD);
    expect(alert()).toContain("nothing was saved");
    expect(container.textContent).toContain(NO_RULE);
    await press("Check again");
    expect(alert()).toBeUndefined();
    await press(ADD);
    expect(container.textContent).toContain(KEPT);
  });

  it("moves focus to the rule when another window added it before the button was pressed", async () => {
    await render();
    saved = localOnly([rule({ actionPattern: "model.*" })]);
    saved.revision = "f".repeat(64);
    await press(ADD);
    expect(api.addCitadelWard).not.toHaveBeenCalled();
    expect(focusedLine()).toContain(KEPT);
  });

  it("saves nothing when the Citadel changed meanwhile, and offers the rule again after a check", async () => {
    await render();
    saved = { ...saved, revision: "f".repeat(64) };
    await press(ADD);
    expect(api.addCitadelWard).not.toHaveBeenCalled();
    expect(alert()).toContain("nothing was saved");
    await press("Check again");
    expect(alert()).toBeUndefined();
    await press(ADD);
    expect(api.addCitadelWard).toHaveBeenCalledExactlyOnceWith(
      "one",
      expect.objectContaining({ expectedRevision: "f".repeat(64) }),
    );
  });

  it("does not claim the rule or offer it again when the answer is lost", async () => {
    await render();
    api.addCitadelWard.mockRejectedValueOnce(new Error("Connection lost"));
    await press(ADD);
    expect(alert()).toContain("unconfirmed");
    expect(container.textContent).not.toContain(KEPT);
    expect(container.textContent).toContain(UNKNOWN);
    expect(container.textContent).not.toContain(NO_RULE);
    expect(button(ADD)).toBeUndefined();
    expect(container.querySelector("a")?.textContent).toContain("Rules · Wards");
    expect(focusedLine()).toContain("Rules · Wards");
  });

  it("says when the rules can't be read, and reads them again on request", async () => {
    api.getCitadelAccessSnapshot.mockRejectedValueOnce(new Error("Connection lost"));
    await render();
    expect(alert()).toBe("Couldn't check this Citadel's rules. Connection lost");
    expect(container.textContent).toContain(UNKNOWN);
    expect(container.textContent).not.toContain(NO_RULE);

    let answer!: (snapshot: CitadelAccessSnapshot) => void;
    api.getCitadelAccessSnapshot.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await press("Check again");
    expect(document.activeElement).toBe(button("Checking the rules…"));
    expect(container.textContent).toContain(UNKNOWN);
    await act(async () => answer(localOnly()));
    expect(document.activeElement).toBe(button(ADD));
    expect(container.textContent).toContain(NO_RULE);
  });

  it("moves focus to the rule when a repeated read finds it", async () => {
    api.getCitadelAccessSnapshot.mockRejectedValueOnce(new Error("Connection lost"));
    await render();
    saved = localOnly([rule({})]);
    await press("Check again");
    expect(focusedLine()).toContain(KEPT);
  });
});
