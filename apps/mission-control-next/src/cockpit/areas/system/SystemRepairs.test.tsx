// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RUNTIME_REPAIR_DETECTOR_IDS, type RuntimeRepairSweepSnapshot } from "@goatcitadel/contracts";
import { fetchRuntimeRepairs } from "@goatcitadel/mission-control-shared/api/runtime-repairs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  publishEventStreamStatus,
  resetEventStreamStatus,
} from "@goatcitadel/mission-control-shared/state/event-stream-status-store";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { SystemRepairs } from "./SystemRepairs";

vi.mock("@goatcitadel/mission-control-shared/api/runtime-repairs", () => ({ fetchRuntimeRepairs: vi.fn() }));
const settingsApi = vi.hoisted(() => ({ fetchSettings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({
  fetchSettings: settingsApi.fetchSettings,
  patchSettings: vi.fn(),
  fetchChangePlan: vi.fn(),
  isApiRequestError: () => false,
}));
const preferences = { activeWorkspaceId: "one", activeCitadelId: "personal", showTechnicalDetails: false };
vi.mock("@goatcitadel/mission-control-shared/state/ui-preferences", () => ({ useUiPreferences: () => preferences }));

const checked = "2026-11-27T12:00:00.000Z";
const detectors = RUNTIME_REPAIR_DETECTOR_IDS.map((detectorId) => ({
  detectorId,
  lastRunAt: checked,
  truncated: false,
}));
const withFindings: RuntimeRepairSweepSnapshot = {
  mode: "automatic",
  ready: true,
  lastTickAt: checked,
  automatic: {
    enabled: true,
    attemptsLastHour: 1,
    maxPerHour: 5,
    maxPerRun: 1,
    maxAgeHours: 24,
    workflows: ["chat.turn.execute", "memory.maintenance", "curator.tick"],
  },
  settingsProblems: [],
  detectors: detectors.map((status) => ({ ...status, truncated: status.detectorId === "durable.dead-letter" })),
  open: [
    {
      findingId: "f-1",
      detectorId: "approval.resolved-wait-not-woken",
      detectorVersion: 1,
      fingerprint: "fp-1",
      subject: { runId: "run-1", approvalId: "approval-1" },
      summary: "An approval was answered, but the run waiting on it never continued.",
      proposedTier: "report",
      facts: { minutesSinceResolved: 12 },
      state: "observed",
      firstSeenAt: "2026-11-27T11:50:00.000Z",
      lastSeenAt: checked,
      seenCount: 3,
    },
    {
      findingId: "f-2",
      detectorId: "approval.no-inbox",
      detectorVersion: 1,
      fingerprint: "fp-2",
      subject: { approvalId: "approval-2" },
      summary: "An approval is waiting for you, but it belongs to no workspace or chat, so no Inbox shows it.",
      proposedTier: "report",
      facts: { approvalKind: "tool.invoke", minutesPending: 40 },
      state: "observed",
      firstSeenAt: "2026-11-27T11:20:00.000Z",
      lastSeenAt: checked,
      seenCount: 1,
    },
    {
      findingId: "f-3",
      detectorId: "durable.dead-letter",
      detectorVersion: 2,
      fingerprint: "fp-3",
      subject: { runId: "run-3", deadLetterId: "dead-3" },
      summary: "A run stopped for good after a temporary failure. Retrying it once would likely work.",
      proposedTier: "automatic",
      facts: { transient: true, reason: "HTTP 429" },
      state: "repaired",
      firstSeenAt: "2026-11-27T11:10:00.000Z",
      lastSeenAt: checked,
      seenCount: 1,
      repair: {
        recipeId: "durable.dead-letter.recover-once",
        outcome: "succeeded",
        at: checked,
        detail: "Retried once automatically. The run is queued to run again.",
      },
    },
  ],
  recentlyCleared: [],
};

let root: Root, container: HTMLDivElement, client: QueryClient;

beforeEach(() => {
  // Live updates are lost, so the page offers its Refresh.
  publishEventStreamStatus({ state: "error", reconnectAttempts: 1 });
  vi.resetAllMocks();
  settingsApi.fetchSettings.mockResolvedValue({ revision: 2, features: { runtimeRepairSweepV1Enabled: true } });
  preferences.showTechnicalDetails = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  resetEventStreamStatus();
  act(() => root.unmount());
  client.clear();
  container.remove();
});

async function open() {
  await act(async () => {
    window.history.replaceState(null, "", "/system/repairs");
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <SystemRepairs />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    );
  });
}
const links = () =>
  [...container.querySelectorAll<HTMLAnchorElement>("a")].map((a) => [a.textContent?.trim(), a.getAttribute("href")]);
const buttons = () =>
  [...container.querySelectorAll("button:not([role=switch])")].map((button) => button.textContent?.trim());

it("lists open findings in plain words, links each to the thing it names, and offers only the governed switch", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue(withFindings);
  await open();
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "2 things look stuck as of the last check. 1 thing was fixed automatically. GoatCitadel clears each repair once a check confirms the problem is gone. Some checks are incomplete.",
    ),
  );
  expect(container.querySelector("h1")?.textContent).toBe("Repairs");
  expect(container.textContent).toContain(
    "Experimental. Review stuck work and any retries. Automatic repairs are off by default.",
  );
  expect(container.textContent).toContain(
    "Now: On. A run that stopped after a temporary failure is retried once, at most 5 repairs an hour.",
  );
  await vi.waitFor(() =>
    expect(container.querySelector("#automatic-repairs [role=switch]")?.getAttribute("aria-checked")).toBe("true"),
  );
  const openFindings = container.querySelector('[aria-label="Open problems"]')!;
  const automatic = container.querySelector("#automatic-repairs")!;
  expect(openFindings.compareDocumentPosition(automatic) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(container.textContent).toContain("Needs you");
  expect(container.textContent).toContain("Fixed automatically");
  expect(container.textContent).toContain("Retried once automatically. The run is queued to run again.");
  expect(container.textContent).toContain("Answered 12 min ago · seen 3 times");
  expect(links()).toEqual(
    expect.arrayContaining([
      ["Open run", "/work/runs/run-1?shell=cockpit"],
      ["Review approval", "/inbox?approvalId=approval-2&shell=cockpit"],
    ]),
  );
  // Nothing here changes a run or approval: only the refresh and the switch's governed save.
  expect(buttons()).toEqual(["Refresh", "Save setting"]);
  expect(container.textContent).not.toContain("approval.no-inbox");
  expect(container.textContent).toContain("Only the newest ones were checked");
});

it("links a stopped run that needs you to its Inbox recover item", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    open: [
      {
        findingId: "f-4",
        detectorId: "durable.dead-letter",
        detectorVersion: 2,
        fingerprint: "fp-4",
        subject: { runId: "run-4", deadLetterId: "dead-4" },
        summary: "A run stopped for good and needs a decision before it is retried.",
        proposedTier: "proposed",
        facts: { transient: false, reason: "payload rejected", inboxWorkspaceId: "one" },
        state: "observed",
        firstSeenAt: "2026-11-27T11:40:00.000Z",
        lastSeenAt: checked,
        seenCount: 1,
      },
    ],
  });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Needs your decision"));
  expect(links()).toContainEqual([
    "Recover in Inbox",
    "/inbox?item=dead_letter%3Adead-4&workspaceId=one&shell=cockpit",
  ]);
});

it("shows raw ids only in technical details when the operator turned them on", async () => {
  preferences.showTechnicalDetails = true;
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue(withFindings);
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Technical details"));
  expect(container.querySelector('ul[aria-label="Open problems"] details')?.textContent).toContain(
    "approval.resolved-wait-not-woken",
  );
});

it("says the first check hasn't run, rather than that nothing is stuck", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({ ...withFindings, ready: false, lastTickAt: undefined, open: [] });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("The first check hasn't run yet"));
  expect(container.textContent).not.toContain("Nothing looks stuck");
});

it("says nothing looks stuck once every check ran, and still lists the checks", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({ ...withFindings, detectors, open: [] });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Nothing looks stuck"));
  const status = [...container.querySelectorAll("h2")].find(
    (heading) => heading.textContent === "Nothing looks stuck",
  )!;
  const automatic = container.querySelector("#automatic-repairs")!;
  expect(status.compareDocumentPosition(automatic) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(container.textContent).toContain("Answered approvals whose run didn't continue");
  expect(container.textContent).not.toContain("Open run");
});

it("keeps an automatic repair listed after its finding clears and nothing else is open", async () => {
  const repaired = withFindings.open.find((item) => item.findingId === "f-3")!;
  const reported = withFindings.open.find((item) => item.findingId === "f-2")!;
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    detectors,
    open: [],
    recentlyCleared: [
      { ...repaired, state: "cleared", clearedAt: checked },
      { ...reported, state: "cleared", clearedAt: checked },
    ],
  });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Nothing looks stuck"));
  expect(container.querySelector('ul[aria-label="Cleared problems"]')?.textContent).toContain(
    "Retried once automatically. The run is queued to run again.",
  );
  expect(container.textContent).toContain("Fixed automatically");
  expect(container.textContent).toContain(reported.summary);
  expect(container.textContent).not.toContain("Needs you");
  const metrics = Object.fromEntries(
    [...container.querySelectorAll('dl[aria-label="Repairs"] dt')].map((term) => [
      term.textContent,
      term.nextElementSibling?.textContent,
    ]),
  );
  expect(metrics).toMatchObject({ Open: "0", "Cleared recently": "2", "Fixed automatically (shown here)": "1" });
});

it("shows no repair counts when nothing is open and nothing cleared", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({ ...withFindings, detectors, open: [], recentlyCleared: [] });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Nothing looks stuck"));
  expect(container.querySelector('dl[aria-label="Repairs"]')).toBeNull();
});

it("names a check that couldn't run instead of calling the page clear", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    open: [],
    detectors: [{ detectorId: "approval.expiry-lagging", lastRunAt: checked, truncated: false, lastError: "boom" }],
  });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Some checks are incomplete."));
  expect(container.textContent).toContain("Couldn't check this time");
  expect(container.textContent).not.toContain("Nothing looks stuck");
  expect(container.textContent).not.toContain("boom");
});

it("says when automatic repairs are off, and flags invalid repair settings without showing them by default", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    mode: "detect_only",
    automatic: { ...withFindings.automatic, enabled: false, blockedBy: "flag_off" },
    settingsProblems: ["automaticRecovery.maxPerHour must be a whole number from 1 to 20; using 5."],
    open: [],
  });
  await open();
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Now: Off. GoatCitadel only watches and lists what looks stuck."),
  );
  expect(container.textContent).toContain(
    "Some repair settings in the config file are invalid, so their defaults are in use.",
  );
  expect(container.textContent).not.toContain("maxPerHour");
});

const restartLog: NonNullable<RuntimeRepairSweepSnapshot["desktopRestarts"]> = {
  state: "available",
  windowDays: 7,
  skippedLines: 0,
  entries: [
    {
      at: "2026-11-27T11:30:00.000Z",
      action: "give_up",
      attempt: 3,
      maxAttempts: 3,
      reason: "It stopped responding 3 times in 30 minutes.",
    },
    { at: "2026-11-27T11:00:00.000Z", action: "restart", attempt: 1, maxAttempts: 3, reason: "health check timed out" },
  ],
};
const sectionTitles = () => [...container.querySelectorAll("h2")].map((heading) => heading.textContent);

it("lists the desktop app's restarts after the findings and before the checks, with the raw reason kept back", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    detectors,
    open: [],
    desktopRestarts: restartLog,
  });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Restarted by the desktop app"));
  expect(sectionTitles().slice(-2)).toEqual(["Restarted by the desktop app", "Checks"]);
  const list = container.querySelector('ul[aria-label="Desktop app restarts"]');
  expect(list?.querySelectorAll("li")).toHaveLength(2);
  expect(list?.textContent).toContain("GoatCitadel stopped responding, so the desktop app restarted it.");
  expect(list?.textContent).toContain("Restart 1 of 3");
  expect(list?.textContent).toContain("Gave up");
  expect(list?.textContent).toContain("After 3 restarts");
  expect(container.textContent).toContain("Nothing looks stuck");
  expect(container.textContent).not.toContain("health check timed out");
});

it("puts the desktop app's restarts after open findings when something is stuck", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({ ...withFindings, desktopRestarts: restartLog });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Restarted by the desktop app"));
  expect(sectionTitles()).toEqual(expect.arrayContaining(["Open", "Restarted by the desktop app", "Checks"]));
  const titles = sectionTitles();
  expect(titles.indexOf("Open")).toBeLessThan(titles.indexOf("Restarted by the desktop app"));
  expect(titles.indexOf("Restarted by the desktop app")).toBe(titles.indexOf("Checks") - 1);
});

it("shows the restart reason in technical details when the operator turned them on", async () => {
  preferences.showTechnicalDetails = true;
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    detectors,
    open: [],
    desktopRestarts: restartLog,
  });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Restarted by the desktop app"));
  const details = [...container.querySelectorAll('ul[aria-label="Desktop app restarts"] details')].map(
    (item) => item.textContent,
  );
  expect(details).toHaveLength(2);
  expect(details[1]).toContain("health check timed out");
});

it("lists the desktop app's restarts before the first check has run", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    ready: false,
    lastTickAt: undefined,
    open: [],
    desktopRestarts: restartLog,
  });
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("The first check hasn't run yet"));
  expect(container.querySelector('ul[aria-label="Desktop app restarts"]')).not.toBeNull();
});

it("says when the desktop app's restart log couldn't be read, and shows nothing when GoatCitadel has none", async () => {
  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    desktopRestarts: { ...restartLog, state: "unreadable", entries: [] },
  });
  await open();
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Couldn't read the desktop app's restart log this time."),
  );
  expect(container.querySelector('ul[aria-label="Desktop app restarts"]')).toBeNull();

  vi.mocked(fetchRuntimeRepairs).mockResolvedValue({
    ...withFindings,
    desktopRestarts: { ...restartLog, state: "unsupported", entries: [] },
  });
  await act(async () => void (await client.refetchQueries()));
  await vi.waitFor(() => expect(container.textContent).not.toContain("Restarted by the desktop app"));
});

it("shows a failed load as an error with a way to try again", async () => {
  vi.mocked(fetchRuntimeRepairs).mockRejectedValue(new Error("Gateway unreachable"));
  await open();
  await vi.waitFor(() => expect(container.textContent).toContain("Repairs unavailable"));
  expect(buttons()).toContain("Try again");
});

it("brings Refresh back after a failed refetch while live updates are on, and hides it once a retry works", async () => {
  const refresh = () =>
    [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Refresh");
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    publishEventStreamStatus({ state: "open", reconnectAttempts: 0 });
    vi.mocked(fetchRuntimeRepairs)
      .mockResolvedValueOnce(withFindings)
      .mockRejectedValueOnce(new Error("Gateway unreachable"))
      .mockResolvedValue(withFindings);
    await open();
    await vi.waitFor(() => expect(container.querySelector('[aria-label="Open problems"]')).not.toBeNull());
    expect(refresh()).toBeUndefined();
    await act(async () => void (await vi.advanceTimersByTimeAsync(61_000)));
    await vi.waitFor(() => expect(refresh()).toBeDefined());
    await act(async () => refresh()!.click());
    await vi.waitFor(() => expect(refresh()).toBeUndefined());
  } finally {
    vi.useRealTimers();
  }
});

it("marks retained findings as stale after a failed refresh and clears the notice after a successful refresh", async () => {
  vi.mocked(fetchRuntimeRepairs)
    .mockResolvedValueOnce(withFindings)
    .mockRejectedValueOnce(new Error("Gateway unreachable"))
    .mockResolvedValueOnce({ ...withFindings, detectors, open: [] });
  await open();
  await vi.waitFor(() => expect(container.querySelector('[aria-label="Open problems"]')).not.toBeNull());
  const refresh = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Refresh"))!;

  await act(async () => refresh.click());
  await vi.waitFor(() =>
    expect(container.querySelector('[data-tone="warning"]')?.textContent).toContain(
      "Showing the last available results.",
    ),
  );
  expect(container.querySelector('[aria-label="Open problems"]')).not.toBeNull();
  expect(container.textContent).not.toContain("Repairs unavailable");

  await act(async () => refresh.click());
  await vi.waitFor(() => expect(container.textContent).toContain("Nothing looks stuck"));
  expect(container.querySelector('[data-tone="warning"]')).toBeNull();
  expect(container.querySelector('[aria-label="Open problems"]')).toBeNull();
});
