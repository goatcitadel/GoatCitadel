// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutonomyRevertPreview, AutonomyRevertSummary } from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../../data/query-keys";
import { AutomaticWorkControl } from "./AutomaticWorkControl";
import { useGovernedSettingsQuery } from "./governed-settings-query";

const api = vi.hoisted(() => ({
  fetchSettings: vi.fn(),
  setAutomaticWorkPaused: vi.fn(),
  previewAutomaticChanges: vi.fn(),
  undoAutomaticChanges: vi.fn(),
}));
const reloadSkills = vi.hoisted(() => vi.fn());
vi.mock("@goatcitadel/mission-control-shared/api/skills-operations", () => ({ reloadSkills }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ fetchSettings: api.fetchSettings }));
vi.mock("@goatcitadel/mission-control-shared/api/automatic-work", () => api);

const refused = (status: number, error = "") =>
  new ApiRequestError(error, { kind: "http", method: "POST", path: "/", status, body: { error }, bodyText: error });
/** What the Gateway has saved. */
let paused: boolean | undefined;
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

beforeEach(() => {
  paused = false;
  api.fetchSettings.mockReset().mockImplementation(async () => ({
    revision: 4,
    features: paused === undefined ? {} : { autonomyV1Disabled: paused },
  }));
  api.setAutomaticWorkPaused.mockReset().mockImplementation(async (next: boolean) => {
    paused = next;
    return { revision: 5, killSwitchEngaged: next, autonomyEnabled: !next };
  });
  api.previewAutomaticChanges.mockReset();
  api.undoAutomaticChanges.mockReset();
  reloadSkills.mockReset().mockResolvedValue({ items: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  client.clear();
});

const settle = async () => {
  for (let tick = 0; tick < 5; tick += 1)
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
};
function Harness() {
  return <AutomaticWorkControl settings={useGovernedSettingsQuery()} />;
}
async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const text = () => container.textContent ?? "";
const control = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
async function press(target: HTMLElement | undefined) {
  target!.focus();
  await act(async () => target!.click());
  await settle();
}

describe("automatic work switch", () => {
  it("says what pausing stops and what keeps running", async () => {
    await render();
    expect(container.querySelector("section")!.id).toBe("automatic-work");
    expect(control().getAttribute("aria-label")).toBe("Automatic work");
    expect(control().getAttribute("aria-checked")).toBe("true");
    const sentence = document.getElementById(control().getAttribute("aria-describedby")!)!.textContent;
    expect(sentence).toBe(
      "Pausing stops scheduled chats, goals, background checks, follow-ups, triggers, learning from chats and switching off unused skills, while chats you send, timers, replies in channels, backups and other housekeeping keep running.",
    );
    expect(text()).not.toContain("becomes a task");
  });

  it("pauses with one click and resumes with one more", async () => {
    await render();
    client.setQueryData(["work", "schedules-settings"], {});
    await press(control());
    expect(api.setAutomaticWorkPaused).toHaveBeenLastCalledWith(true);
    expect(control().getAttribute("aria-checked")).toBe("false");
    expect(text()).toContain("Paused");
    expect(text()).toContain("A goal under way waits until you turn this on again.");
    expect(text()).toContain("A scheduled chat that comes due meanwhile becomes a task in Work instead of running.");
    // Every screen that shows a setting reads it again.
    expect(client.getQueryState(["work", "schedules-settings"])?.isInvalidated).toBe(true);
    expect(document.activeElement).toBe(control());

    await press(control());
    expect(api.setAutomaticWorkPaused).toHaveBeenLastCalledWith(false);
    expect(control().getAttribute("aria-checked")).toBe("true");
    expect(text()).not.toContain("becomes a task");
  });

  it("shows the position that was asked for while it is being saved", async () => {
    let finish!: (status: object) => void;
    api.setAutomaticWorkPaused.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await render();
    await press(control());
    expect(control().getAttribute("aria-checked")).toBe("false");
    expect(control().getAttribute("aria-busy")).toBe("true");
    paused = true;
    await act(async () => finish({ revision: 5, killSwitchEngaged: true, autonomyEnabled: false }));
    await settle();
    expect(control().getAttribute("aria-busy")).toBeNull();
    expect(control().getAttribute("aria-checked")).toBe("false");
  });

  it("goes back and says so when pausing failed", async () => {
    api.setAutomaticWorkPaused.mockRejectedValue(refused(500));
    await render();
    await press(control());
    expect(control().getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      "Automatic work isn't paused. The gateway hit an error. Try again, or check System health.",
    );
  });

  it("trusts what is saved over an answer that got lost", async () => {
    api.setAutomaticWorkPaused.mockImplementation(async (next: boolean) => {
      paused = next;
      throw refused(504);
    });
    await render();
    await press(control());
    expect(control().getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("doesn't say what is saved when neither the answer nor the setting could be read", async () => {
    await render();
    api.setAutomaticWorkPaused.mockRejectedValue(refused(504));
    api.fetchSettings.mockRejectedValue(refused(500));
    await press(control());
    const reason = "The gateway hit an error. Try again, or check System health.";
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      `GoatCitadel couldn't confirm whether automatic work is paused. ${reason}`,
    );
    expect(text()).not.toContain("isn't paused");

    paused = true;
    api.fetchSettings.mockImplementation(async () => ({ revision: 5, features: { autonomyV1Disabled: paused } }));
    await press(button("Check again"));
    expect(control().getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(button("Check again")).toBeUndefined();
    expect(document.activeElement?.id).toBe("automatic-work");
  });

  it("shows no switch while the setting can't be read, and a way to read it again", async () => {
    api.fetchSettings.mockRejectedValue(refused(500));
    await render();
    expect(control()).toBeNull();
    expect(text()).toContain("GoatCitadel couldn't read whether automatic work is on.");
    paused = true;
    api.fetchSettings.mockImplementation(async () => ({ revision: 4, features: { autonomyV1Disabled: paused } }));
    await press(button("Try again"));
    expect(control().getAttribute("aria-checked")).toBe("false");
  });
});

describe("undoing automatic changes", () => {
  const at = "2026-12-24T03:00:00.000Z";
  const rewritten = {
    auditId: "aa_3",
    kind: "skill_revision",
    targetKey: "self:weekly-report",
    occurredAt: at,
  } as const;
  const written = {
    auditId: "aa_2",
    kind: "skill_revision",
    targetKey: "meeting-notes",
    occurredAt: at,
    removesTarget: true,
  } as const;
  const idle = { auditId: "aa_1", kind: "curator_archive", targetKey: "self:csv-cleaner", occurredAt: at } as const;
  const preview = (...changes: AutonomyRevertPreview["changes"]) =>
    api.previewAutomaticChanges.mockImplementation(async (since: string) => ({ since, changes }));
  const summary = (results: AutonomyRevertSummary["results"]) =>
    api.undoAutomaticChanges.mockResolvedValue({ results } as AutonomyRevertSummary);
  const rows = () => [...container.querySelectorAll("li")].map((row) => row.textContent);

  it("names the two kinds it can undo, and what it can't", async () => {
    await render();
    expect(text()).toContain("a skill file it wrote or rewrote from a suggestion you approved");
    expect(text()).toContain("a skill it switched off as unused or a duplicate");
    expect(text()).toContain("saved facts, chats, sent messages or files");
  });

  it("shows what would be undone before anything happens", async () => {
    preview(rewritten, idle);
    await render();
    const field = container.querySelector("select")!;
    expect([...field.options].map((option) => option.text)).toEqual(["Last hour", "Last 24 hours", "Last 7 days"]);
    await act(async () => {
      field.value = "week";
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await press(button("Show changes"));
    const since = Date.parse(api.previewAutomaticChanges.mock.lastCall![0] as string);
    expect(Math.abs(Date.now() - 7 * 86_400_000 - since)).toBeLessThan(60_000);

    expect(document.activeElement?.textContent).toBe("2 changes in the last 7 days");
    expect(rows()[0]).toContain("weekly-report");
    expect(rows()[0]).toContain("GoatCitadel rewrote this skill's file. Undoing brings the earlier version back.");
    expect(rows()[1]).toContain("csv-cleaner");
    expect(rows()[1]).toContain(
      "GoatCitadel switched this skill off as unused or a duplicate. Undoing brings its earlier setting back. If it stays unused, it can be switched off again.",
    );
    expect(text()).toContain(
      "This covers every workspace. If you changed one of these skills since, that change is replaced too, and it can't be brought back here.",
    );
    expect(api.undoAutomaticChanges).not.toHaveBeenCalled();

    // Another span is another list, and Cancel leaves everything as it is.
    await press(button("Cancel"));
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(button("Show changes"));
    expect(api.undoAutomaticChanges).not.toHaveBeenCalled();
  });

  it("drops the list when another span is chosen", async () => {
    preview(rewritten);
    await render();
    await press(button("Show changes"));
    expect(rows()).toHaveLength(1);
    const field = container.querySelector("select")!;
    await act(async () => {
      field.value = "hour";
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(rows()).toEqual([]);
    expect(button("Undo 1 change")).toBeUndefined();
  });

  it("says so when there is nothing to undo", async () => {
    preview();
    await render();
    await press(button("Show changes"));
    expect(document.activeElement?.textContent).toBe("Nothing to undo in the last 24 hours.");
    expect(button("Cancel")).toBeUndefined();
  });

  it("undoes what was shown and says what became of each change", async () => {
    preview(rewritten, idle);
    summary([
      { auditId: "aa_3", kind: "skill_revision", targetKey: "self:weekly-report", status: "reverted" },
      { auditId: "aa_1", kind: "curator_archive", targetKey: "self:csv-cleaner", status: "failed", error: "EBUSY" },
    ]);
    await render();
    client.setQueryData(["skills", "capability-skills"], {});
    client.setQueryData(queryKeys.capabilities(), {});
    await press(button("Show changes"));
    const shown = await api.previewAutomaticChanges.mock.results.at(-1)!.value;
    await press(button("Undo 2 changes"));
    expect(api.undoAutomaticChanges).toHaveBeenCalledExactlyOnceWith(shown);
    expect(document.activeElement?.textContent).toBe("1 of 2 changes undone");
    // What needs attention comes first.
    expect(rows()[0]).toContain("csv-cleaner");
    expect(rows()[0]).toContain("Not undone: its earlier state couldn't be put back. You can try again.");
    expect(rows()[1]).toContain("weekly-report");
    expect(rows()[1]).toContain("Undone. The earlier version is back.");
    expect(button("Undo 2 changes")).toBeUndefined();
    for (const queryKey of [["skills", "capability-skills"], queryKeys.capabilities()])
      expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it("says that undoing a skill GoatCitadel wrote deletes it", async () => {
    preview(written, rewritten);
    summary([
      { auditId: "aa_2", kind: "skill_revision", targetKey: "meeting-notes", status: "reverted" },
      { auditId: "aa_3", kind: "skill_revision", targetKey: "self:weekly-report", status: "skipped" },
    ]);
    await render();
    await press(button("Show changes"));
    expect(rows()[0]).toContain("GoatCitadel wrote this skill. Undoing deletes it.");
    expect(text()).toContain(
      "that change is replaced too. Neither that change nor a deleted skill can be brought back here.",
    );
    await press(button("Undo 2 changes and delete 1 skill"));
    expect(rows().some((row) => row!.includes("meeting-notes") && row!.includes("Undone. The skill is deleted."))).toBe(
      true,
    );
    expect(rows()[0]).toContain("Nothing to undo: it was already undone, or no earlier state was saved.");
  });

  it("says that chats still use the old skills when loading them again failed, and loads them on request", async () => {
    preview(rewritten);
    api.undoAutomaticChanges.mockResolvedValue({
      results: [{ auditId: "aa_3", kind: "skill_revision", targetKey: "self:weekly-report", status: "reverted" }],
      skillsNotReloaded: true,
    });
    await render();
    await press(button("Show changes"));
    await press(button("Undo 1 change"));
    expect(document.activeElement?.textContent).toBe("1 of 1 change undone");
    expect(rows()[0]).toContain("Undone. The earlier version is back.");
    expect(text()).toContain("chats still use the skills from before the undo");

    reloadSkills.mockRejectedValueOnce(refused(500));
    await press(button("Load skills again"));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(
      "The gateway hit an error. Try again, or check System health.",
    );
    await press(button("Load skills again"));
    expect(button("Load skills again")).toBeUndefined();
    expect(document.activeElement?.textContent).toBe("Chats now use the skills as they are after the undo.");
  });

  it("never says that a version is back for a skill that is deleted with it", async () => {
    const own = { ...rewritten, targetKey: "meeting-notes" };
    const off = { ...idle, targetKey: "self:meeting-notes" };
    preview(off, own, written);
    summary(
      [off, own, written].map(({ auditId, kind, targetKey }) => ({ auditId, kind, targetKey, status: "reverted" })),
    );
    await render();
    await press(button("Show changes"));
    expect(rows().map((row) => row!.includes("Undoing"))).toEqual([false, false, true]);
    await press(button("Undo 3 changes and delete 1 skill"));
    expect(rows().every((row) => row!.endsWith("Undone. The skill is deleted."))).toBe(true);
  });

  it("shows the new list instead when the changes moved on", async () => {
    preview(rewritten);
    await render();
    await press(button("Show changes"));
    const { since } = await api.previewAutomaticChanges.mock.results.at(-1)!.value;
    api.undoAutomaticChanges.mockRejectedValue(refused(409));
    preview(idle, rewritten);
    await press(button("Undo 1 change"));
    expect(api.previewAutomaticChanges).toHaveBeenLastCalledWith(since);
    expect(document.activeElement?.textContent).toBe(
      "The list has changed, so nothing was undone. 2 changes in the last 24 hours",
    );
    expect(button("Undo 2 changes")).toBeDefined();
  });

  it("keeps the list and says why when the undo or the lookup fails", async () => {
    api.previewAutomaticChanges.mockRejectedValue(refused(500));
    await render();
    await press(button("Show changes"));
    expect(document.activeElement?.textContent).toBe(
      "GoatCitadel couldn't look up the changes. The gateway hit an error. Try again, or check System health.",
    );
    preview(rewritten);
    await press(button("Show changes"));
    api.undoAutomaticChanges.mockRejectedValue(refused(500));
    await press(button("Undo 1 change"));
    expect(document.activeElement?.textContent).toBe(
      "GoatCitadel couldn't confirm the undo. Show the changes again to see what is left. The gateway hit an error. Try again, or check System health.",
    );
    expect(rows()).toHaveLength(1);
  });
});
