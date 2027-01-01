/**
 * API barrel.
 *
 * Re-exports everything from the monolithic `client.ts` so that the rest
 * of the app can progressively migrate to domain-scoped imports:
 *
 *   import { fetchChatSessions } from "@/api";          // barrel
 *   import { fetchChatSessions } from "@/api/chat";     // domain slice
 *
 * Future passes will move bodies out of `client.ts` into the domain
 * files (chat.ts, approvals.ts, durable.ts, ...) while this barrel
 * keeps every existing import site working.
 */

export * from "./client.js";
export * from "./browser-sessions.js";
export * from "./review-readiness.js";
export * from "./trust.js";
export * from "./journey.js";
export * from "./session-control.js";
export * from "./session-control-operator.js";
export * from "./ops-quality.js";
export * from "./local-ai.js";
export * from "./agent-activity.js";
export * from "./agent-tests.js";
export * from "./model-comparisons.js";
export * from "./personal-ops.js";
export * from "./ops-saved-boards.js";
export * from "./work-passport.js";
export * from "./engineering-learnings.js";
export * from "./hooks.js";
export * from "./assistant-readiness.js";
export * from "./follow-through.js";
export * from "./chat-learning.js";
export * from "./chat-goal-runs.js";
export * from "./chat-continuation.js";
