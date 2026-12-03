import fs from "node:fs/promises";
import path from "node:path";
import { materializeConfigFilesFromExamples, SPLIT_CONFIG_FILENAMES } from "./config-files.js";
import { isVerboseLoggingEnabled } from "./runtime-ux.js";
import type { GatewayRuntimeConfig } from "./config.js";
import type { CompleteUnifiedConfigPayload } from "./services/config-generation-service.js";
import type { projectCanonicalCronSpec } from "./services/cron-config-generation-owner.js";
import type { RuntimeSettings } from "./services/gateway/runtime-settings.js";
import type { LlmService } from "./services/llm-service.js";

const UNIFIED_FILENAME = "goatcitadel.json";

interface SectionTarget {
  aliases: string[];
  filename: string;
}

const SECTION_TARGETS: SectionTarget[] = [
  { aliases: ["assistant"], filename: "assistant.config.json" },
  { aliases: ["toolPolicy", "tool-policy"], filename: "tool-policy.json" },
  { aliases: ["budgets"], filename: "budgets.json" },
  { aliases: ["llm", "llmProviders", "llm-providers"], filename: "llm-providers.json" },
  { aliases: ["cronJobs", "cron", "cron-jobs"], filename: "cron-jobs.json" },
];
const UNSAFE_CONFIG_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export interface UnifiedConfigSyncResult {
  unifiedPath: string;
  createdUnified: boolean;
  materializedExamples: string[];
  syncedSections: string[];
}

export interface UnifiedConfigSyncOptions {
  createUnifiedIfMissing?: boolean;
}

export function applyDurableExecutionBaselineToConfig(config: GatewayRuntimeConfig): GatewayRuntimeConfig {
  return {
    ...config,
    assistant: {
      ...config.assistant,
      durable: {
        ...config.assistant.durable,
        enabled: true,
        executionEnabled: true,
        chatAutoPromoteEnabled: true,
      },
      features: {
        ...config.assistant.features,
        durableKernelV1Enabled: true,
      },
    },
  };
}

export function buildUnifiedConfigPayload(
  assistant: unknown,
  toolPolicy: unknown,
  budgets: unknown,
  llm: unknown,
  cronJobs: unknown,
): Record<string, unknown> {
  return {
    version: 1,
    assistant,
    toolPolicy,
    budgets,
    llm,
    cronJobs,
  };
}

export function buildUnifiedConfigPayloadFromRuntime(
  runtimeConfig: GatewayRuntimeConfig,
  llmConfig: ReturnType<LlmService["exportConfigFile"]>,
  features: RuntimeSettings["features"],
  cronJobs: { jobs: ReturnType<typeof projectCanonicalCronSpec>[] },
  serializeRootPath: (fullPath: string) => string,
): CompleteUnifiedConfigPayload {
  const assistantPayload = {
    environment: runtimeConfig.assistant.environment,
    deploymentProfile: runtimeConfig.assistant.deploymentProfile,
    dataDir: runtimeConfig.assistant.dataDir,
    transcriptsDir: runtimeConfig.assistant.transcriptsDir,
    auditDir: runtimeConfig.assistant.auditDir,
    workspaceDir: runtimeConfig.assistant.workspaceDir,
    worktreesDir: runtimeConfig.assistant.worktreesDir,
    // Left out when unset, so clearing the address removes the key from the saved file.
    ...(runtimeConfig.assistant.publicWebAddress ? { publicWebAddress: runtimeConfig.assistant.publicWebAddress } : {}),
    // Left out when no conversation is picked, like the address.
    ...(runtimeConfig.assistant.browserErrands?.approvalSessionId
      ? { browserErrands: { approvalSessionId: runtimeConfig.assistant.browserErrands.approvalSessionId } }
      : {}),
    // Kept as written, so a Settings save never drops the operator's repair tuning (the sweep validates it).
    ...(runtimeConfig.assistant.runtimeRepair !== undefined
      ? { runtimeRepair: runtimeConfig.assistant.runtimeRepair }
      : {}),
    auth: {
      mode: runtimeConfig.assistant.auth.mode,
      allowLoopbackBypass: runtimeConfig.assistant.auth.allowLoopbackBypass,
      token: {
        queryParam: runtimeConfig.assistant.auth.token.queryParam,
      },
      basic: {},
    },
    approvalExplainer: runtimeConfig.assistant.approvalExplainer,
    memory: runtimeConfig.assistant.memory,
    web: runtimeConfig.assistant.web,
    mesh: runtimeConfig.assistant.mesh,
    npu: runtimeConfig.assistant.npu,
    llamaCpp: runtimeConfig.assistant.llamaCpp,
    database: runtimeConfig.assistant.database,
    sqlite: runtimeConfig.assistant.sqlite,
    durable: runtimeConfig.assistant.durable,
    features,
    budgets: runtimeConfig.assistant.budgets,
  };
  const serializeSandboxRoot = (root: string) =>
    serializeSandboxRootForConfig(runtimeConfig.rootDir, root, serializeRootPath);
  // Runtime write protection is derived from the runtime root at every load;
  // persisting it would let a hand-edited file shadow the derived value.
  const persistedSandbox = { ...runtimeConfig.toolPolicy.sandbox };
  delete persistedSandbox.runtimeWriteProtection;
  const toolPolicyPayload = {
    ...runtimeConfig.toolPolicy,
    sandbox: {
      ...persistedSandbox,
      writeJailRoots: runtimeConfig.toolPolicy.sandbox.writeJailRoots.map(serializeSandboxRoot),
      readOnlyRoots: runtimeConfig.toolPolicy.sandbox.readOnlyRoots.map(serializeSandboxRoot),
      // Persist operator roots like the jail roots (relative inside the
      // runtime root, absolute outside it). Preset entries drop the resolved
      // path: it is re-resolved on the server at every load.
      ...(runtimeConfig.toolPolicy.sandbox.operatorWriteRoots
        ? {
            operatorWriteRoots: runtimeConfig.toolPolicy.sandbox.operatorWriteRoots.map(
              ({ path: rootPath, ...root }) => (root.preset ? root : { ...root, path: serializeSandboxRoot(rootPath) }),
            ),
          }
        : {}),
    },
  };
  return buildUnifiedConfigPayload(
    assistantPayload,
    toolPolicyPayload,
    runtimeConfig.budgets,
    llmConfig,
    cronJobs,
  ) as CompleteUnifiedConfigPayload;
}

/**
 * Persist a sandbox root so it reloads to the same directory. Roots inside the
 * runtime root keep their relative form; roots outside it are written as
 * absolute paths. The display serializer redacts outside paths to a sentinel,
 * which must never reach the local config file: it would reload as a
 * different directory and silently drop the operator's root.
 */
export function serializeSandboxRootForConfig(
  rootDir: string,
  root: string,
  serializeRootPath: (fullPath: string) => string,
): string {
  const absoluteRoot = path.resolve(rootDir, root);
  const relative = path.relative(path.resolve(rootDir), absoluteRoot);
  const insideRoot =
    relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  return insideRoot ? serializeRootPath(absoluteRoot) : absoluteRoot;
}

/** Preserve live owner object/array references while applying or restoring configuration. */
export function replaceMutableConfigValue(target: object, source: object): void {
  const targetRecord = target as Record<string, unknown>;
  const sourceRecord = source as Record<string, unknown>;
  for (const key of Object.keys(targetRecord)) {
    if (!Object.prototype.hasOwnProperty.call(sourceRecord, key)) {
      delete targetRecord[key];
    }
  }
  for (const [key, nextValue] of Object.entries(sourceRecord)) {
    const currentValue = targetRecord[key];
    if (Array.isArray(currentValue) && Array.isArray(nextValue)) {
      currentValue.splice(0, currentValue.length, ...structuredClone(nextValue));
      continue;
    }
    if (isPlainMutableRecord(currentValue) && isPlainMutableRecord(nextValue)) {
      replaceMutableConfigValue(currentValue, nextValue);
      continue;
    }
    targetRecord[key] = structuredClone(nextValue);
  }
}

function isPlainMutableRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function syncUnifiedConfig(
  rootDir: string,
  options: UnifiedConfigSyncOptions = {},
): Promise<UnifiedConfigSyncResult> {
  const configDir = path.join(rootDir, "config");
  const unifiedPath = path.join(configDir, UNIFIED_FILENAME);
  const createUnifiedIfMissing = options.createUnifiedIfMissing ?? false;
  const materializedExamples = await materializeConfigFilesFromExamples(configDir, SPLIT_CONFIG_FILENAMES);
  let createdUnified = false;
  let unifiedRaw: string;
  let unifiedMtimeMs: number;

  try {
    unifiedRaw = await fs.readFile(unifiedPath, "utf8");
    unifiedMtimeMs = (await fs.stat(unifiedPath)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    if (!createUnifiedIfMissing) {
      return {
        unifiedPath,
        createdUnified: false,
        materializedExamples,
        syncedSections: [],
      };
    }

    const initialUnified = await buildUnifiedFromSplitFiles(configDir);
    await writeJsonIfChanged(unifiedPath, initialUnified);
    createdUnified = true;
    unifiedRaw = JSON.stringify(initialUnified);
    unifiedMtimeMs = (await fs.stat(unifiedPath)).mtimeMs;
  }

  const parsed = parseJson(unifiedRaw, unifiedPath);
  if (!isRecord(parsed)) {
    throw new Error(`Unified config must be a JSON object: ${unifiedPath}`);
  }

  const syncedSections: string[] = [];
  for (const target of SECTION_TARGETS) {
    const sectionValue = readSection(parsed, target.aliases);
    if (sectionValue === undefined) {
      continue;
    }

    const normalized = normalizeSection(sectionValue, target.filename);
    const outPath = path.join(configDir, target.filename);
    await warnIfSplitIsNewer(outPath, unifiedPath, unifiedMtimeMs, serializeJson(normalized));
    const changed = await writeJsonIfChanged(outPath, normalized);
    if (changed) {
      syncedSections.push(target.filename);
    }
  }

  return {
    unifiedPath,
    createdUnified,
    materializedExamples,
    syncedSections,
  };
}

async function buildUnifiedFromSplitFiles(configDir: string): Promise<Record<string, unknown>> {
  const assistant = await readJson(path.join(configDir, "assistant.config.json"));
  const toolPolicy = await readJson(path.join(configDir, "tool-policy.json"));
  const budgets = await readJson(path.join(configDir, "budgets.json"));
  const llm = await readJson(path.join(configDir, "llm-providers.json"));
  const cronJobs = await readJson(path.join(configDir, "cron-jobs.json"));

  return buildUnifiedConfigPayload(assistant, toolPolicy, budgets, llm, cronJobs);
}

/** Projects the canonical sections without materializing or updating the split files. */
export async function readUnifiedConfigMirrors(rootDir: string): Promise<Map<string, string>> {
  const unifiedPath = path.join(rootDir, "config", UNIFIED_FILENAME);
  const mirrors = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = await readJson(unifiedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return mirrors;
    throw error;
  }
  if (!isRecord(parsed)) throw new Error("Unified config must be a JSON object.");
  for (const target of SECTION_TARGETS) {
    const section = readSection(parsed, target.aliases);
    if (section !== undefined) {
      mirrors.set(target.filename, serializeJson(normalizeSection(section, target.filename)));
    }
  }
  return mirrors;
}

async function readJson(filePath: string): Promise<unknown> {
  const raw = await fs.readFile(filePath, "utf8");
  return parseJson(raw, filePath);
}

/**
 * Exact bytes a split-config mirror file must contain for the given section
 * value, preserving the current file's line-ending convention. Governed mirror
 * repair must reuse this so repaired bytes can never drift from what
 * syncUnifiedConfig would itself write.
 */
export function renderConfigMirrorBytes(currentContent: string | null, sectionValue: unknown): string {
  return applyPreferredLineEndings(serializeJson(sectionValue), detectLineEnding(currentContent ?? ""));
}

/** True when the two contents are equivalent under the sync comparison rules. */
export function configMirrorContentEquals(left: string, right: string): boolean {
  return normalizeComparableContent(left) === normalizeComparableContent(right);
}

function parseJson(raw: string, filePath: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const reason = (error as Error).message;
    throw new Error(`Invalid JSON in ${filePath}: ${reason}`, { cause: error });
  }
}

function normalizeSection(value: unknown, filename: string): unknown {
  if (filename === "cron-jobs.json") {
    if (Array.isArray(value)) {
      return { jobs: sanitizeConfigSectionValue(value, filename) };
    }
    if (!isRecord(value)) {
      throw new Error(`Invalid section for ${filename} in config/goatcitadel.json (expected object or array)`);
    }
    return sanitizeConfigSectionValue(value, filename);
  }

  if (!isRecord(value)) {
    throw new Error(`Invalid section for ${filename} in config/goatcitadel.json (expected object)`);
  }
  return sanitizeConfigSectionValue(value, filename);
}

function readSection(payload: Record<string, unknown>, aliases: string[]): unknown {
  for (const alias of aliases) {
    if (Object.prototype.hasOwnProperty.call(payload, alias)) {
      return payload[alias];
    }
  }
  return undefined;
}

function sanitizeConfigSectionValue(value: unknown, pathLabel: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeConfigSectionValue(item, `${pathLabel}[${index}]`));
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_CONFIG_KEYS.has(key)) {
      throw new Error(`Unsafe config key in config/goatcitadel.json: ${pathLabel}.${key}`);
    }
    out[key] = sanitizeConfigSectionValue(value[key], `${pathLabel}.${key}`);
  }
  return out;
}

async function writeJsonIfChanged(filePath: string, data: unknown): Promise<boolean> {
  const serialized = serializeJson(data);
  await fs.mkdir(path.dirname(filePath), { recursive: true });

  let current = "";
  try {
    current = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  if (normalizeComparableContent(current) === normalizeComparableContent(serialized)) {
    return false;
  }

  const next = applyPreferredLineEndings(serialized, detectLineEnding(current));

  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tempPath, next, "utf8");
    await fs.rename(tempPath, filePath);
  } finally {
    try {
      await fs.rm(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failures
    }
  }
  return true;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function normalizeComparableContent(value: string): string {
  return normalizeLineEndings(value).trimEnd();
}

function detectLineEnding(value: string): "\r\n" | "\n" {
  return value.includes("\r\n") ? "\r\n" : "\n";
}

function applyPreferredLineEndings(value: string, lineEnding: "\r\n" | "\n"): string {
  if (lineEnding === "\n") {
    return normalizeLineEndings(value);
  }
  return normalizeLineEndings(value).replace(/\n/g, "\r\n");
}

function serializeJson(data: unknown): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function warnIfSplitIsNewer(
  splitPath: string,
  unifiedPath: string,
  unifiedMtimeMs: number,
  nextContent: string,
): Promise<void> {
  let splitStat: Awaited<ReturnType<typeof fs.stat>> | undefined;
  try {
    splitStat = await fs.stat(splitPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }

  if (!splitStat || splitStat.mtimeMs <= unifiedMtimeMs) {
    return;
  }

  try {
    const current = await fs.readFile(splitPath, "utf8");
    if (normalizeComparableContent(current) === normalizeComparableContent(nextContent)) {
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const detail = `${path.basename(splitPath)} is newer than ${path.basename(unifiedPath)}; unified config values are being applied`;
  // Config drift is intentionally terminal-visible during bootstrap and sync.
  // eslint-disable-next-line no-console
  console.warn(
    isVerboseLoggingEnabled() ? `[goatcitadel:config] warning: ${detail}` : `[goatcitadel] config override: ${detail}`,
  );
}
