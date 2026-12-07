import process from "node:process";
import { formatWithOptions } from "node:util";
import chalk from "chalk";
import type { FastifyBaseLogger } from "fastify";
import { SESSION_CONTROL_TOKEN_HEADER } from "@goatcitadel/contracts";
import { isSensitiveLogKey, redactSecretsInString } from "@goatcitadel/gateway-core";

type TerminalLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
type TerminalReporterOptions = {
  scope: string;
  verbose?: boolean;
  bindings?: Record<string, unknown>;
};
type LoggerBindings = Record<string, unknown>;
type LoggerChildOptions = { level?: string };
type TerminalReporter = Record<TerminalLevel | "success", (message: string, meta?: unknown) => void> & {
  verbose: boolean;
  child(childBindings?: LoggerBindings): TerminalReporter;
};

const levelWeight: Record<TerminalLevel | "silent", number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
};

const compactMetaKeys = new Set([
  "address",
  "authMode",
  "code",
  "durationMs",
  "elapsedMs",
  "error",
  "fallbackUsed",
  "healthElapsedMs",
  "host",
  "method",
  "overrideEnv",
  "path",
  "pid",
  "port",
  "reason",
  "reqId",
  "retryIndex",
  "responseTime",
  "route",
  "signal",
  "spawnElapsedMs",
  "startupElapsedMs",
  "status",
  "statusCode",
  "stderr",
  "stdout",
  "timeoutMs",
  "url",
]);

const REDACTED_LOG_VALUE = "[redacted]";

/**
 * Lowercased frozen session-control token header key. The terminal reporter
 * pins it explicitly (defense in depth alongside the shared `isSensitiveLogKey`
 * classifier) so the plaintext control secret can never reach the terminal sink
 * from request metadata or errors, even if the shared classifier is later
 * refactored.
 */
const SESSION_CONTROL_TOKEN_HEADER_KEY = SESSION_CONTROL_TOKEN_HEADER.toLowerCase();

function isTerminalSensitiveKey(key: string): boolean {
  return key.toLowerCase() === SESSION_CONTROL_TOKEN_HEADER_KEY || isSensitiveLogKey(key);
}

export function isVerboseLoggingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.GOATCITADEL_VERBOSE?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function setGoatcitadelTerminalTitle(task: string): void {
  if (!process.stdout.isTTY) {
    return;
  }
  const safeTask = task.trim() || "Runtime";
  process.stdout.write(`\u001b]0;GoatCitadel - ${safeTask}\u0007`);
}

export function formatVerboseFlagHint(): string {
  return chalk.dim("use --verbose for request traces and full startup detail");
}

export function createTerminalReporter(options: TerminalReporterOptions): TerminalReporter {
  const verbose = options.verbose ?? isVerboseLoggingEnabled();
  const bindings = sanitizeObject(options.bindings);

  return {
    verbose,
    trace(message: string, meta?: unknown) {
      if (verbose) {
        emitTerminalLine("trace", options.scope, message, meta, verbose, bindings);
      }
    },
    debug(message: string, meta?: unknown) {
      if (verbose) {
        emitTerminalLine("debug", options.scope, message, meta, verbose, bindings);
      }
    },
    info(message: string, meta?: unknown) {
      emitTerminalLine("info", options.scope, message, meta, verbose, bindings);
    },
    warn(message: string, meta?: unknown) {
      emitTerminalLine("warn", options.scope, message, meta, verbose, bindings);
    },
    error(message: string, meta?: unknown) {
      emitTerminalLine("error", options.scope, message, meta, verbose, bindings);
    },
    fatal(message: string, meta?: unknown) {
      emitTerminalLine("fatal", options.scope, message, meta, verbose, bindings);
    },
    success(message: string, meta?: unknown) {
      emitTerminalLine("info", options.scope, message, meta, verbose, bindings, "success");
    },
    child(childBindings?: Record<string, unknown>) {
      return createTerminalReporter({
        ...options,
        verbose,
        bindings: {
          ...bindings,
          ...sanitizeObject(childBindings),
        },
      });
    },
  };
}

export function createGatewayLogger(verbose = isVerboseLoggingEnabled()): FastifyBaseLogger {
  return new PrettyGatewayLogger(verbose);
}

class PrettyGatewayLogger implements FastifyBaseLogger {
  public level: TerminalLevel | "silent";

  public constructor(
    private readonly verbose: boolean,
    private readonly bindings: Record<string, unknown> = {},
    level: TerminalLevel | "silent" = verbose ? "debug" : "info",
  ) {
    this.level = level;
  }

  public child(bindings: LoggerBindings, options?: LoggerChildOptions): FastifyBaseLogger {
    const childLevel = isTerminalLogLevel(options?.level) ? options.level : this.level;
    return new PrettyGatewayLogger(
      this.verbose,
      {
        ...this.bindings,
        ...sanitizeObject(bindings as Record<string, unknown>),
      },
      childLevel,
    );
  }

  public trace = (...args: unknown[]) => {
    this.log("trace", args);
  };

  public debug = (...args: unknown[]) => {
    this.log("debug", args);
  };

  public info = (...args: unknown[]) => {
    this.log("info", args);
  };

  public warn = (...args: unknown[]) => {
    this.log("warn", args);
  };

  public error = (...args: unknown[]) => {
    this.log("error", args);
  };

  public fatal = (...args: unknown[]) => {
    this.log("fatal", args);
  };

  public silent = () => undefined;

  private log(level: TerminalLevel, args: unknown[]): void {
    if (levelWeight[level] < levelWeight[this.level]) {
      return;
    }
    const normalized = normalizeLogArgs(args);
    emitTerminalLine(level, "gateway", normalized.message, normalized.meta, this.verbose, this.bindings);
  }
}

function isTerminalLogLevel(value: unknown): value is TerminalLevel | "silent" {
  return typeof value === "string" && Object.hasOwn(levelWeight, value);
}

function emitTerminalLine(
  level: TerminalLevel,
  scope: string,
  message: string,
  meta: unknown,
  verbose: boolean,
  bindings: Record<string, unknown>,
  variant: "default" | "success" = "default",
): void {
  const timestamp = chalk.dim(
    new Date().toLocaleTimeString("en-US", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }),
  );
  const scopeLabel = chalk.cyan(scope);
  const levelLabel = formatLevelLabel(level, variant);
  const bindingLabel = formatBindingLabel(bindings);
  const baseMessage = redactSecretsInString(message.trim() || fallbackMessageForLevel(level));
  const allowDetail = verbose || level === "warn" || level === "error" || level === "fatal";
  const detail = allowDetail ? formatMetaDetail(meta, verbose, bindings, level, variant) : "";
  const line = [timestamp, levelLabel, scopeLabel, bindingLabel, baseMessage].filter(Boolean).join(" ");
  const output = colorizeTerminalLine(level, variant, detail ? `${line}\n${detail}` : line);

  if (level === "warn") {
    // eslint-disable-next-line no-console -- terminal reporter is the sink for gateway runtime logs.
    console.warn(output);
    return;
  }
  if (level === "error" || level === "fatal") {
    // eslint-disable-next-line no-console -- terminal reporter is the sink for gateway runtime logs.
    console.error(output);
    return;
  }
  // eslint-disable-next-line no-console -- terminal reporter is the sink for gateway runtime logs.
  console.log(output);
}

function formatLevelLabel(level: TerminalLevel, variant: "default" | "success"): string {
  if (variant === "success") {
    return chalk.green("OK");
  }
  switch (level) {
    case "trace":
      return chalk.gray("TRACE");
    case "debug":
      return chalk.magenta("DEBUG");
    case "info":
      return chalk.blue("INFO");
    case "warn":
      return chalk.yellow("WARN");
    case "error":
      return chalk.red("ERROR");
    case "fatal":
      return chalk.bgRed.white("FATAL");
  }
}

function formatBindingLabel(bindings: Record<string, unknown>): string {
  const reqId = asShortText(bindings.reqId);
  if (reqId) {
    return chalk.dim(`[${reqId}]`);
  }
  const route = asShortText(bindings.route);
  if (route) {
    return chalk.dim(route);
  }
  return "";
}

function formatMetaDetail(
  meta: unknown,
  verbose: boolean,
  bindings: Record<string, unknown>,
  level: TerminalLevel,
  variant: "default" | "success",
): string {
  const merged = mergeMeta(bindings, meta);
  if (!merged) {
    return "";
  }
  const normalized = verbose
    ? summarizeVerboseMeta(sanitizeUnknown(merged, true))
    : compactMeta(sanitizeUnknown(merged, false));
  if (!normalized || (typeof normalized === "object" && Object.keys(normalized).length === 0)) {
    return "";
  }
  return colorizeTerminalLine(level, variant, chalk.dim(JSON.stringify(normalized)));
}

function colorizeTerminalLine(level: TerminalLevel, variant: "default" | "success", value: string): string {
  if (variant === "success") {
    return chalk.green(value);
  }
  switch (level) {
    case "warn":
      return chalk.yellow(value);
    case "error":
      return chalk.red(value);
    case "fatal":
      return chalk.bgRed.white(value);
    default:
      return value;
  }
}

function mergeMeta(bindings: Record<string, unknown>, meta: unknown): Record<string, unknown> | undefined {
  const sanitizedMeta = sanitizeUnknown(meta, true);
  const sanitizedBindings = sanitizeObject(bindings);
  if (!sanitizedMeta && Object.keys(sanitizedBindings).length === 0) {
    return undefined;
  }
  if (typeof sanitizedMeta === "object" && sanitizedMeta && !Array.isArray(sanitizedMeta)) {
    return {
      ...sanitizedBindings,
      ...sanitizedMeta,
    };
  }
  return {
    ...sanitizedBindings,
    detail: sanitizedMeta,
  };
}

function compactMeta(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => compactMeta(entry)).filter((entry) => entry !== undefined);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (compactMetaKeys.has(key)) {
      result[key] = compactMeta(entry);
      continue;
    }
    if (key === "err" || key === "error") {
      result.error = compactMeta(entry);
      continue;
    }
    if (key === "req" && entry && typeof entry === "object") {
      const req = entry as Record<string, unknown>;
      Object.assign(
        result,
        compactMeta({
          reqId: req.id,
          method: req.method,
          url: requestUrlForLogging(req.url),
        }) as Record<string, unknown>,
      );
      continue;
    }
    if (key === "res" && entry && typeof entry === "object") {
      const res = entry as Record<string, unknown>;
      Object.assign(
        result,
        compactMeta({
          statusCode: res.statusCode,
        }) as Record<string, unknown>,
      );
      continue;
    }
    if (key === "context" && entry && typeof entry === "object") {
      const context = entry as Record<string, unknown>;
      Object.assign(
        result,
        compactMeta({
          error: context.error,
          reason: context.reason,
          retryIndex: context.retryIndex,
          fallbackUsed: context.fallbackUsed,
        }) as Record<string, unknown>,
      );
      continue;
    }
    if (key === "responseTime") {
      result.responseTime = entry;
    }
  }
  return result;
}

function summarizeVerboseMeta(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => summarizeVerboseMeta(entry));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "req" || key === "request") && entry && typeof entry === "object") {
      result[key] = summarizeRequestMeta(entry as Record<string, unknown>);
      continue;
    }
    if (key === "res" && entry && typeof entry === "object") {
      result.res = summarizeResponseMeta(entry as Record<string, unknown>);
      continue;
    }
    result[key] = summarizeVerboseMeta(entry);
  }
  return result;
}

function summarizeRequestMeta(request: Record<string, unknown>): Record<string, unknown> {
  const raw = request.raw && typeof request.raw === "object" ? (request.raw as Record<string, unknown>) : undefined;
  return dropUndefined({
    id: request.id,
    method: request.method ?? raw?.method,
    url: requestUrlForLogging(request.url ?? raw?.url),
    route: readNestedText(request.routeOptions, "url"),
    correlationId: request.correlationId,
    traceId: request.traceId,
    originSurface: request.originSurface,
    sessionId: request.requestSessionId,
    authActorId: request.authActorId,
    authActorSource: request.authActorSource,
    idempotencyKey: request.idempotencyKey,
  });
}

function requestUrlForLogging(url: unknown): unknown {
  if (typeof url !== "string") return url;
  const path = url.split("?", 1)[0] ?? url;
  // The webhook rejects credentials in the query, including percent-encoded names.
  return /^\/api\/v1\/triggers\/[^/]+\/fire\/?$/u.test(path) ? path : url;
}

function summarizeResponseMeta(response: Record<string, unknown>): Record<string, unknown> {
  const raw = response.raw && typeof response.raw === "object" ? (response.raw as Record<string, unknown>) : undefined;
  return dropUndefined({
    statusCode: response.statusCode ?? raw?.statusCode,
    statusMessage: response.statusMessage ?? raw?.statusMessage,
  });
}

function readNestedText(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  return asShortText((value as Record<string, unknown>)[key]);
}

function dropUndefined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function normalizeLogArgs(args: unknown[]): { message: string; meta?: unknown } {
  if (args.length === 0) {
    return { message: "" };
  }

  if (typeof args[0] === "string") {
    const interpolated = interpolateLogMessage(args[0], args.slice(1));
    if (interpolated !== undefined) {
      return { message: interpolated };
    }
    return {
      message: args[0],
      meta: args.length > 1 ? args[1] : undefined,
    };
  }

  if (typeof args[1] === "string") {
    return {
      message: interpolateLogMessage(args[1], args.slice(2)) ?? args[1],
      meta: args[0],
    };
  }

  if (args[0] instanceof Error) {
    return {
      message: args[0].message,
      meta: args[0],
    };
  }

  if (typeof args[0] === "object" && args[0] !== null) {
    const objectMessage = inferMessageFromMeta(args[0]);
    return {
      message: objectMessage,
      meta: args[0],
    };
  }

  return {
    message: String(args[0] ?? ""),
    meta: args.length > 1 ? args[1] : undefined,
  };
}

function interpolateLogMessage(message: string, values: unknown[]): string | undefined {
  const count = message.match(/%%|%[sdifjoOc]/g)?.filter((token) => token !== "%%").length ?? 0;
  if (count === 0 || values.length === 0) {
    return undefined;
  }
  return formatWithOptions(
    { customInspect: false, depth: 2 },
    message,
    ...values.slice(0, count).map((value) => sanitizeUnknown(value, false)),
  );
}

function inferMessageFromMeta(meta: unknown): string {
  if (meta instanceof Error) {
    return meta.message;
  }
  if (!meta || typeof meta !== "object") {
    return "";
  }
  const objectValue = meta as Record<string, unknown>;
  const direct = asShortText(objectValue.msg) ?? asShortText(objectValue.message);
  if (direct) {
    return direct;
  }
  const errValue = objectValue.err;
  if (errValue && typeof errValue === "object") {
    const errObject = errValue as Record<string, unknown>;
    const errMessage = asShortText(errObject.message);
    if (errMessage) {
      return errMessage;
    }
  }
  return "";
}

function fallbackMessageForLevel(level: TerminalLevel): string {
  return level === "info" ? "runtime event" : `${level} event`;
}

function sanitizeUnknown(value: unknown, verbose: boolean, seen = new WeakSet<object>()): unknown {
  if (value instanceof Error) {
    const code = "code" in value ? value.code : undefined;
    return {
      error: redactSecretsInString(value.message),
      code:
        typeof code === "string" || typeof code === "number" || typeof code === "bigint"
          ? sanitizeUnknown(code, verbose)
          : undefined,
      stack: verbose && value.stack ? redactSecretsInString(value.stack) : undefined,
    };
  }
  if (typeof value === "string") {
    return redactSecretsInString(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const normalized = value.map((entry) => sanitizeUnknown(entry, verbose, seen));
    seen.delete(value);
    return normalized;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "function") {
      continue;
    }
    if (isTerminalSensitiveKey(key)) {
      result[key] = REDACTED_LOG_VALUE;
      continue;
    }
    const normalized = sanitizeUnknown(entry, verbose, seen);
    if (normalized !== undefined) {
      result[key] = normalized;
    }
  }
  seen.delete(value);
  return result;
}

function sanitizeObject(value: unknown): Record<string, unknown> {
  const normalized = sanitizeUnknown(value, false);
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return {};
  }
  return normalized as Record<string, unknown>;
}

function asShortText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}
