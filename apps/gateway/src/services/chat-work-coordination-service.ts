import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  canonicalJsonString,
  NotFoundError,
  redactSecretText,
  type ChatWorkCoordinationResponse,
  type ResearchSearchResponse,
  type ToolInvokeRequest,
} from "@goatcitadel/contracts";
import { logger } from "@goatcitadel/gateway-core";
import type { ChatWorkHooks, ShareableOfficialSearch } from "@goatcitadel/policy-engine";
import type { AsyncStorage, ChatWorkCaller } from "@goatcitadel/storage";
import { withTimeout } from "./improvement-common.js";

const log = logger.child("chat-work-coordination");
/** How long a chat may wait for other chats' searches in one call: the most time that an official search gets. */
const SHARE_WAIT_MS = 15_000;
/** An answer wakes a waiting chat at once. This is how soon it notices that the other chat was stopped or archived. */
const FOLLOW_CHECK_MS = 500;
/** A call goes on without these records when one of them takes longer than this. */
const RECORD_LIMIT_MS = 300;
const PRUNE_EVERY_MS = 60_000;
const MAX_NOTICES = 16;
const FILE_NAMES_IGNORE_CASE = process.platform === "win32" || process.platform === "darwin";
const STOP_WORDS = new Set(
  "a an and are as at be best by can could do does for from had has have how i in into is it its of on or should that the their there this to was were what when where which who why will with would you your".split(
    " ",
  ),
);

export interface ChatWorkCoordinationDependencies {
  claims: AsyncStorage["chatWorkClaims"];
  /** Keeps the Gateway open until records that no call waits for are written. */
  registerBackgroundTask: (task: Promise<void>) => void;
  shareWaitMs?: number;
}

interface RunningSearch {
  /** The answer, or nothing when other chats may not have it. */
  done: Promise<ResearchSearchResponse | undefined>;
  end: (answer?: ResearchSearchResponse) => void;
}

type SearchPlace =
  | { state: "mine"; claimId: string; running: RunningSearch }
  | { state: "theirs"; waitId: string; searchId: string; running: RunningSearch }
  | { state: "alone" };

/**
 * Lets the running chats of a workspace share a search and notice each other's work. It only ever adds: a chat that
 * cannot share searches for itself, and trouble with these records is logged and otherwise ignored.
 */
export class ChatWorkCoordinationService {
  /** The searches this Gateway runs for its chats. An answer is handed over from here and never stored. */
  private readonly searches = new Map<string, RunningSearch>();
  private prunedAt = 0;

  public constructor(private readonly deps: ChatWorkCoordinationDependencies) {}

  public hooks(): Required<ChatWorkHooks> {
    return {
      shareOfficialSearch: (search) => this.share(search),
      noteWebSearch: (request, query) => {
        const workKey = topicKey(query);
        if (workKey) this.note(request, "topic", workKey);
      },
      noteFileChange: (request, paths) => {
        for (const file of paths) this.note(request, "file", fileKey(file), safeFileName(file));
      },
    };
  }

  private async share(shareable: ShareableOfficialSearch): Promise<ResearchSearchResponse> {
    const { search, run, assertStillAllowed } = shareable;
    const { sessionId, runId, signal } = shareable.request;
    if (!runId) return run();
    const workKey = hash(["search", { ...search, query: search.query.trim() }]);
    const giveUpAt = Date.now() + (this.deps.shareWaitMs ?? SHARE_WAIT_MS);
    let waited = false;
    const searchNow = async () => {
      signal?.throwIfAborted();
      if (waited) await assertStillAllowed();
      return run();
    };
    while (Date.now() < giveUpAt) {
      const place = await this.takePlace({ sessionId, runId }, workKey);
      if (place.state === "mine") return this.lead(place, searchNow);
      if (place.state === "alone") break;
      waited = true;
      const answer = await this.follow(place, giveUpAt, shareable);
      if (answer) return answer;
    }
    return searchNow();
  }

  private async takePlace(caller: ChatWorkCaller, workKey: string): Promise<SearchPlace> {
    const { claims } = this.deps;
    this.prune();
    const claimId = randomUUID();
    const running = createRunningSearch();
    // Known here before the claim exists, so a chat that finds the claim also finds where its answer will be.
    this.searches.set(claimId, running);
    const claiming = claims.claimSearch({ claimId, ...caller, workKey, at: new Date().toISOString() });
    const claim = await attempt("join a search", claiming);
    if (claim?.state === "mine") return { state: "mine", claimId, running };
    this.searches.delete(claimId);
    if (claim?.state === "alone") return claim;
    const theirs = claim && this.searches.get(claim.searchId);
    if (theirs) return { state: "theirs", waitId: claimId, searchId: claim.searchId, running: theirs };
    // The claim may still land after its time was up, or the search runs in another Gateway, which cannot hand it over.
    this.trackBackgroundTask(
      "leave a search",
      claiming.then(() => claims.release(claimId)),
    );
    return { state: "alone" };
  }

  private async lead(
    { claimId, running }: Extract<SearchPlace, { state: "mine" }>,
    searchNow: () => Promise<ResearchSearchResponse>,
  ): Promise<ResearchSearchResponse> {
    let answer: ResearchSearchResponse | undefined;
    try {
      const response = await searchNow();
      if (isComplete(response)) answer = structuredClone(response);
      return response;
    } finally {
      this.trackBackgroundTask("share a search", this.finish(claimId, running, answer));
    }
  }

  private async finish(claimId: string, running: RunningSearch, answer?: ResearchSearchResponse): Promise<void> {
    const { claims } = this.deps;
    let shared = false;
    try {
      try {
        shared = answer !== undefined && (await claims.answerSearch(claimId, new Date().toISOString()));
      } finally {
        // Before the waiting chats wake up, so that one of them can take the search over.
        if (!shared) await claims.release(claimId);
      }
    } finally {
      this.searches.delete(claimId);
      running.end(shared ? answer : undefined);
    }
  }

  /** The other chat's answer, or nothing when it cannot be had and this chat should try again. */
  private async follow(
    { waitId, searchId, running }: Extract<SearchPlace, { state: "theirs" }>,
    giveUpAt: number,
    { request: { signal }, assertStillAllowed, hasKeysFor }: ShareableOfficialSearch,
  ): Promise<ResearchSearchResponse | undefined> {
    const { claims } = this.deps;
    const look = () => attempt("follow a search", claims.followSearch({ waitId, searchId }));
    try {
      for (let left = giveUpAt - Date.now(); left > 0; left = giveUpAt - Date.now()) {
        const finished = await Promise.race([
          running.done.then((answer) => ({ answer })),
          delay(Math.min(FOLLOW_CHECK_MS, left), undefined, { signal }),
        ]);
        if (finished) {
          if (!finished.answer) return undefined;
          await assertStillAllowed();
          if (!(await hasKeysFor(finished.answer))) return undefined;
          // Asked last: the other chat can be archived until this moment.
          return (await look()) === "answered" ? handOver(finished.answer) : undefined;
        }
        const state = await look();
        // An answer is recorded a moment before it arrives.
        if (state !== "running" && state !== "answered") return undefined;
      }
      return undefined;
    } finally {
      this.trackBackgroundTask("stop waiting for a search", claims.release(waitId));
    }
  }

  private note({ sessionId, runId }: ToolInvokeRequest, kind: "file" | "topic", workKey: string, label?: string) {
    if (!runId) return;
    this.prune();
    const claimId = randomUUID();
    const at = new Date().toISOString();
    this.trackBackgroundTask(
      "note work",
      this.deps.claims.note({ claimId, sessionId, runId, kind, workKey, label, at }),
    );
  }

  private prune(): void {
    const now = Date.now();
    if (now - this.prunedAt < PRUNE_EVERY_MS) return;
    this.prunedAt = now;
    this.trackBackgroundTask("clear ended work", this.deps.claims.prune());
  }

  private trackBackgroundTask(step: string, task: Promise<unknown>): void {
    this.deps.registerBackgroundTask(
      task.then(
        () => undefined,
        (error: unknown) => reportTrouble(step, error),
      ),
    );
  }
}

/** The Chat route that tells a running chat which other chats work on the same things. */
export function composeWorkCoordinationRoutes(storage: Pick<AsyncStorage, "chatSessionMeta" | "chatWorkClaims">) {
  return {
    getChatWorkCoordination: async (sessionId: string): Promise<ChatWorkCoordinationResponse> => {
      if (!(await storage.chatSessionMeta.get(sessionId))) {
        throw new NotFoundError({ entity: "Chat session", id: sessionId });
      }
      const items = await storage.chatWorkClaims.listOverlaps(sessionId, MAX_NOTICES);
      const waitsFor = new Set(items.flatMap((item) => (item.kind === "search_wait" ? [item.sessionId] : [])));
      return { sessionId, items: items.filter((item) => item.kind !== "topic" || !waitsFor.has(item.sessionId)) };
    },
  };
}

async function attempt<T>(step: string, task: Promise<T>): Promise<T | undefined> {
  try {
    return await withTimeout(task, RECORD_LIMIT_MS, "The database took too long.");
  } catch (error) {
    reportTrouble(step, error);
    return undefined;
  }
}

function reportTrouble(step: string, error: unknown): void {
  log.warn(`could not ${step}`, { error: error instanceof Error ? error.message : String(error) });
}

function createRunningSearch(): RunningSearch {
  let end!: RunningSearch["end"];
  const done = new Promise<ResearchSearchResponse | undefined>((resolve) => {
    end = resolve;
  });
  return { done, end };
}

/** Every provider that was asked answered, and there is something to read. Otherwise each chat asks for itself. */
function isComplete({ providerAttempts = [], results }: ResearchSearchResponse): boolean {
  return (
    results.length > 0 && providerAttempts.length > 0 && providerAttempts.every(({ status }) => status === "succeeded")
  );
}

function handOver(answer: ResearchSearchResponse): ResearchSearchResponse {
  const copy = structuredClone(answer);
  return {
    ...copy,
    ...(copy.accounting ? { accounting: { ...copy.accounting, outboundRequests: [] } } : {}),
    warnings: ["This answer came from the same search in another chat.", ...copy.warnings],
  };
}

function topicKey(query: string): string | undefined {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !STOP_WORDS.has(word));
  const topic = [...new Set(words)].sort();
  return topic.length < 2 ? undefined : hash(["topic", topic]);
}

function fileKey(file: string): string {
  return hash(["file", FILE_NAMES_IGNORE_CASE ? file.toLowerCase() : file]);
}

/** The name, unless it holds characters that can hide or reorder text, or looks like a secret. */
function safeFileName(file: string): string | undefined {
  const name = path.basename(file);
  return /\p{C}/u.test(name) || redactSecretText(name).redactionCount > 0 ? undefined : name;
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJsonString(value)).digest("hex");
}
