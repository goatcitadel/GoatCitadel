import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import {
  FeatureDisabledError,
  type ChatCompletionRequest,
  type ChatProjectRecord,
  type ReviewRunRecord,
} from "@goatcitadel/contracts";
import { createSqliteAsyncStorage, Storage } from "@goatcitadel/storage";
import { AssemblyService } from "./assembly-service.js";
import { openOnMigratedFile } from "./migrated-snapshot.test-support.js";
import { createRepository, createTemporaryFolder, removeFolder } from "./project-changes.test-support.js";
import {
  ProjectCodeReviewService,
  type ProjectCodeReviewHost,
  type ProjectReviewScope,
} from "./project-code-review-service.js";
import { TaskLifecycleService } from "./task-lifecycle-service.js";

export const readerModel = { providerId: "acme", model: "reader" };
export const checkerModel = { providerId: "acme", model: "checker" };

type Answer = (request: ChatCompletionRequest) => Promise<object>;

/** A finding as a model writes it, about the file that `createReviewFixture` changes. */
export function modelFinding(title: string, extra: Record<string, unknown> = {}) {
  return { severity: "p1", title, problem: `${title}.`, file: "refunds.ts", startLine: 1, confidence: 75, ...extra };
}

/** The review service on real storage, a real Assembly service, real tasks and a real Git repository. */
export function createReviewFixture() {
  const root = createTemporaryFolder();
  const workspaceFolder = path.join(root, "workspace");
  const shopFolder = createRepository(path.join(workspaceFolder, "shop"), { "refunds.ts": "const sent = false;\n" });
  fs.writeFileSync(path.join(shopFolder, "refunds.ts"), "const sent = true;\n");
  const paths = {
    dbPath: path.join(root, "gateway.db"),
    transcriptsDir: path.join(root, "transcripts"),
    auditDir: path.join(root, "audit"),
  };
  const raw = openOnMigratedFile(paths.dbPath, () => new Storage(paths));
  const storage = createSqliteAsyncStorage(raw);
  const shop = raw.chatProjects.create({ name: "Shop website", workspacePath: "shop" });
  const scope: ProjectReviewScope = { projectId: shop.projectId };
  const requests: ChatCompletionRequest[] = [];
  const behaviour = {
    enabled: true,
    answer: (async () => ({ findings: [] })) as Answer,
    /** Resolves when the host lets background work begin. */
    admitted: Promise.resolve(),
  };
  const drain = new AbortController();
  const publishRealtime = async () => undefined;
  const createChatCompletion = async (request: ChatCompletionRequest) => {
    requests.push(request);
    const content = JSON.stringify(await behaviour.answer(request));
    return { choices: [{ index: 0, message: { role: "assistant" as const, content }, finish_reason: "stop" }] };
  };
  const assembly = new AssemblyService({
    storage,
    rootDir: root,
    createChatCompletion,
    publishRealtime,
    runBackgroundWork: async (_label, work) => {
      await behaviour.admitted;
      return await work(drain.signal);
    },
  });
  const appendAudit = vi.spyOn(raw.audit, "append");

  const createService = (overrides: Partial<ProjectCodeReviewHost> = {}) =>
    new ProjectCodeReviewService({
      storage,
      tasks: new TaskLifecycleService({ storage, publishRealtime }),
      llm: {
        getModelContextWindow: (_providerId, model) => (model === "tiny" ? 10 : 200_000),
        getModelOutputTokenLimit: () => 32_000,
        getModelTokenMultiplier: () => 1,
        getDispatchReasoningEfforts: (providerId) => (providerId === "acme" ? [] : undefined),
        describeProviderToolSupport: (providerId) =>
          providerId === "acme" ? { label: "Acme AI", toolCalling: true } : undefined,
        resolveExecutionApiStyle: (_providerId, model) => {
          if (model === "foreign") throw new Error("Model foreign belongs to another provider.");
          return "openai-chat-completions";
        },
      },
      createChatCompletion,
      createAssemblyRun: (input, work) => assembly.createRun(input, work),
      normalizeWorkspaceId: (workspaceId) => workspaceId?.trim() || "default",
      requireFeatureEnabled: async (flag) => {
        if (!behaviour.enabled) throw new FeatureDisabledError(flag);
      },
      projectFolder: (workspacePath) => ({
        folder: path.resolve(workspaceFolder, workspacePath),
        allowedRoots: [workspaceFolder],
      }),
      ...overrides,
    });
  const service = createService();

  /** Starts a review and waits until its last model has answered. */
  const review = async (
    models = [readerModel],
    options: { costLimitUsd?: number; scope?: ProjectReviewScope } = {},
  ): Promise<ReviewRunRecord> => {
    const { reviewRunId } = await service.start(options.scope ?? scope, { ...options, models });
    await assembly.close();
    return await service.get(options.scope ?? scope, reviewRunId);
  };

  return {
    root,
    shopFolder,
    workspaceFolder,
    raw,
    storage,
    shop,
    scope,
    requests,
    behaviour,
    drain,
    assembly,
    appendAudit,
    service,
    createService,
    review,
    /** A second project whose folder holds nothing yet. */
    addProject: (name: string, workspaceId?: string): ChatProjectRecord =>
      raw.chatProjects.create({ name, workspacePath: name, workspaceId }),
    dispose: async () => {
      await service.close();
      await assembly.close();
      raw.close();
      vi.unstubAllEnvs();
      removeFolder(root);
    },
  };
}

export type ReviewFixture = ReturnType<typeof createReviewFixture>;
