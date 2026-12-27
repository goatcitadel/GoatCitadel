import type { LlmProviderOAuthProblem } from "@goatcitadel/contracts";

/**
 * The sentences that Settings, Chat and browser errands share for a ChatGPT sign-in that cannot be used. None of them
 * repeats what the keychain answered: that stays out of messages and logs.
 */
const CODEX_SIGN_IN_PROBLEMS: Readonly<Record<LlmProviderOAuthProblem["kind"], string>> = {
  no_keychain: "This computer has no keychain that GoatCitadel can use, so it cannot store a ChatGPT sign-in.",
  unreadable: "GoatCitadel could not read the ChatGPT sign-in from this computer's keychain. Try again in a moment.",
  unusable:
    "The ChatGPT sign-in stored on this computer can no longer be used. Reconnect ChatGPT in Settings > Models, or disconnect it there.",
};

export function codexSignInProblem(kind: LlmProviderOAuthProblem["kind"]): LlmProviderOAuthProblem {
  return { kind, message: CODEX_SIGN_IN_PROBLEMS[kind] };
}

/** The sign-in problem that a failure message reports, without what surrounds its sentence. */
export function findCodexSignInProblem(failureMessage: string): LlmProviderOAuthProblem | undefined {
  const kinds = Object.keys(CODEX_SIGN_IN_PROBLEMS) as LlmProviderOAuthProblem["kind"][];
  return kinds.map(codexSignInProblem).find(({ message }) => failureMessage.includes(message));
}
