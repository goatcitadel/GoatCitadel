import { spawn, type ChildProcess } from "node:child_process";

// NOTE: This is a self-contained replica of the kill-tree pattern in
// apps/gateway/src/services/process-tree-killer.ts. policy-engine cannot import
// from apps/gateway (that would be a circular dependency), so the minimal logic
// is duplicated here using only Node builtins. Keep the two in sync if the
// underlying platform behavior changes.

export interface ProcessTreeKillLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface TerminateProcessTreeOptions {
  child: ChildProcess;
  label: string;
  context?: Record<string, unknown>;
  logger?: ProcessTreeKillLogger;
  platform?: NodeJS.Platform;
  graceMs?: number;
  posixProcessGroup?: boolean;
}

const DEFAULT_GRACE_MS = 3000;

/**
 * Kills a spawned child process and its descendants. On Windows this shells out
 * to `taskkill /pid <pid> /T /F` (terminates the whole tree, including
 * SIGTERM-ignoring processes); on POSIX it sends SIGTERM then SIGKILL to the
 * process group when `posixProcessGroup` is set, falling back to the child only.
 */
export function terminateProcessTree(options: TerminateProcessTreeOptions): void {
  const pid = options.child.pid;
  if (typeof pid !== "number") {
    return;
  }

  const platform = options.platform ?? process.platform;
  if (options.child.exitCode !== null || options.child.signalCode !== null) {
    // The leader already exited, but descendants may still be running (and holding its
    // output pipes). A POSIX process group outlives its leader, so it can still be
    // signalled; `taskkill /T` cannot find the children of an exited pid.
    if (platform !== "win32" && options.posixProcessGroup) {
      terminateExitedLeaderGroup(options, pid);
    } else if (platform === "win32") {
      options.logger?.warn(`${options.label} process already exited; background descendants may still be running`, {
        ...options.context,
        pid,
      });
    }
    return;
  }

  if (platform === "win32") {
    terminateWindowsChildTree(options.child, options, pid);
    return;
  }

  sendPosixSignal(options.child, options, pid, "SIGTERM");
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_GRACE_MS);
  let killTimer: NodeJS.Timeout | undefined = setTimeout(() => {
    killTimer = undefined;
    if (options.child.exitCode === null && options.child.signalCode === null) {
      sendPosixSignal(options.child, options, pid, "SIGKILL");
    }
  }, graceMs);
  killTimer.unref?.();

  options.child.once("exit", () => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
  });
}

/**
 * Immediately and forcefully ends a still-running leader and its tree, without the
 * SIGTERM grace: SIGKILL to the process group when `posixProcessGroup` is set (else to
 * the child), and `taskkill /T /F` again on Windows. A no-op once the leader exited.
 */
export function forceTerminateProcessTree(options: TerminateProcessTreeOptions): void {
  const pid = options.child.pid;
  if (typeof pid !== "number" || options.child.exitCode !== null || options.child.signalCode !== null) {
    return;
  }
  if ((options.platform ?? process.platform) === "win32") {
    terminateWindowsChildTree(options.child, options, pid);
    return;
  }
  sendPosixSignal(options.child, options, pid, "SIGKILL");
}

function terminateExitedLeaderGroup(options: TerminateProcessTreeOptions, pid: number): void {
  // Returns false when the group is gone.
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      // ESRCH means no descendant is left in the group, which is the normal outcome.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        options.logger?.warn(`${options.label} signal failed`, {
          ...options.context,
          pid,
          signal,
          err: (error as Error).message,
        });
      }
      return false;
    }
  };
  if (!signalGroup("SIGTERM")) {
    // An empty group may be reused by an unrelated process later, so never escalate against it.
    return;
  }
  const killTimer = setTimeout(() => signalGroup("SIGKILL"), Math.max(0, options.graceMs ?? DEFAULT_GRACE_MS));
  killTimer.unref?.();
}

function sendPosixSignal(
  child: ChildProcess,
  options: TerminateProcessTreeOptions,
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    if (options.posixProcessGroup) {
      process.kill(-pid, signal);
      return;
    }
    child.kill(signal);
  } catch (error) {
    options.logger?.warn(`${options.label} signal failed`, {
      ...options.context,
      pid,
      signal,
      err: (error as Error).message,
    });
    if (options.posixProcessGroup) {
      try {
        child.kill(signal);
      } catch {
        // Best effort; the child may already be gone.
      }
    }
  }
}

function terminateWindowsChildTree(child: ChildProcess, options: TerminateProcessTreeOptions, pid: number): void {
  try {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    let fallbackUsed = false;
    const fallbackToChildKill = (message: string, context: Record<string, unknown>) => {
      if (fallbackUsed) {
        return;
      }
      fallbackUsed = true;
      options.logger?.warn(message, context);
      killChildBestEffort(child);
    };
    killer.on("error", (error) => {
      fallbackToChildKill(`${options.label} taskkill failed; falling back to child.kill`, {
        ...options.context,
        pid,
        err: error.message,
      });
    });
    killer.on("close", (code, signal) => {
      if ((typeof code === "number" && code !== 0) || signal) {
        fallbackToChildKill(
          `${options.label} taskkill exited before terminating process tree; falling back to child.kill`,
          {
            ...options.context,
            pid,
            exitCode: code,
            signal,
          },
        );
      }
    });
  } catch (error) {
    options.logger?.warn(`${options.label} taskkill could not be spawned; falling back to child.kill`, {
      ...options.context,
      pid,
      err: (error as Error).message,
    });
    killChildBestEffort(child);
  }
}

function killChildBestEffort(child: ChildProcess): void {
  try {
    child.kill();
  } catch {
    // Best effort; the child may already be gone.
  }
}
