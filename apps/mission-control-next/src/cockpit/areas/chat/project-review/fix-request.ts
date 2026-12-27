import type { ReviewFindingRecord } from "@goatcitadel/contracts";
import { getGatewayCallerScope } from "@goatcitadel/mission-control-shared/api/access-scope";
import { gatewayLocalStorage } from "@goatcitadel/mission-control-shared/api/gateway-transport";
import { restoreFocusAfterClose } from "../../../ui/focus-return";
import { describePlace } from "./review-text";

const MAX_TITLE_CHARS = 120;
/** Long enough for Chat to load and to read the conversation. */
const MESSAGE_BOX_WAIT_MS = 10_000;

/** What the person sends to have a finding fixed. The model's words are named as a review's, not as the person's. */
export function describeFixRequest(finding: ReviewFindingRecord): string {
  const place = describePlace(finding);
  return [
    "Fix the problem below. A code review of this project's uncommitted changes reported it.",
    "First check that it is real in the code as it is now. If it isn't, tell me why and change nothing.",
    `Problem: ${finding.title}`,
    ...(finding.summary && finding.summary !== finding.title ? [finding.summary] : []),
    ...(place ? [`Where: ${place} at the time of the review`] : []),
    ...(finding.suggestedFix ? [`Suggested fix: ${finding.suggestedFix}`] : []),
  ].join("\n\n");
}

export function fixConversationTitle({ title }: ReviewFindingRecord): string {
  const full = `Fix: ${title}`;
  if (full.length <= MAX_TITLE_CHARS) return full;
  // The cut can fall inside a character that is stored as two.
  return `${full.slice(0, MAX_TITLE_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

/**
 * Saves a text as what was typed but not sent yet in a conversation, so that Chat opens with it. Returns false when it
 * saved nothing: words that are already there stay, and nothing is left for anyone but the `caller` who asked for it.
 */
export async function putInMessageBox(
  workspaceId: string,
  sessionId: string,
  text: string,
  caller = getGatewayCallerScope(),
): Promise<boolean> {
  // Only Chat needs its core, so the project page doesn't load it before the person asks for a fix.
  const { createDraftStorageKey } = await import("@goatcitadel/threaded-surface-core");
  // Chat keeps the text for whoever is signed in when it is saved, and that can be someone else by now.
  if (getGatewayCallerScope() !== caller) return false;
  const key = createDraftStorageKey(workspaceId, sessionId);
  if (gatewayLocalStorage().getItem(key)?.trim()) return false;
  gatewayLocalStorage().setItem(key, text);
  return true;
}

/**
 * Moves the keyboard to the conversation that opens, and on to its message box as soon as that is shown, unless the
 * person has moved it to something else by then. Chat stays in the document behind other pages, and doesn't read the
 * saved text again for the conversation that it still holds, so an empty box also gets the text that was just saved.
 */
export function openMessageBox(sessionId: string, saved?: string): void {
  restoreFocusAfterClose(null, null);
  const observer = new MutationObserver(() => {
    const box = document.querySelector<HTMLTextAreaElement>("#cockpit-chat-draft:not(:disabled)");
    // For a moment, Chat can still show the box of the conversation that was open before.
    if (!box || box.dataset.session !== sessionId) return;
    observer.disconnect();
    if (saved && !box.value.trim()) typeInto(box, saved);
    // Only a program puts the keyboard on the page's title or on the page as a whole.
    if (document.activeElement?.matches("body, main, h1")) box.focus();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["disabled", "data-session"] });
  setTimeout(() => observer.disconnect(), MESSAGE_BOX_WAIT_MS);
}

/** React notices a new value only when it is set past its own setter on the element. */
function typeInto(box: HTMLTextAreaElement, text: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, text);
  box.dispatchEvent(new Event("input", { bubbles: true }));
}
