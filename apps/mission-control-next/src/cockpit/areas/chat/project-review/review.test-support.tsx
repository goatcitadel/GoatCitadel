import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type {
  ProjectChangesPreview,
  ProjectReviewStartInput,
  ReviewFindingAction,
  ReviewFindingRecord,
  ReviewRunRecord,
} from "@goatcitadel/contracts";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import type { ProviderModelCatalogOption } from "@goatcitadel/mission-control-shared/hooks/useProviderModelCatalog";
import { CockpitNavigationProvider } from "../../../app/CockpitNavigationProvider";

export const REVIEWED_AT = "2026-12-26T16:20:00.000Z";
export const OPUS = { providerId: "anthropic", model: "claude-opus-5-6" };
export const TERRA = { providerId: "openai", model: "gpt-5.6-terra" };
export const PROJECT = { projectId: "project-1", workspaceId: "workspace-a", citadelId: "citadel-a" };

export function reviewFinding(overrides: Partial<ReviewFindingRecord> = {}): ReviewFindingRecord {
  return {
    findingId: "finding-1",
    reviewRunId: "review-1",
    source: "code-review",
    component: "src/refunds.ts",
    title: "A refund can be sent twice",
    summary: "If the payment service answers late, the retry sends the refund again.",
    files: ["src/refunds.ts"],
    severity: "p1",
    confidence: 75,
    preExisting: false,
    fixClass: "manual",
    requiresVerification: true,
    status: "open",
    createdAt: REVIEWED_AT,
    updatedAt: REVIEWED_AT,
    ...overrides,
  };
}

export function projectReview(overrides: Partial<ReviewRunRecord> = {}): ReviewRunRecord {
  return {
    reviewRunId: "review-1",
    source: "native",
    status: "completed",
    rootPath: "projects/shop",
    reviewedSha: "abc",
    diffHash: "def",
    changedFiles: ["src/basket/Basket.tsx", "src/refunds.ts"],
    reviewerRoster: [],
    preflight: { participantCount: 1, reviewerLensCount: 0, estimatedReviewCalls: 1 },
    project: {
      projectId: PROJECT.projectId,
      workspaceId: PROJECT.workspaceId,
      name: "Shop website",
      participants: [{ participantId: "1", ...OPUS }],
      omittedFiles: [],
      deletedFiles: [],
    },
    modelReceipts: [{ role: "reads", ...OPUS, progress: "done" }],
    findings: [],
    createdAt: REVIEWED_AT,
    finishedAt: "2026-12-26T16:24:00.000Z",
    ...overrides,
  };
}

/** The part of the Gateway that these pages talk to. It keeps reviews and changes their findings as the real one does. */
export const gateway = {
  switchedOn: true,
  changes: { projectId: PROJECT.projectId, state: "ready", changedFiles: 14 } as ProjectChangesPreview,
  reviews: [] as ReviewRunRecord[],
  started: [] as ProjectReviewStartInput[],
  conversations: [] as Array<Record<string, unknown>>,
};

/** What the page gets when the Gateway refuses a request. */
export function refusal(status: number, body: Record<string, unknown>): ApiRequestError {
  const bodyText = JSON.stringify(body);
  return new ApiRequestError(`API error ${status}: ${bodyText}`, {
    kind: "http",
    method: "GET",
    path: "/api/v1/review/projects/project-1/runs",
    status,
    body,
    bodyText,
  });
}

/** The Gateway refuses every review request while the feature is switched off. */
function requireSwitchedOn(): void {
  if (gateway.switchedOn) return;
  throw refusal(409, { code: "FEATURE_DISABLED", details: { flag: "structuredReviewV2Enabled" } });
}

function findReview(reviewRunId: string): ReviewRunRecord {
  const review = gateway.reviews.find((candidate) => candidate.reviewRunId === reviewRunId);
  if (!review) throw new Error("No such review.");
  return review;
}

export function saveReview(review: ReviewRunRecord): ReviewRunRecord {
  const others = gateway.reviews.filter(({ reviewRunId }) => reviewRunId !== review.reviewRunId);
  gateway.reviews = [review, ...others].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return review;
}

function applyAction(finding: ReviewFindingRecord, action: ReviewFindingAction): ReviewFindingRecord {
  switch (action.kind) {
    case "accept":
      return { ...finding, status: "accepted", linkedTaskId: "task-1" };
    case "dismiss":
      return { ...finding, status: "dismissed" };
    case "reopen":
      return { ...finding, status: finding.fixRequestedAt ? "fix_requested" : "open", followUpReviewRunId: undefined };
    case "request-fix":
      return {
        ...finding,
        status: "fix_requested",
        fixSessionId: action.sessionId,
        fixRequestedAt: "2026-12-26T17:00:00.000Z",
      };
    case "close":
      return { ...finding, status: "closed", followUpReviewRunId: action.followUpReviewRunId };
  }
}

export const reviewApi = {
  fetchProjectChanges: vi.fn(async () => {
    requireSwitchedOn();
    return gateway.changes;
  }),
  fetchProjectReviews: vi.fn(async () => {
    requireSwitchedOn();
    return { items: gateway.reviews };
  }),
  fetchProjectReview: vi.fn(async (_project: unknown, reviewRunId: string) => {
    requireSwitchedOn();
    return findReview(reviewRunId);
  }),
  startProjectReview: vi.fn(async (_project: unknown, input: ProjectReviewStartInput) => {
    gateway.started.push(input);
    const { costLimitUsd, models } = input;
    const base = projectReview();
    return saveReview({
      ...base,
      reviewRunId: `review-${gateway.reviews.length + 1}`,
      status: "queued",
      createdAt: "2026-12-26T18:00:00.000Z",
      finishedAt: undefined,
      modelReceipts: [],
      preflight: {
        participantCount: models.length,
        reviewerLensCount: 0,
        estimatedReviewCalls: models.length,
        costBudgetUsd: costLimitUsd,
      },
      project: {
        ...base.project!,
        participants: models.map((model, at) => ({ participantId: `${at + 1}`, ...model })),
      },
    });
  }),
  stopProjectReview: vi.fn(async (_project: unknown, reviewRunId: string) =>
    saveReview({ ...findReview(reviewRunId), status: "cancelled", finishedAt: "2026-12-26T18:01:00.000Z" }),
  ),
  changeProjectReviewFinding: vi.fn(
    async (_project: unknown, reviewRunId: string, findingId: string, action: ReviewFindingAction) => {
      const review = findReview(reviewRunId);
      const changed = applyAction(review.findings.find((finding) => finding.findingId === findingId)!, action);
      saveReview({
        ...review,
        findings: review.findings.map((finding) => (finding.findingId === findingId ? changed : finding)),
      });
      return changed;
    },
  ),
};

export const clientApi = {
  fetchSettings: vi.fn(async () => ({ features: { structuredReviewV2Enabled: gateway.switchedOn } })),
  createChatSession: vi.fn(async (input: Record<string, unknown>) => {
    gateway.conversations.push(input);
    return { ...input, sessionId: `session-${gateway.conversations.length}` };
  }),
};

const MODEL_NAMES: Record<string, Array<{ id: string; label: string }>> = {
  anthropic: [
    { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  ],
  openai: [{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra" }],
  router: [{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra" }],
};
const PROVIDER_NAMES = { anthropic: "Anthropic", openai: "OpenAI", router: "OpenRouter", idle: "Unused" };

export const platformApi = {
  fetchLlmModels: vi.fn(async (providerId: string) => ({ items: MODEL_NAMES[providerId] ?? [], source: "live" })),
  fetchLlmConfig: vi.fn(async () => ({
    providers: [],
    providerConfigs: Object.entries(PROVIDER_NAMES).map(([providerId, label]) => ({ providerId, label })),
  })),
};

const provider = (providerId: keyof typeof PROVIDER_NAMES, hasApiKey = true) => ({
  providerId,
  label: PROVIDER_NAMES[providerId],
  baseUrl: `https://${providerId}.example/v1`,
  hasApiKey,
  defaultModel: MODEL_NAMES[providerId]?.[0]?.id ?? "",
  models: (MODEL_NAMES[providerId] ?? []).map(({ id }) => id),
});

/** What `useProviderModelCatalog` answers with. */
export const catalog = {
  current: {} as Record<string, unknown> & { providers: Array<Partial<ProviderModelCatalogOption>> },
};

const resetGateway = () => {
  Object.assign(gateway, {
    switchedOn: true,
    changes: { projectId: PROJECT.projectId, state: "ready", changedFiles: 14 },
    reviews: [],
    started: [],
    conversations: [],
  });
  catalog.current = {
    config: { activeProviderId: OPUS.providerId, activeModel: OPUS.model },
    providers: [provider("anthropic"), provider("openai"), provider("router"), provider("idle", false)],
    loading: false,
    error: null,
    reload: vi.fn(async () => undefined),
    loadModelsForProvider: vi.fn(async () => []),
  };
};

/** Renders one of these pages at an address, and reads and uses it as a person does. */
export function setUpPage() {
  let root: Root;
  let container: HTMLElement;
  let client: QueryClient;
  beforeEach(() => {
    vi.resetAllMocks();
    resetGateway();
    window.localStorage.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("main");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  const text = () => container.textContent ?? "";
  const sees = (words: string) => vi.waitFor(() => expect(text()).toContain(words), { timeout: 5_000 });
  const nameOf = (element: Element) => element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
  const named = <T extends HTMLElement>(selector: string, name: string) => {
    const found = [...container.querySelectorAll<T>(selector)].find((element) => nameOf(element).startsWith(name));
    if (!found) throw new Error(`No ${selector} "${name}" in: ${text()}`);
    return found;
  };
  const has = (selector: string, name: string) =>
    [...container.querySelectorAll(selector)].some((element) => nameOf(element).startsWith(name));
  const field = (label: string) => {
    const caption = [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(label));
    const control = document.getElementById(caption?.htmlFor ?? "") as HTMLInputElement | HTMLSelectElement | null;
    if (!control) throw new Error(`No field "${label}"`);
    return control;
  };
  return {
    container: () => container,
    text,
    sees,
    has,
    field,
    button: (name: string) => named<HTMLButtonElement>("button", name),
    link: (name: string) => named<HTMLAnchorElement>("a", name),
    press: async (name: string, selector = "button") => {
      await act(async () => named(selector, name).click());
    },
    type: async (label: string, value: string) => {
      const control = field(label);
      await act(async () => {
        const owner = Object.getPrototypeOf(control) as object;
        Object.getOwnPropertyDescriptor(owner, "value")!.set!.call(control, value);
        control.dispatchEvent(new Event(control.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      });
    },
    open: async (page: ReactNode, address: string) => {
      window.history.replaceState(null, "", address);
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <CockpitNavigationProvider>{page}</CockpitNavigationProvider>
          </QueryClientProvider>,
        );
      });
    },
  };
}
