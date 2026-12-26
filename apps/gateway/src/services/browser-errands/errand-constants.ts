/** The approval kind for one risky errand action; the errand's gate polls these records itself. */
export const ERRAND_APPROVAL_KIND = "browser.errand.action";
export const DESKTOP_ERRAND_APPROVAL_KIND = "desktop.errand.action";
/** True for an approval its own requester polls: nothing parks on it, so it gets no approval wait run and no wake. */
export function isSelfPolledApprovalKind(kind: string): boolean {
  return kind === ERRAND_APPROVAL_KIND || kind === DESKTOP_ERRAND_APPROVAL_KIND;
}
/** Desktop keeps the fixed limit. Browser research can earn another block at each checkpoint. */
export const ERRAND_INITIAL_STEPS = 60;
export const ERRAND_RESEARCH_STEP_BLOCK = 15;
export const ERRAND_RESEARCH_MAX_STEPS = 150;
export const ERRAND_MAX_ACTIVE_MS = 20 * 60_000;
export const ERRAND_APPROVAL_TTL_MS = 10 * 60_000;
/** How long a PC-started errand's approval waits in the window and Chat before it also goes to the phone and a channel. */
export const ERRAND_ESCALATE_AFTER_MS = 30_000;
/** Opens the message GoatCitadel sends in the user's name when they continue a research. It holds none of their words. */
export const RESEARCH_CONTINUATION = "Continue the public web research from browser errand ";
export const ERRAND_DEFAULT_PROVIDER_ID = "openai-codex";
export const ERRAND_DEFAULT_MODEL = "gpt-6.1-sol";
