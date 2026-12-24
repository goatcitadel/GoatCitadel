// @vitest-environment happy-dom
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkAutomation } from "./WorkAutomation";
import { __resetSessionDraftsForTests, useSessionDraft } from "../../../features/native-routes/library/session-drafts";
import { __resetSessionViewStateForTests } from "../../../hooks/use-session-view-state";
import {
  draftAutomationRecipe,
  exportActivepiecesWorkflowTemplate,
  exportN8nWorkflowTemplate,
} from "@goatcitadel/mission-control-shared/api/client";
vi.mock("@goatcitadel/mission-control-shared/api/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  draftAutomationRecipe: vi.fn(),
  exportActivepiecesWorkflowTemplate: vi.fn(),
  exportN8nWorkflowTemplate: vi.fn(),
}));
vi.mock("./WorkTriggers", () => ({ WorkTriggers: () => null }));
const preferences = vi.hoisted(() => ({ activeWorkspaceId: "default", showTechnicalDetails: false }));
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({
  useUiPreferences: () => preferences,
}));
const preview = {
  recipe: { name: "Recipe", goal: "Summarize", scheduleIntent: "annual" },
  plan: { planId: "advisory" },
  estimatedLimits: { maxRuntimeMinutes: 10, maxIterations: 3 },
  proofChecklist: ["Review capabilities"],
  missingCapabilities: ["tool:unavailable"],
};
const template = (status = "ready_for_operator_import_review") => ({
  filename: "template.json",
  content: "export content",
  contentType: "application/json",
  contentSha256: "hash",
  evidence: { planId: "advisory", status: "advisory", actionNeeded: "Operator import" },
  posture: { execution: "Operator only" },
  validation: { status, nativeImportCompatibility: "not_verified", checks: [] },
});
let renderer: ReactTestRenderer;
const copy = vi.fn();
beforeEach(async () => {
  window.history.replaceState(
    { evidence: "automation-schedule-context" },
    "",
    "/work/automation?workspaceId=old-workspace&citadelId=current-citadel&runId=run-context&sessionId=session-context&filter=retained&shell=cockpit&shellScope=visit#schedule-evidence",
  );
  vi.resetAllMocks();
  __resetSessionDraftsForTests();
  __resetSessionViewStateForTests();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  vi.mocked(draftAutomationRecipe).mockResolvedValue(preview as never);
  vi.mocked(exportActivepiecesWorkflowTemplate).mockResolvedValue(template() as never);
  vi.mocked(exportN8nWorkflowTemplate).mockResolvedValue(template() as never);
  await act(async () => {
    renderer = create(<WorkAutomation />);
  });
});
afterEach(() => {
  preferences.showTechnicalDetails = false;
  return act(() => renderer.unmount());
});
async function click(label: string) {
  const button = renderer.root.findAllByType("button").find((node) => node.children.join("") === label);
  expect(button).toBeDefined();
  await act(async () => button!.props.onClick());
}
const choice = (title: string) =>
  renderer.root
    .findAll((node) => node.type === "button" && node.props["aria-pressed"] !== undefined)
    .find((node) => node.findAllByType("span").some((span) => span.children.join("") === title))!;
const choose = (title: string) => act(async () => choice(title).props.onClick());
const values = () => renderer.root.findAllByType("textarea").map((node) => node.props.value as string);
async function draft() {
  if (!renderer.root.findAllByType("textarea").length) await choose("Start blank");
  await act(async () =>
    renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: "Summarize evidence" } }),
  );
  await click("Preview recipe");
}
it("says features are missing in words and keeps the capability ids in technical details (U-WK-017)", async () => {
  await draft();
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain("Some features this automation needs are not set up here.");
  expect(text).not.toContain("tool:unavailable");
  expect(text).not.toContain("Missing capabilities");
  preferences.showTechnicalDetails = true;
  await act(async () => renderer.update(<WorkAutomation />));
  expect(JSON.stringify(renderer.toJSON())).toContain("Missing: ");
  expect(JSON.stringify(renderer.toJSON())).toContain("tool:unavailable");
});

it("says nothing is missing when the preview reports no missing capabilities", async () => {
  vi.mocked(draftAutomationRecipe).mockResolvedValue({ ...preview, missingCapabilities: [] } as never);
  await draft();
  expect(JSON.stringify(renderer.toJSON())).toContain("Nothing missing.");
});

it("drafts through the Gateway and exercises both template export callbacks without scheduling", async () => {
  preferences.showTechnicalDetails = true;
  await draft();
  expect(draftAutomationRecipe).toHaveBeenCalledWith(
    expect.objectContaining({ taskDescription: "Summarize evidence", workspaceId: "default" }),
  );
  expect(JSON.stringify(renderer.toJSON())).toContain("tool:unavailable");
  await click("Copy Activepieces template");
  await click("Copy n8n template");
  expect(exportActivepiecesWorkflowTemplate).toHaveBeenCalledWith({ recipe: preview.recipe });
  expect(exportN8nWorkflowTemplate).toHaveBeenCalledWith({ recipe: preview.recipe });
  expect(copy).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(renderer.toJSON())).toContain("Operator import is required");
  for (const link of renderer.root.findAllByType("a")) {
    const destination = new URL(link.props.href, "http://cockpit.invalid");
    expect(destination.pathname).toBe("/work/schedules");
    expect(destination.searchParams.get("workspaceId")).toBe("default");
    expect(destination.searchParams.get("citadelId")).toBe("current-citadel");
    expect(destination.searchParams.get("runId")).toBe("run-context");
    expect(destination.searchParams.get("sessionId")).toBe("session-context");
    expect(destination.searchParams.get("filter")).toBe("retained");
    expect(destination.searchParams.get("shell")).toBe("cockpit");
    expect(destination.searchParams.has("shellScope")).toBe(false);
    expect(destination.hash).toBe("#schedule-evidence");
  }
  expect(renderer.root.findAllByType("a")).toHaveLength(2);
  expect(window.history.state).toMatchObject({ evidence: "automation-schedule-context" });
});
it("shows blocked validation and failed exports without copying success", async () => {
  await draft();
  vi.mocked(exportActivepiecesWorkflowTemplate).mockResolvedValue(template("blocked") as never);
  await click("Copy Activepieces template");
  expect(copy).not.toHaveBeenCalled();
  expect(JSON.stringify(renderer.toJSON())).toContain("export is blocked");
  vi.mocked(exportN8nWorkflowTemplate).mockRejectedValue(new Error("Export owner unavailable"));
  await click("Copy n8n template");
  expect(copy).not.toHaveBeenCalled();
  expect(JSON.stringify(renderer.toJSON())).toContain("Export owner unavailable");
});
it("withholds a late advisory preview after editing the draft", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(draftAutomationRecipe).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
  );
  await choose("Start blank");
  await act(async () => renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: "First" } }));
  const button = renderer.root.findAllByType("button").find((node) => node.children.join("") === "Preview recipe")!;
  let pending!: Promise<void>;
  await act(async () => {
    pending = button.props.onClick();
  });
  await act(async () => renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: "Second" } }));
  await act(async () => {
    finish(preview);
    await pending;
  });
  expect(renderer.root.findAllByType("button").some((node) => node.children.join("") === "Copy n8n template")).toBe(
    false,
  );
});

// react-test-renderer keeps interpolated text as separate children; headings are read joined.
const headings = () => renderer.root.findAllByType("h2").map((node) => node.children.join(""));

it("keeps the previewed recipe and both export results across navigation, without asking the Gateway again", async () => {
  await draft();
  await click("Copy Activepieces template");
  await click("Copy n8n template");
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(<WorkAutomation />);
  });
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain("Recipe");
  expect(headings()).toEqual(
    expect.arrayContaining([
      "Activepieces export validation: Ready for your import review",
      "n8n export validation: Ready for your import review",
    ]),
  );
  expect(draftAutomationRecipe).toHaveBeenCalledOnce();
});

it("shows both platforms' export results side by side", async () => {
  await draft();
  await click("Copy Activepieces template");
  await click("Copy n8n template");
  expect(headings()).toEqual(
    expect.arrayContaining([
      "Activepieces export validation: Ready for your import review",
      "n8n export validation: Ready for your import review",
    ]),
  );
});

it("hides a kept preview once the draft changes", async () => {
  preferences.showTechnicalDetails = true;
  await draft();
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(<WorkAutomation />);
  });
  expect(JSON.stringify(renderer.toJSON())).toContain("tool:unavailable");
  await act(async () =>
    renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: "Something else" } }),
  );
  expect(JSON.stringify(renderer.toJSON())).not.toContain("tool:unavailable");
});

it("offers examples first and shows the form only once one is chosen", async () => {
  expect(values()).toEqual([]);
  expect(renderer.root.findAllByType("button").map((node) => node.children.join(""))).not.toContain("Preview recipe");
  await choose("Morning summary");
  expect(choice("Morning summary").props["aria-pressed"]).toBe(true);
  expect(values()).toHaveLength(5);
  expect(values().every((value) => value.trim())).toBe(true);
  expect(draftAutomationRecipe).not.toHaveBeenCalled();
});

it("swaps untouched examples freely and shows empty fields for Start blank", async () => {
  await choose("Morning summary");
  const morning = values();
  await choose("Weekly review");
  expect(values()).not.toEqual(morning);
  await choose("Start blank");
  expect(values()).toEqual(["", "", "", "", ""]);
});

it("asks before replacing edited text, and keeps or replaces it as told", async () => {
  await choose("Morning summary");
  await act(async () =>
    renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: "My own words" } }),
  );
  await choose("Weekly review");
  expect(values()[0]).toBe("My own words");
  expect(JSON.stringify(renderer.toJSON())).toContain("Replace your text with the example?");
  await click("Keep my text");
  expect(values()[0]).toBe("My own words");
  expect(choice("Morning summary").props["aria-pressed"]).toBe(true);
  await choose("Start blank");
  expect(JSON.stringify(renderer.toJSON())).toContain("Clear your text and start blank?");
  await click("Keep my text");
  await choose("Weekly review");
  await click("Replace my text");
  expect(values()[0]).toContain("Review this week");
  expect(choice("Weekly review").props["aria-pressed"]).toBe(true);
});

it("says the folder example is a regular check, not an instant reaction", async () => {
  await choose("Watch a folder");
  expect(values().join(" ")).toContain("It does not react the moment a file changes.");
});

it("sends an example's text only when a preview is asked for", async () => {
  await choose("Weekly review");
  await click("Preview recipe");
  expect(draftAutomationRecipe).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      frequency: "Fridays at 16:00, my time zone",
      constraints: ["Read only", "Do not change any task"],
    }),
  );
});

it("points at the empty task instead of asking the Gateway", async () => {
  await choose("Start blank");
  await click("Preview recipe");
  expect(draftAutomationRecipe).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType("textarea")[0]!.props["aria-invalid"]).toBe(true);
  expect(JSON.stringify(renderer.toJSON())).toContain("Say what it should do first.");
});

it("reopens an unfinished recipe with its example still chosen", async () => {
  await choose("Watch a folder");
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(<WorkAutomation />);
  });
  expect(choice("Watch a folder").props["aria-pressed"]).toBe(true);
  expect(values()[0]).toContain("Invoices folder");
});

it("says once that a recipe creates no schedule, beside the button", async () => {
  await choose("Start blank");
  const text = JSON.stringify(renderer.toJSON());
  expect(text.split("It creates no schedule and runs nothing.")).toHaveLength(2);
});

it("opens a draft kept from Classic, which names no starting point, with its text", async () => {
  await act(async () => renderer.unmount());
  let keep!: (value: Record<string, string>) => void;
  const kept = { trigger: "", frequency: "", successCriteria: "", constraints: "" };
  function Classic() {
    keep = useSessionDraft("ops:default:automation:designer", { taskDescription: "", ...kept }, undefined, {
      label: "Automation Designer",
    }).setValue as never;
    return null;
  }
  await act(async () => {
    renderer = create(<Classic />);
  });
  await act(async () => keep({ taskDescription: "Written in Classic", ...kept }));
  await act(async () => renderer.unmount());
  await act(async () => {
    renderer = create(<WorkAutomation />);
  });
  expect(values()[0]).toBe("Written in Classic");
  expect(choice("Start blank").props["aria-pressed"]).toBe(true);
  // Emptying the text must not take the form away while the operator is still in it.
  await act(async () => renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: "" } }));
  expect(values()).toHaveLength(5);
});

it("drops an unanswered question once another starting point is taken", async () => {
  await choose("Morning summary");
  const original = values()[0]!;
  const type = (value: string) =>
    act(async () => renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value } }));
  await type("My own words");
  await choose("Weekly review");
  await type(original);
  await choose("Watch a folder");
  expect(values()[0]).toContain("Invoices folder");
  expect(JSON.stringify(renderer.toJSON())).not.toContain("Replace your text with the example?");
});
