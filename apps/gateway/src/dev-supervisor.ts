import "./program-lookup-guard.js";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inheritedSpawnEnv } from "@goatcitadel/contracts/spawn-env";
import { loadLocalEnvFile } from "./env-file.js";
import {
  createTerminalReporter,
  formatVerboseFlagHint,
  isVerboseLoggingEnabled,
  setGoatcitadelTerminalTitle,
} from "./runtime-ux.js";
import {
  buildGatewayStartCommandForPlatform,
  formatSignatureEntry,
  isWatchableSourceFile,
  pruneFailureTimestamps,
  readPositiveInt,
  readReferenceSignatureCache,
  resolveReferenceBuildMode,
  resolveReferenceBuildSpawn,
  resolveGatewayHealthHost,
  shouldBuildGatewayProjectReferences,
  shouldIgnoreWatchedEntryName,
  shouldUseWorkspaceTypeScriptGraph,
  terminateProcessGroup,
  writeReferenceSignatureCache,
} from "./dev-supervisor-helpers.js";
import {
  INSECURE_LOCAL_ONLY_OVERRIDE_ENV,
  isLoopbackHost,
  resolveAllowUnauthNetwork,
  resolveWarnUnauthNonLoopback,
  shouldWarnUnauthNonLoopbackBind,
} from "./startup-guard.js";
import { NON_RETRYABLE_STARTUP_EXIT_CODE } from "./startup-errors.js";

loadLocalEnvFile();

const cliArgs = process.argv.slice(2);
const verboseRequested = cliArgs.includes("--verbose") || cliArgs.includes("-verbose") || isVerboseLoggingEnabled();
if (verboseRequested) {
  process.env.GOATCITADEL_VERBOSE = "1";
}
setGoatcitadelTerminalTitle(process.env.GOATCITADEL_TERMINAL_TASK?.trim() || "Gateway Dev");

const gatewayHost = process.env.GATEWAY_HOST ?? "127.0.0.1";
const gatewayHealthHost = resolveGatewayHealthHost(gatewayHost);
const gatewayPort = Number(process.env.GATEWAY_PORT ?? 8787);
// Bundled Postgres crash recovery on Windows can legitimately take well over a
// minute after an interrupted shutdown, especially when the data directory is
// under active file indexing or antivirus scanning. Keep the dev supervisor
// patient enough to wait for recovery instead of restarting a gateway that is
// still making forward progress toward readiness.
const gatewayHealthTimeoutMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_HEALTH_TIMEOUT_MS, 180_000);
const warnUnauthNonLoopback = resolveWarnUnauthNonLoopback();
// Parse with readPositiveInt (not raw Number) so a non-numeric/empty/typo'd value falls back
// to the default instead of NaN. NaN is especially harmful for pollMs — setInterval(fn, NaN)
// coerces to ~0ms and spins a full recursive FS walk back-to-back, pinning a CPU core — and it
// also poisons the restart backoff math (Math.max(100, NaN) === NaN).
const pollMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_WATCH_POLL_MS, 1200);
const watchDebounceMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_WATCH_DEBOUNCE_MS, 750);
const restartWindowMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_RESTART_WINDOW_MS, 60_000);
const restartMaxFailures = readPositiveInt(process.env.GOATCITADEL_GATEWAY_RESTART_MAX_FAILURES, 5);
const restartBaseBackoffMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_RESTART_BASE_BACKOFF_MS, 1000);
const restartMaxBackoffMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_RESTART_MAX_BACKOFF_MS, 30_000);
const restartCircuitOpenMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_RESTART_CIRCUIT_MS, 60_000);
// POSIX stops the child by signalling its process group and giving it a grace period to
// exit before escalating to SIGKILL; Windows takes a synchronous taskkill instead. This is
// the longest await in a restart, so it is also the window a shutdown signal is most likely
// to land in — keep it tunable so tests can collapse it instead of racing a fixed 1.2s.
const stopGraceMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_STOP_GRACE_MS, 1200);
// The grace period is an upper bound: group liveness is polled so a clean exit returns at once.
const stopPollMs = 50;
const referenceBuildMode = resolveReferenceBuildMode(process.env.GOATCITADEL_GATEWAY_REFERENCE_BUILD);
const useWorkspaceTypeScriptGraph = shouldUseWorkspaceTypeScriptGraph();
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const configuredRoot = process.env.GOATCITADEL_ROOT_DIR?.trim();
const runtimeRoot = configuredRoot ? path.resolve(configuredRoot) : repoRoot;
const gatewayDir = path.join(repoRoot, "apps", "gateway");
const referenceSignatureCacheFile = path.join(
  gatewayDir,
  "node_modules",
  ".cache",
  "goatcitadel-dev",
  "ref-signature.json",
);
const healthHeartbeatMs = readPositiveInt(process.env.GOATCITADEL_GATEWAY_HEALTH_HEARTBEAT_MS, 5_000);
const log = createTerminalReporter({
  scope: "gateway-dev",
  verbose: verboseRequested,
});

const watchRoots = [
  path.join(gatewayDir, "src"),
  path.join(repoRoot, "packages", "contracts", "src"),
  path.join(repoRoot, "packages", "storage", "src"),
  path.join(repoRoot, "packages", "gateway-core", "src"),
  path.join(repoRoot, "packages", "policy-engine", "src"),
  path.join(repoRoot, "packages", "skills", "src"),
  path.join(repoRoot, "packages", "orchestration", "src"),
  path.join(repoRoot, "packages", "mesh-core", "src"),
];

let child: ChildProcess | null = null;
let shuttingDown = false;
let restarting = false;
let terminalStartupFailure = false;
let polling = false;
let lastSignature = "";
let lastSuccessfulReferenceBuildSignature: string | undefined =
  readReferenceSignatureCache(referenceSignatureCacheFile);
let restartTimer: NodeJS.Timeout | null = null;
let sourceChangeRestartTimer: NodeJS.Timeout | null = null;
let circuitOpenUntil = 0;
const failureTimestamps: number[] = [];

interface ChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

async function main(): Promise<void> {
  log.info(`watching gateway on http://${gatewayHealthHost}:${gatewayPort}/health`);
  if (verboseRequested) {
    log.debug("workspace roots loaded", {
      repoRoot,
      runtimeRoot,
      watchRoots,
      pollMs,
      watchDebounceMs,
      gatewayHealthTimeoutMs,
      referenceBuildMode,
    });
  } else {
    log.info(formatVerboseFlagHint());
  }
  assertGatewayBindIsSafeForDev(gatewayHost);
  log.info(
    `restart budget ${restartMaxFailures} failures / ${restartWindowMs}ms`,
    verboseRequested
      ? {
          restartBaseBackoffMs,
          restartMaxBackoffMs,
          restartCircuitOpenMs,
        }
      : undefined,
  );
  if (warnUnauthNonLoopback && shouldWarnUnauthNonLoopbackBind(gatewayHost, readSupervisorAuthConfig())) {
    log.warn("non-loopback bind without explicit auth env detected", {
      host: gatewayHost,
      suggestion: "Set GOATCITADEL_AUTH_TOKEN or GOATCITADEL_AUTH_MODE=basic for safer remote access.",
    });
  }

  process.on("SIGINT", () => {
    void shutdown("SIGINT").catch((error: unknown) => {
      log.error("gateway supervisor shutdown failed", {
        signal: "SIGINT",
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    });
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM").catch((error: unknown) => {
      log.error("gateway supervisor shutdown failed", {
        signal: "SIGTERM",
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
    });
  });

  lastSignature = await computeSignature();
  await restartGateway("initial start");

  setInterval(() => {
    void pollForChanges().catch((error: unknown) => {
      log.error("gateway source poll failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, pollMs).unref();
}

async function pollForChanges(): Promise<void> {
  if (polling || restarting || shuttingDown || terminalStartupFailure) {
    return;
  }
  polling = true;
  try {
    const next = await computeSignature();
    if (next !== lastSignature) {
      lastSignature = next;
      scheduleSourceChangeRestart();
    }
  } finally {
    polling = false;
  }
}

function scheduleSourceChangeRestart(): void {
  if (shuttingDown || terminalStartupFailure) {
    return;
  }
  if (sourceChangeRestartTimer) {
    clearTimeout(sourceChangeRestartTimer);
  }
  sourceChangeRestartTimer = setTimeout(() => {
    sourceChangeRestartTimer = null;
    restartGatewayInBackground("source/config change");
  }, watchDebounceMs);
}

async function restartGateway(reason: string): Promise<void> {
  if (restarting || shuttingDown || terminalStartupFailure) {
    return;
  }
  const now = Date.now();
  if (now < circuitOpenUntil) {
    const remaining = circuitOpenUntil - now;
    log.warn(`restart circuit open for ${remaining}ms`, { reason });
    scheduleRestartAfter(remaining, "circuit reopen");
    return;
  }
  restarting = true;
  try {
    clearRestartTimer();
    log.info(`restarting gateway (${reason})`);
    await stopChild("restart");
    await startChild();
  } finally {
    restarting = false;
  }
}

/**
 * `restartGateway` only checks the shutdown and terminal-failure flags on entry, but the
 * work it drives spans several awaits — most of all the 1.2s SIGTERM grace period inside
 * `stopChild` on POSIX, where Windows instead takes a synchronous taskkill. A Ctrl-C (or a
 * non-retryable startup exit) that lands inside one of those windows must not be overtaken
 * by a fresh spawn, or the supervisor starts a gateway it will never own and orphans it on
 * the port after exiting.
 */
function shouldAbandonStart(): boolean {
  return shuttingDown || terminalStartupFailure;
}

async function startChild(): Promise<void> {
  const startupStartedAt = Date.now();
  if (shouldAbandonStart()) {
    return;
  }
  if (await isPortOpen()) {
    log.error("gateway port already in use before spawn", {
      host: gatewayHealthHost,
      port: gatewayPort,
      advice: "Stop the existing listener on this port before running pnpm dev.",
    });
    const delay = registerFailureAndGetDelay("port_in_use_before_spawn");
    if (delay !== null) {
      scheduleRestartAfter(delay, "port in use");
    }
    return;
  }

  // isPortOpen() above is its own await boundary, so re-check before committing to the
  // reference build and the spawn that follows it.
  if (shouldAbandonStart()) {
    return;
  }

  if (!ensureGatewayProjectReferencesBuilt(lastSignature)) {
    return;
  }

  const { command, args } = buildGatewayStartCommand();
  const spawnStartedAt = Date.now();

  child = spawn(command, args, {
    cwd: gatewayDir,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      GOATCITADEL_ROOT_DIR: runtimeRoot,
      GOATCITADEL_VERBOSE: verboseRequested ? "1" : process.env.GOATCITADEL_VERBOSE,
      GATEWAY_HOST: gatewayHost,
      GATEWAY_PORT: String(gatewayPort),
      GOATCITADEL_GATEWAY_SUPERVISED: "1",
    },
    stdio: "inherit",
    detached: process.platform !== "win32",
  });

  const currentPid = child.pid;
  if (!currentPid) {
    throw new Error("failed to start gateway child process");
  }
  log.info(`gateway child spawned in ${Date.now() - spawnStartedAt}ms`, {
    pid: currentPid,
    spawnElapsedMs: Date.now() - spawnStartedAt,
    startupElapsedMs: Date.now() - startupStartedAt,
  });

  let startupExitInfo: ChildExitInfo | undefined;
  let startupPending = true;
  child.on("exit", (code, signal) => {
    startupExitInfo = { code, signal };
    if (child?.pid === currentPid) {
      child = null;
    }
    if (shuttingDown || restarting || startupPending) {
      return;
    }
    log.warn("gateway exited", {
      pid: currentPid,
      code: code ?? "null",
      signal: signal ?? "null",
    });
    handleUnexpectedGatewayExit(startupExitInfo, "process_exit", "process exit");
  });

  const healthStartedAt = Date.now();
  const healthResult = await waitForGatewayHealth(gatewayHealthTimeoutMs, {
    onLive: (liveElapsedMs) => {
      log.info(`gateway HTTP responding (/livez) after ${liveElapsedMs}ms — waiting for /health`, {
        pid: currentPid,
        liveElapsedMs,
      });
    },
    shouldStop: () => startupExitInfo !== undefined,
  });
  const healthElapsedMs = Date.now() - healthStartedAt;
  startupPending = false;
  if (healthResult === "healthy") {
    resetFailureBudget();
    log.success(`gateway online in ${Date.now() - startupStartedAt}ms`, {
      pid: currentPid,
      healthElapsedMs,
      startupElapsedMs: Date.now() - startupStartedAt,
    });
    return;
  }

  if (healthResult === "stopped") {
    log.warn("gateway exited before becoming healthy", {
      pid: currentPid,
      code: startupExitInfo?.code ?? "null",
      signal: startupExitInfo?.signal ?? "null",
      healthElapsedMs,
      startupElapsedMs: Date.now() - startupStartedAt,
      reason: "process_exit_before_health",
    });
    handleUnexpectedGatewayExit(startupExitInfo, "process_exit_before_health", "process exit before health");
    return;
  }

  log.warn("gateway did not become healthy in time", {
    pid: currentPid,
    timeoutMs: gatewayHealthTimeoutMs,
    healthElapsedMs,
    startupElapsedMs: Date.now() - startupStartedAt,
    reason: "health_timeout",
  });
  const delay = registerFailureAndGetDelay("health_timeout");
  if (delay !== null) {
    scheduleRestartAfter(delay, "health timeout");
  }
}

function handleUnexpectedGatewayExit(
  exitInfo: ChildExitInfo | undefined,
  failureReason: string,
  restartReason: string,
): void {
  if (exitInfo?.code === NON_RETRYABLE_STARTUP_EXIT_CODE) {
    terminalStartupFailure = true;
    clearRestartTimer();
    clearSourceChangeRestartTimer();
    log.error("gateway startup requires operator action; automatic restart disabled", {
      code: NON_RETRYABLE_STARTUP_EXIT_CODE,
      signal: exitInfo.signal ?? "null",
      reason: failureReason,
      advice: "Correct the startup configuration reported above, then run pnpm dev again.",
    });
    process.exitCode = NON_RETRYABLE_STARTUP_EXIT_CODE;
    return;
  }
  const delay = registerFailureAndGetDelay(failureReason);
  if (delay !== null) {
    scheduleRestartAfter(delay, restartReason);
  }
}

function ensureGatewayProjectReferencesBuilt(currentSignature: string): boolean {
  const decision = shouldBuildGatewayProjectReferences({
    mode: referenceBuildMode,
    currentSignature,
    lastSuccessfulSignature: lastSuccessfulReferenceBuildSignature,
  });
  if (!decision.build) {
    const message =
      referenceBuildMode === "skip"
        ? "skipping gateway project reference build"
        : "gateway project references already built for current source signature";
    log.info(message, { reason: decision.reason });
    return true;
  }

  const startedAt = Date.now();
  const spawnPlan = resolveReferenceBuildSpawn({
    gatewayDir,
    repoRoot,
    useWorkspaceGraph: useWorkspaceTypeScriptGraph,
    platform: process.platform,
  });
  log.info(`building gateway project references via ${spawnPlan.description}`, {
    reason: decision.reason,
  });
  const env = {
    ...inheritedSpawnEnv(),
    NODE_NO_WARNINGS: "1",
  };
  // stdio: inherit so the user sees tsc progress directly. Previously
  // the supervisor swallowed output via "pipe", which produced a long silent
  // gap during the project reference build and made boot feel hung.
  const result = spawnSync(spawnPlan.command, spawnPlan.args, {
    cwd: spawnPlan.cwd,
    env,
    shell: false,
    stdio: "inherit",
  });

  if ((result.status ?? 1) === 0) {
    lastSuccessfulReferenceBuildSignature = currentSignature;
    writeReferenceSignatureCache(referenceSignatureCacheFile, currentSignature);
    log.info(`gateway project references built in ${Date.now() - startedAt}ms`, {
      durationMs: Date.now() - startedAt,
      reason: decision.reason,
    });
    return true;
  }

  log.error("gateway project reference build failed", {
    durationMs: Date.now() - startedAt,
    status: result.status ?? "null",
    signal: result.signal ?? "null",
    description: spawnPlan.description,
  });
  const delay = registerFailureAndGetDelay("reference_build_failed");
  if (delay !== null) {
    scheduleRestartAfter(delay, "reference build failed");
  }
  return false;
}

function buildGatewayStartCommand(): { command: string; args: string[] } {
  return buildGatewayStartCommandForPlatform(process.platform, process.env.ComSpec);
}

async function stopChild(reason: string): Promise<void> {
  const running = child;
  if (!running?.pid) {
    return;
  }

  const pid = running.pid;
  log.info("stopping gateway", { pid, reason });

  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      const outcome = await terminateProcessGroup({
        pgid: pid,
        graceMs: stopGraceMs,
        pollMs: stopPollMs,
        signalLeader: (signal) => {
          running.kill(signal);
        },
      });
      if (outcome === "killed") {
        log.warn("gateway process group outlived the stop grace period; sent SIGKILL", {
          pid,
          graceMs: stopGraceMs,
        });
      }
    }
  } catch {
    // ignore kill failures; we still wait for port closure below.
  }

  child = null;
  const portClosed = await waitForPortClosed(10_000);
  if (!portClosed) {
    log.warn("gateway port did not release before timeout", {
      host: gatewayHost,
      port: gatewayPort,
    });
  }
}

async function waitForGatewayHealth(
  timeoutMs: number,
  options: { onLive?: (liveElapsedMs: number) => void; shouldStop?: () => boolean } = {},
): Promise<"healthy" | "timeout" | "stopped"> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let nextHeartbeatAt = startedAt + healthHeartbeatMs;
  let liveSeen = false;
  while (Date.now() < deadline) {
    if (options.shouldStop?.()) {
      return "stopped";
    }
    if (!liveSeen && (await isGatewayLive())) {
      liveSeen = true;
      options.onLive?.(Date.now() - startedAt);
    }
    if (options.shouldStop?.()) {
      return "stopped";
    }
    const healthy = await isGatewayHealthy();
    if (options.shouldStop?.()) {
      return "stopped";
    }
    if (healthy) {
      return "healthy";
    }
    if (options.shouldStop?.()) {
      return "stopped";
    }
    const now = Date.now();
    if (now >= nextHeartbeatAt) {
      const elapsedSec = Math.round((now - startedAt) / 1000);
      const remainingSec = Math.max(0, Math.round((deadline - now) / 1000));
      log.info(
        `still waiting for /health (${elapsedSec}s elapsed, ${remainingSec}s before timeout, livez=${liveSeen ? "ok" : "pending"})`,
        {
          host: gatewayHealthHost,
          port: gatewayPort,
        },
      );
      nextHeartbeatAt = now + healthHeartbeatMs;
    }
    await sleep(300);
  }
  return options.shouldStop?.() ? "stopped" : "timeout";
}

async function waitForPortClosed(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await isPortOpen();
    if (!open) {
      return true;
    }
    await sleep(250);
  }
  return false;
}

async function isGatewayHealthy(): Promise<boolean> {
  return await fetchOk("/health");
}

async function isGatewayLive(): Promise<boolean> {
  return await fetchOk("/livez");
}

async function fetchOk(probePath: string): Promise<boolean> {
  try {
    const response = await fetch(`http://${gatewayHealthHost}:${gatewayPort}${probePath}`, {
      signal: AbortSignal.timeout(1_500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function isPortOpen(): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: gatewayHealthHost, port: gatewayPort });
    let settled = false;

    const finish = (value: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };

    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}

async function computeSignature(): Promise<string> {
  const entries: string[] = [];
  for (const watchRoot of watchRoots) {
    await collectPathSignature(watchRoot, entries);
  }
  entries.sort();
  return entries.join("|");
}

async function collectPathSignature(targetPath: string, out: string[]): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(targetPath);
  } catch {
    return;
  }

  if (stat.isDirectory()) {
    const items = await fs.readdir(targetPath, { withFileTypes: true });
    for (const item of items) {
      if (shouldIgnoreWatchedEntryName(item.name)) {
        continue;
      }
      await collectPathSignature(path.join(targetPath, item.name), out);
    }
    return;
  }

  if (!isWatchableSourceFile(targetPath)) {
    return;
  }

  out.push(formatSignatureEntry(repoRoot, targetPath, stat.mtimeMs));
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  clearRestartTimer();
  clearSourceChangeRestartTimer();
  log.info("shutdown signal", { signal });
  await stopChild(signal);
  process.exitCode = 0;
}

function registerFailureAndGetDelay(reason: string): number | null {
  const now = Date.now();
  pruneFailures(now);
  failureTimestamps.push(now);
  const failures = failureTimestamps.length;
  const computedDelay = Math.min(
    restartMaxBackoffMs,
    Math.round(restartBaseBackoffMs * 2 ** Math.max(0, failures - 1)),
  );

  if (failures > restartMaxFailures) {
    circuitOpenUntil = now + restartCircuitOpenMs;
    log.error("restart budget exceeded", {
      failures,
      restartMaxFailures,
      reason,
      restartCircuitOpenMs,
    });
    return restartCircuitOpenMs;
  }

  return computedDelay;
}

function scheduleRestartAfter(delayMs: number, reason: string): void {
  if (shuttingDown || terminalStartupFailure || restartTimer) {
    return;
  }
  const delay = Math.max(100, delayMs);
  log.info(`scheduling restart in ${delay}ms`, { reason });
  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartGatewayInBackground(reason);
  }, delay);
}

function restartGatewayInBackground(reason: string): void {
  void restartGateway(reason).catch((error: unknown) => {
    log.error("gateway restart failed", {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
    const delay = registerFailureAndGetDelay("restart_failure");
    if (delay !== null) {
      scheduleRestartAfter(delay, "restart failure");
    }
  });
}

function clearRestartTimer(): void {
  if (!restartTimer) {
    return;
  }
  clearTimeout(restartTimer);
  restartTimer = null;
}

function clearSourceChangeRestartTimer(): void {
  if (!sourceChangeRestartTimer) {
    return;
  }
  clearTimeout(sourceChangeRestartTimer);
  sourceChangeRestartTimer = null;
}

function pruneFailures(now = Date.now()): void {
  pruneFailureTimestamps(failureTimestamps, now, restartWindowMs);
}

function resetFailureBudget(): void {
  failureTimestamps.length = 0;
  circuitOpenUntil = 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertGatewayBindIsSafeForDev(host: string): void {
  if (
    isLoopbackHost(host) ||
    resolveAllowUnauthNetwork() ||
    !shouldWarnUnauthNonLoopbackBind(host, readSupervisorAuthConfig())
  ) {
    return;
  }
  throw new Error(
    `Unsafe gateway bind blocked for local dev: GATEWAY_HOST=${host}. ` +
      "Set GATEWAY_HOST=127.0.0.1 for local-only access, configure GOATCITADEL_AUTH_MODE with credentials, " +
      `or explicitly set ${INSECURE_LOCAL_ONLY_OVERRIDE_ENV}=true to override.`,
  );
}

function readSupervisorAuthConfig() {
  return {
    mode: (process.env.GOATCITADEL_AUTH_MODE?.trim().toLowerCase() ?? "none") as "none" | "token" | "basic",
    allowLoopbackBypass: true,
    token: {
      value: process.env.GOATCITADEL_AUTH_TOKEN?.trim(),
      queryParam: "access_token",
    },
    basic: {
      username: process.env.GOATCITADEL_AUTH_BASIC_USERNAME?.trim(),
      password: process.env.GOATCITADEL_AUTH_BASIC_PASSWORD?.trim(),
    },
  };
}

main().catch((error) => {
  log.fatal((error as Error).message, error);
  process.exitCode = 1;
});
