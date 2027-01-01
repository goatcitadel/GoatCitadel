import { AGENT_RUN_STATUSES, type AgentRunStatus } from "@goatcitadel/contracts";
import type { AgentActivityFilters } from "@goatcitadel/mission-control-shared/api/agent-activity";

const DAY = 86_400_000;

export const PERIODS = [
  { id: "1", label: "Last 24 hours" },
  { id: "7", label: "Last 7 days" },
  { id: "30", label: "Last 30 days" },
  { id: "all", label: "All time" },
  { id: "dates", label: "Choose dates" },
] as const;
export type Period = (typeof PERIODS)[number]["id"];
const DEFAULT_PERIOD: Period = "7";

/** What the page is showing, as its address says it. An agent is `agent` here, because `agentId` opens its editor. */
export interface ActivityView {
  agent?: string;
  project?: string;
  model?: string;
  status?: AgentRunStatus;
  period: Period;
  /** Days on this computer's calendar, both included, when the period is "dates". */
  from?: string;
  to?: string;
  tests: boolean;
}

export function readActivityView(params: URLSearchParams): ActivityView {
  const text = (name: string) => params.get(name) || undefined;
  const day = (name: string) => (/^\d{4}-\d{2}-\d{2}$/u.test(params.get(name) ?? "") ? params.get(name)! : undefined);
  return {
    agent: text("agent"),
    project: text("project"),
    model: text("model"),
    status: AGENT_RUN_STATUSES.find((status) => status === params.get("status")),
    period: PERIODS.find(({ id }) => id === params.get("when"))?.id ?? DEFAULT_PERIOD,
    from: day("from"),
    to: day("to"),
    tests: params.get("tests") === "1",
  };
}

/** The address of the list with these filters, or of one run found with them. */
export function activityHref(view: Partial<ActivityView> = {}, runId?: string): string {
  const { period, tests, from, to, ...only } = view;
  const query = new URLSearchParams({ view: "activity" });
  for (const [name, value] of Object.entries(only)) if (value) query.set(name, value);
  if (period && period !== DEFAULT_PERIOD) query.set("when", period);
  if (period === "dates") for (const [name, value] of Object.entries({ from, to })) if (value) query.set(name, value);
  if (tests) query.set("tests", "1");
  if (runId) query.set("run", runId);
  return `/agents?${query}`;
}

const startOfDay = (day: string, later = 0) => {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, date + later).toISOString();
};

export function toFilters(view: ActivityView, now = Date.now()): AgentActivityFilters {
  const { agent, project, model, status, period, from, to, tests } = view;
  const range =
    period === "all"
      ? {}
      : period === "dates"
        ? { ...(from ? { from: startOfDay(from) } : {}), ...(to ? { to: startOfDay(to, 1) } : {}) }
        : { from: new Date(now - Number(period) * DAY).toISOString() };
  return { agentId: agent, projectId: project, model, status, tests, ...range };
}

export const isNarrowed = ({ agent, project, model, status }: ActivityView) =>
  Boolean(agent || project || model || status);
