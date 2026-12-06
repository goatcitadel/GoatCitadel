import { LlmDispatchGuardRejectedError, type LlmDispatchGuard } from "./llm-dispatch-guard.js";

const COOLDOWN_MS = 120_000;
const PROBE_INTERVAL_MS = 30_000;

type Target = { providerId: string; model: string };
type ChatFallbackAttemptOutcome = "success" | "rate_limited" | "other";

export class ChatProviderFallbackCooldownSkip extends LlmDispatchGuardRejectedError {
  constructor() {
    super(new Error("The backup entered cooldown before dispatch."));
  }
}

interface Cooldown {
  blockedUntil: number;
  nextProbeAt: number;
  inFlight: boolean;
}

interface RuntimeCooldowns {
  targets: Map<string, Cooldown>;
  pruneAfter: number;
}

const cooldowns = new WeakMap<object, RuntimeCooldowns>();

function pruneDormantCooldowns(store: RuntimeCooldowns, now: number): void {
  if (now < store.pruneAfter) return;
  store.pruneAfter = now + PROBE_INTERVAL_MS;
  for (const [key, state] of store.targets) {
    if (!state.inFlight && now >= Math.max(state.blockedUntil, state.nextProbeAt) + COOLDOWN_MS) {
      store.targets.delete(key);
    }
  }
}

/** One recovery probe can hold a target at a time. Only actual dispatch starts its interval. */
export function reserveChatProviderFallbackAttempt(runtime: object, sessionId: string, target: Target) {
  const now = Date.now();
  const store = cooldowns.get(runtime);
  if (store) pruneDormantCooldowns(store, now);
  const key = JSON.stringify([sessionId, target.providerId, target.model]);
  const probe = store?.targets.get(key);
  if (probe && (probe.inFlight || now < probe.blockedUntil || now < probe.nextProbeAt)) return undefined;
  if (probe) probe.inFlight = true;
  const blockedUntilAtReservation = probe?.blockedUntil;
  let dispatched = false;
  let settled = false;
  return {
    trackDispatch(guard: LlmDispatchGuard): LlmDispatchGuard {
      return async (input) => {
        await guard(input);
        const current = cooldowns.get(runtime)?.targets.get(key);
        if (current && (current !== probe || Date.now() < current.blockedUntil)) {
          throw new ChatProviderFallbackCooldownSkip();
        }
        dispatched = true;
        if (probe) probe.nextProbeAt = Date.now() + PROBE_INTERVAL_MS;
      };
    },
    settle(outcome: ChatFallbackAttemptOutcome): void {
      if (settled) return;
      settled = true;
      if (probe) probe.inFlight = false;
      if (!dispatched) return;

      if (outcome === "rate_limited") {
        const current = cooldowns.get(runtime) ?? { targets: new Map<string, Cooldown>(), pruneAfter: 0 };
        const blockedUntil = Date.now() + COOLDOWN_MS;
        const state = current.targets.get(key);
        if (state) state.blockedUntil = Math.max(state.blockedUntil, blockedUntil);
        else current.targets.set(key, { blockedUntil, nextProbeAt: 0, inFlight: false });
        cooldowns.set(runtime, current);
      } else if (outcome === "success" && probe && probe.blockedUntil === blockedUntilAtReservation) {
        store?.targets.delete(key);
      }
    },
  };
}
