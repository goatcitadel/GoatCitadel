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
import { managedProjectFilePathKey, type AsyncStorage, type ChatWorkCaller } from "@goatcitadel/storage";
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
  storage: Pick<AsyncStorage, "chatWorkClaims" | "chatSessionProjects">;
  /** Keeps the Gateway open until records that no call waits for are written. */
  registerBackgroundTask: (task: Promise<void>) => void;
  shareWaitMs?: number;
  recordLimitMs?: number;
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
  private readonly claims: AsyncStorage["chatWorkClaims"];
  private prunedAt = 0;

  public constructor(private readonly deps: ChatWorkCoordinationDependencies) {
    this.claims = deps.storage.chatWorkClaims;
  }

  public hooks(): Required<ChatWorkHooks> {
    return {
      shareOfficialSearch: (search) => this.share(search),
      noteWebSearch: (request, query) => this.note(request, "topic", () => topicKey(query)),
      noteFileChange: (request, paths) => {
        for (const file of paths) this.note(request, "file", () => fileKey(file), safeFileName(file));
      },
      noteProjectFileChange: (request, name) =>
        this.note(request, "file", () => this.projectFileKey(request.sessionId, name), safeFileName(name)),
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
      if (waited) await orStopped(assertStillAllowed(), signal);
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
    const { claims } = this;
    this.prune();
    const claimId = randomUUID();
    const running = createRunningSearch();
    // Known here before the claim exists, so a chat that finds the claim also finds where its answer will be.
    this.searches.set(claimId, running);
    const claiming = claims.claimSearch({ claimId, ...caller, workKey, at: new Date().toISOString() });
    const claim = await this.attempt("join a search", claiming);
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
    const { claims } = this;
    const at = new Date().toISOString();
    const shared = answer && (await this.record("share a search", claims.answerSearch(claimId, at)));
    // Before the waiting chats wake up, so that one of them can take the search over.
    if (!shared) await this.record("end a search", claims.release(claimId));
    this.searches.delete(claimId);
    running.end(shared ? answer : undefined);
  }

  /** The other chat's answer, or nothing when it cannot be had and this chat should try again. */
  private async follow(
    { waitId, searchId, running }: Extract<SearchPlace, { state: "theirs" }>,
    giveUpAt: number,
    { request: { signal }, assertStillAllowed, hasKeysFor }: ShareableOfficialSearch,
  ): Promise<ResearchSearchResponse | undefined> {
    const { claims } = this;
    const look = () => this.attempt("follow a search", claims.followSearch({ waitId, searchId }));
    /** What the task gives, or nothing when the time is up first. */
    const within = <T>(ms: number, task: Promise<T>) =>
      Promise.race([task.then((value) => ({ value })), delay(ms, undefined, { signal, ref: false })]);
    try {
      for (let left = giveUpAt - Date.now(); left > 0; left = giveUpAt - Date.now()) {
        const finished = await within(Math.min(FOLLOW_CHECK_MS, left), running.done);
        if (finished) {
          const answer = finished.value;
          if (!answer) return undefined;
          const mayHaveIt = assertStillAllowed().then(() => hasKeysFor(answer));
          if (!(await within(giveUpAt - Date.now(), mayHaveIt))?.value) return undefined;
          // Asked last: the other chat can be archived until this moment.
          return (await look()) === "answered" ? handOver(answer) : undefined;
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

  private note(
    { sessionId, runId }: ToolInvokeRequest,
    kind: "file" | "topic",
    findKey: () => string | undefined | Promise<string | undefined>,
    label?: string,
  ): void {
    if (!runId) return;
    this.prune();
    const claimId = randomUUID();
    const at = new Date().toISOString();
    // One task for both steps, because a closing Gateway waits only for the tasks it already knows.
    const record = async () => {
      const workKey = await findKey();
      if (workKey) await this.claims.note({ claimId, sessionId, runId, kind, workKey, label, at });
    };
    this.trackBackgroundTask("note work", record());
  }

  private async projectFileKey(sessionId: string, name: string): Promise<string | undefined> {
    const project = await this.deps.storage.chatSessionProjects.get(sessionId);
    return project && projectFileKey(project.projectId, name);
  }

  private prune(): void {
    const now = Date.now();
    if (now - this.prunedAt < PRUNE_EVERY_MS) return;
    this.prunedAt = now;
    this.trackBackgroundTask("clear ended work", this.claims.prune());
  }

  /** What a call may wait for goes on without it when it fails or takes too long. */
  private async attempt<T>(step: string, task: Promise<T>): Promise<T | undefined> {
    try {
      return await withTimeout(task, this.deps.recordLimitMs ?? RECORD_LIMIT_MS, "The database took too long.");
    } catch (error) {
      reportTrouble(step, error);
      return undefined;
    }
  }

  /** Like an attempt, but a step that takes too long still lands: a closing Gateway waits for it. */
  private async record<T>(step: string, task: Promise<T>): Promise<T | undefined> {
    // The attempt reports what goes wrong.
    this.trackBackgroundTask(
      step,
      task.catch(() => undefined),
    );
    return this.attempt(step, task);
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
      return {
        sessionId,
        items: items
          .filter((item) => item.kind !== "topic" || !waitsFor.has(item.sessionId))
          .map(({ title, ...item }) => ({ ...item, title: title && redactSecretText(title).value })),
      };
    },
  };
}

function reportTrouble(step: string, error: unknown): void {
  log.warn(`could not ${step}`, { error: error instanceof Error ? error.message : String(error) });
}

/** What the task gives, unless the call is stopped first. */
async function orStopped<T>(task: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return task;
  let stop!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([task, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function createRunningSearch(): RunningSearch {
  let end!: RunningSearch["end"];
  const done = new Promise<ResearchSearchResponse | undefined>((resolve) => {
    end = resolve;
  });
  return { done, end };
}

/**
 * Every provider that was asked answered, and there is something to read. Otherwise each chat asks for itself. A
 * provider without a key is unavailable: it was never asked, and would not be for the other chat either.
 */
function isComplete({ providerAttempts = [], results }: ResearchSearchResponse): boolean {
  const asked = providerAttempts.filter(({ status }) => status !== "unavailable");
  return results.length > 0 && asked.length > 0 && asked.every(({ status }) => status === "succeeded");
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

/** A project's own file: the same name in another project, or on this computer's disk, is another file. */
function projectFileKey(projectId: string, name: string): string | undefined {
  try {
    return hash(["project-file", projectId, managedProjectFilePathKey(name)]);
  } catch {
    // No project file can have this name. The tool refuses it with its own message.
    return undefined;
  }
}

/** The name, unless it holds characters that can hide or reorder text, or looks like a secret. */
function safeFileName(file: string): string | undefined {
  const name = path.basename(file);
  return /\p{C}/u.test(name) || redactSecretText(name).redactionCount > 0 ? undefined : name;
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJsonString(value)).digest("hex");
}
