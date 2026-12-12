import type { BrowserErrandScope, ComputerAction, ErrandTargetInfo } from "@goatcitadel/policy-engine";

export type { BrowserErrandScope };

/** Clicks a read-only errand skips by their label: they add, sign up or book rather than read. */
const READ_ONLY_WRITE_TEXT =
  /add to (cart|basket|bag|wish ?list|list)|\bsubmit\b|\bsign ?up\b|\bregister\b|\bbook now\b|\breserve\b|\brsvp\b|\bupload\b|\bvote\b/i;
const ENTER_KEYS = new Set(["enter", "return", "numpadenter"]);
const SPACE_KEYS = new Set([" ", "space", "spacebar"]);
const SUBMITTING_A_FORM = "Submitting a form";

/** The element's form would send something: it has a form, not a dialog one, and not a search (unless it posts). */
function submitsWritingForm(info: ErrandTargetInfo): boolean {
  if (info.formMethod === undefined || info.formMethod === "dialog") return false;
  return !(info.formLooksLikeSearch === true && info.formMethod !== "post");
}

/** Message boxes take Enter as a new line rather than a submit. */
function takesNewLines(info: ErrandTargetInfo): boolean {
  return info.tagName.toLowerCase() === "textarea" || info.isContentEditable === true;
}

/** Buttons and links act on Enter or Space; a text field's label says nothing about what Enter does. */
function isActivatable(info: ErrandTargetInfo): boolean {
  const tag = info.tagName.toLowerCase();
  return tag === "button" || tag === "a" || ["button", "link", "menuitem"].includes(info.role.toLowerCase());
}

function keyTokens(keys: readonly string[]): string[] {
  return keys
    .flatMap((key) => (key.length > 1 && key.includes("+") ? key.split("+").filter((part) => part !== "") : [key]))
    .map((token) => (token === " " ? token : token.trim().toLowerCase()));
}

/**
 * What a read-only errand must skip that the approval classifier lets through: submitting a form that isn't a search,
 * and clicks labelled as adding, signing up or booking. Judged from DOM facts only; undefined means the step may run.
 * Unreadable targets are not judged here: the classifier already asks about them, which a read-only errand skips.
 */
export function readOnlyWriteStep(
  action: ComputerAction,
  target: ErrandTargetInfo | null,
  focused: ErrandTargetInfo | null,
): string | undefined {
  if (action.type === "click" || action.type === "double_click") {
    if (!target) return undefined;
    if (READ_ONLY_WRITE_TEXT.test(target.text)) return `Clicking "${target.text}"`;
    return target.isSubmitControl === true && submitsWritingForm(target) ? SUBMITTING_A_FORM : undefined;
  }
  if (!focused) return undefined;
  if (action.type === "keypress" && isActivatable(focused) && READ_ONLY_WRITE_TEXT.test(focused.text)) {
    const tokens = keyTokens(action.keys);
    if (tokens.some((token) => ENTER_KEYS.has(token) || SPACE_KEYS.has(token)))
      return `Pressing a key on "${focused.text}"`;
  }
  if (!submitsWritingForm(focused)) return undefined;
  if (action.type === "keypress") {
    const tokens = keyTokens(action.keys);
    const enter = !takesNewLines(focused) && tokens.some((token) => ENTER_KEYS.has(token));
    const space = focused.isSubmitControl === true && tokens.some((token) => SPACE_KEYS.has(token));
    return enter || space ? SUBMITTING_A_FORM : undefined;
  }
  // Typed text cannot submit: normalizeComputerActions refuses new lines in it before any action runs.
  return undefined;
}

/** Added to a read-only errand's first message, so the model plans around what it may not do. */
export const ERRAND_READ_ONLY_NOTE =
  "This errand is read-only. Look things up and read pages only. Don't sign in, submit forms, send, post, buy, delete or change settings. GoatCitadel skips the steps it recognizes as these without asking the user, but it can miss some, so never attempt them.";

const READ_ONLY_CARRY_ON =
  "GoatCitadel skipped it without asking the user. Find the information another way, or finish with what you have.";

/** The model's result for a step a read-only errand skipped; `what` names it ("Click \"Buy now\"", "Signing in"). */
export function readOnlyRefusal(what: string): string {
  return `${what} is outside this read-only errand. ${READ_ONLY_CARRY_ON}`;
}

export const ERRAND_READ_ONLY_SIGN_IN_REFUSAL = readOnlyRefusal("Signing in");

export function isReadOnly(scope: BrowserErrandScope | undefined): boolean {
  return scope === "read_only";
}
