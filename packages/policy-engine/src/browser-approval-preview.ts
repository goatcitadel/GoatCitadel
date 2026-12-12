import { clampInt, redactSecretText } from "@goatcitadel/contracts";
import {
  isOfficialResearchSearchInvocation,
  resolveOfficialSearchProviders,
} from "./research-search-official-providers.js";
import {
  BROWSER_ERRAND_GOAL_MAX_CHARS,
  BROWSER_ERRAND_TOOL_NAME,
  browserErrandScopeOf,
  DESKTOP_ERRAND_GOAL_MAX_CHARS,
  DESKTOP_ERRAND_TOOL_NAME,
} from "./tool-registry.js";

const STATE_ACTIONS: Readonly<Record<string, string>> = {
  "browser.cookies.get": "Read cookies",
  "browser.cookies.set": "Set cookies",
  "browser.cookies.clear": "Clear cookies",
  "browser.storage.get": "Read browser storage",
  "browser.storage.set": "Set browser storage",
  "browser.storage.clear": "Clear browser storage",
  "browser.context.configure": "Configure the browser session",
};

const ERRAND_TARGETS: Readonly<Record<string, { target: string; maxChars: number; overLimit: "truncate" | "refuse" }>> =
  {
    [BROWSER_ERRAND_TOOL_NAME]: {
      target: "GoatCitadel's own browser window on this PC",
      maxChars: BROWSER_ERRAND_GOAL_MAX_CHARS,
      overLimit: "truncate",
    },
    [DESKTOP_ERRAND_TOOL_NAME]: {
      target: "The Windows app selected on this PC",
      maxChars: DESKTOP_ERRAND_GOAL_MAX_CHARS,
      overLimit: "refuse",
    },
  };

export function browserApprovalPreview(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? redactSecretText(value.trim(), { env: process.env }).value : undefined;
  const errand = Object.hasOwn(ERRAND_TARGETS, toolName) ? ERRAND_TARGETS[toolName] : undefined;
  if (errand) {
    // Starting an errand: the goal is the exact thing approved, normalized as the errand service will run it.
    const trimmed = typeof args.goal === "string" ? args.goal.trim() : "";
    // A desktop errand refuses an over-long goal, so there is nothing to approve; a browser errand runs its head.
    if (!trimmed || (errand.overLimit === "refuse" && trimmed.length > errand.maxChars)) return undefined;
    const cut = trimmed.length > errand.maxChars;
    const goal = text(trimmed.slice(0, errand.maxChars));
    if (!goal) return undefined;
    const readOnly = toolName === BROWSER_ERRAND_TOOL_NAME && browserErrandScopeOf(args) === "read_only";
    return {
      target: errand.target,
      input: goal,
      summary:
        (readOnly
          ? "Start this read-only errand. It only looks things up and reads pages: it skips steps that look like signing in, submitting a form, adding to a cart, sending, buying, deleting, or changing settings, without asking you. A step GoatCitadel doesn't recognize as one of these can still run without asking."
          : "Start this errand. It asks again before steps that look like spending money, sending, deleting, or changing account settings.") +
        (cut ? ` Only the first ${errand.maxChars} characters of the goal are used.` : ""),
    };
  }
  if (toolName === "browser.search") {
    const query = text(args.query);
    if (!query) return undefined;
    const official = isOfficialResearchSearchInvocation(args);
    const backend = official
      ? resolveOfficialSearchProviders(args).join(", ")
      : (text(args.backend) ?? "Configured web search");
    return {
      target: backend,
      input: query,
      optionsSummary: `Maximum results: ${clampInt(args.limit ?? args.maxResults, official && args.mode === "research" ? 10 : 5, 1, official ? 20 : 25)}`,
      ...(text(args.engine) ? { engineSummary: text(args.engine) } : {}),
      ...(official
        ? {
            modeSummary: args.mode === "research" ? "Research" : "Quick",
            freshnessSummary: text(args.freshness) ?? "Any time",
          }
        : {}),
      summary: "Send this query to web search and return matching results.",
    };
  }
  const action = STATE_ACTIONS[toolName];
  if (!action || !Object.hasOwn(STATE_ACTIONS, toolName)) return undefined;

  const details: string[] = [];
  const add = (label: string, value: unknown) => {
    const display = text(value);
    if (display) details.push(`${label}: ${display}`);
  };
  if (toolName.startsWith("browser.cookies.")) {
    const cookies = toolName === "browser.cookies.set" && Array.isArray(args.cookies) ? args.cookies : [args];
    for (const cookie of cookies) {
      if (!cookie || typeof cookie !== "object" || Array.isArray(cookie)) continue;
      const record = cookie as Record<string, unknown>;
      add("Cookie name", record.name);
      add("Domain", record.domain);
      add("URL", record.url);
      add("Path", record.path);
      if (toolName === "browser.cookies.set") {
        add("Same-site policy", record.sameSite);
        for (const key of ["expires", "secure", "httpOnly"]) {
          if (Object.hasOwn(record, key)) add(key, String(record[key]));
        }
      }
    }
  } else if (toolName.startsWith("browser.storage.")) {
    add("Origin", args.origin);
    add("Storage", args.storage ?? (toolName === "browser.storage.set" ? "local" : "both"));
    if (toolName !== "browser.storage.get") {
      if (
        toolName === "browser.storage.set" &&
        args.entries &&
        typeof args.entries === "object" &&
        !Array.isArray(args.entries)
      ) {
        for (const key of Object.keys(args.entries)) add("Entry", key);
      } else add("Entry", args.key);
    }
  } else {
    for (const key of ["locale", "timezoneId"]) {
      if (Object.hasOwn(args, key)) add(key === "locale" ? "Locale" : "Time zone", args[key] ?? "Clear");
    }
    if (args.reset === true || args.reset === "true" || args.reset === 1 || args.reset === "1")
      details.push("Reset browser session");
    for (const [key, label] of [
      ["geolocation", "Geolocation"],
      ["extraHTTPHeaders", "Request headers"],
      ["httpCredentials", "HTTP credentials"],
    ] as const) {
      if (Object.hasOwn(args, key)) details.push(`${label}: ${args[key] == null ? "Clear" : "Update"}`);
    }
  }
  const fallback = toolName.startsWith("browser.cookies.")
    ? "All cookies within the allowed scope"
    : "This conversation’s browser session";
  return {
    target: `${action} in this conversation’s browser session`,
    input: details.length ? details.join("\n") : fallback,
    summary: "Cookie, storage, and credential values are hidden. Existing session and host restrictions apply.",
  };
}
