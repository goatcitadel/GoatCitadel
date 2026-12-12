export const COMPUTER_SCREEN = { width: 1280, height: 800 } as const;

export type ComputerMouseButton = "left" | "right" | "middle";

export interface ComputerPoint {
  x: number;
  y: number;
}

export type ComputerAction =
  | { type: "click"; x: number; y: number; button: ComputerMouseButton }
  | { type: "double_click"; x: number; y: number }
  | { type: "move"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; scrollX: number; scrollY: number }
  | { type: "type"; text: string }
  | { type: "keypress"; keys: string[] }
  | { type: "wait" }
  | { type: "drag"; path: ComputerPoint[] }
  | { type: "screenshot" }
  /** Opens a web address in the errand's own browser, the way typing it into the address bar would. Browser errands only. */
  | { type: "navigate"; url: string };

/** What the browser reports about the element an action would hit; read from DOM facts only. */
export interface ErrandTargetInfo {
  x: number;
  y: number;
  tagName: string;
  role: string;
  text: string;
  inputType?: string;
  autocomplete?: string;
  isPasswordLike: boolean;
  isOneTimeCode: boolean;
  /** The target is a cross-origin frame or an unreadable shadow host; only the host element is described. */
  isOpaque: boolean;
  formSubmitText?: string;
  /** The enclosing form's submit method, lower-cased: a submit control's formmethod, else the form's, else "get". */
  formMethod?: string;
  /** The enclosing form looks like a search (role="search", a search field, or a search-named field or action). */
  formLooksLikeSearch?: boolean;
  /** The element submits its form when activated (a submit button or a submit/image input). */
  isSubmitControl?: boolean;
  /** The element is editable rich text (contenteditable, including its descendants), such as a chat message box. */
  isContentEditable?: boolean;
  rect: { x: number; y: number; width: number; height: number };
  /**
   * The element's CDP backend node id, stable for the life of its document and out of page script's reach. Set for the
   * focused element, so a check can tell a different field with the same text, role and box apart.
   */
  backendNodeId?: number;
}

/** Model-facing key names to Playwright key names. Looked up by upper-cased name; other keys pass through. */
export const COMPUTER_KEY_ALIASES: Readonly<Record<string, string>> = {
  CTRL: "Control",
  CONTROL: "Control",
  ENTER: "Enter",
  RETURN: "Enter",
  ESC: "Escape",
  SHIFT: "Shift",
  ALT: "Alt",
  META: "Meta",
  CMD: "Meta",
  SPACE: " ",
  TAB: "Tab",
  BACKSPACE: "Backspace",
};

const MAX_TEXT_LENGTH = 4_000;
const MAX_KEYS = 8;
const MAX_DRAG_POINTS = 64;
const MAX_URL_LENGTH = 2_048;
const MAX_SCROLL = 10_000;

/** Playwright's named keys, so "arrowdown" and "PAGEDOWN" resolve to "ArrowDown" and "PageDown". */
const PLAYWRIGHT_NAMED_KEYS = [
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "CapsLock",
  "ContextMenu",
  "Pause",
  "NumLock",
  "ScrollLock",
  "PrintScreen",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
] as const;
const NAMED_KEYS_BY_LOWERCASE: ReadonlyMap<string, string> = new Map(
  PLAYWRIGHT_NAMED_KEYS.map((name) => [name.toLowerCase(), name]),
);

export function normalizeComputerKey(key: string): string {
  return COMPUTER_KEY_ALIASES[key.toUpperCase()] ?? NAMED_KEYS_BY_LOWERCASE.get(key.toLowerCase()) ?? key;
}

/**
 * Turns the model's raw action list into validated actions. The model fills every field of every action, so only the
 * fields relevant to each type are read. Invalid actions are dropped with an error naming their 1-based position.
 */
type ComputerScreen = { width: number; height: number };

export function normalizeComputerActions(
  raw: unknown,
  screen: ComputerScreen = COMPUTER_SCREEN,
): { actions: ComputerAction[]; errors: string[] } {
  const actions: ComputerAction[] = [];
  const errors: string[] = [];
  if (!Array.isArray(raw)) {
    return { actions, errors: ["Computer actions must be a list."] };
  }
  raw.forEach((entry: unknown, index) => {
    const label = `action ${index + 1}`;
    const result = normalizeOne(entry, label, screen);
    if (typeof result === "string") {
      errors.push(result);
    } else {
      actions.push(result);
    }
  });
  return { actions, errors };
}

function normalizeOne(entry: unknown, label: string, screen: ComputerScreen): ComputerAction | string {
  if (!entry || typeof entry !== "object") {
    return `${label} is not an object.`;
  }
  const record = entry as Record<string, unknown>;
  switch (record.type) {
    case "click": {
      const point = readPoint(record, label, screen);
      if (typeof point === "string") return point;
      const button = readButton(record.button);
      if (!button) return `${label} has an unsupported mouse button.`;
      return { type: "click", ...point, button };
    }
    case "double_click":
    case "move": {
      const point = readPoint(record, label, screen);
      if (typeof point === "string") return point;
      return { type: record.type, ...point };
    }
    case "scroll": {
      const point = readPoint(record, label, screen);
      if (typeof point === "string") return point;
      return {
        type: "scroll",
        ...point,
        scrollX: readScroll(record.scroll_x ?? record.scrollX),
        scrollY: readScroll(record.scroll_y ?? record.scrollY),
      };
    }
    case "type":
      if (typeof record.text !== "string") return `${label} has no text to type.`;
      if (record.text.length > MAX_TEXT_LENGTH) return `${label} types more than ${MAX_TEXT_LENGTH} characters.`;
      if (hasControlCharacter(record.text)) {
        return `${label} types a control character (such as a new line or tab); type plain text only and use a keypress action for Enter or Tab.`;
      }
      return { type: "type", text: record.text };
    case "keypress": {
      const keys = Array.isArray(record.keys) ? record.keys : [];
      if (!keys.every((key) => typeof key === "string" && key)) {
        return `${label} needs between 1 and ${MAX_KEYS} keys.`;
      }
      // Dispatch holds each entry with keyboard.down(), which rejects chord strings such as "Ctrl+Enter", so a chord
      // is split into its keys here. A trailing "+" is the plus key itself ("+", "Ctrl++"). Whitespace around a key is
      // trimmed, but a part that is only whitespace is the space key (" ", "Control+ ").
      const parts = (keys as string[]).flatMap((key) =>
        key.split(/\+(?!$)/).map((part) => part.trim() || (part ? " " : "")),
      );
      if (parts.length === 0 || parts.length > MAX_KEYS || parts.some((part) => !part)) {
        return `${label} needs between 1 and ${MAX_KEYS} keys.`;
      }
      // A key that still ends in "+" after the split ("Ctrl+", "a+b+") is a malformed chord; rejecting it here keeps
      // dispatch from pressing the earlier keys before Playwright refuses the last one.
      if (parts.some((part) => part.length > 1 && part.endsWith("+"))) {
        return `${label} has a malformed key combination; separate keys with "+" and use "+" alone for the plus key.`;
      }
      return { type: "keypress", keys: parts.map(normalizeComputerKey) };
    }
    case "wait":
      return { type: "wait" };
    case "screenshot":
      return { type: "screenshot" };
    case "navigate":
      return readNavigateUrl(record.url, label);
    case "drag": {
      const rawPath = Array.isArray(record.path) ? record.path : [];
      if (rawPath.length < 2 || rawPath.length > MAX_DRAG_POINTS) {
        return `${label} needs a drag path of 2 to ${MAX_DRAG_POINTS} points.`;
      }
      const path: ComputerPoint[] = [];
      for (const candidate of rawPath) {
        const point = readPoint((candidate ?? {}) as Record<string, unknown>, label, screen);
        if (typeof point === "string") return point;
        path.push(point);
      }
      return { type: "drag", path };
    }
    default:
      return `${label} has an unknown type.`;
  }
}

/**
 * Keyboard typing turns new lines into Enter and tabs into Tab, which would submit forms or move focus without the
 * ask-first and hand-over checks a keypress gets, so typed text must be free of control characters.
 */
function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function readPoint(record: Record<string, unknown>, label: string, screen: ComputerScreen): ComputerPoint | string {
  const { x, y } = record;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    return `${label} needs numeric x and y coordinates.`;
  }
  if (x < 0 || y < 0 || x > screen.width - 1 || y > screen.height - 1) {
    return `${label} is outside the ${screen.width}x${screen.height} screen.`;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

function readButton(value: unknown): ComputerMouseButton | undefined {
  if (value === undefined || value === null || value === "" || value === "left") return "left";
  if (value === "right") return "right";
  if (value === "middle" || value === "wheel") return "middle";
  return undefined;
}

function readScroll(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(-MAX_SCROLL, Math.min(MAX_SCROLL, Math.round(value)));
}

/** A web address to open: an absolute http(s) URL with no sign-in details in it. */
function readNavigateUrl(raw: unknown, label: string): ComputerAction | string {
  if (typeof raw !== "string" || !raw.trim()) return `${label} needs a url to open.`;
  if (raw.length > MAX_URL_LENGTH) return `${label} has a url longer than ${MAX_URL_LENGTH} characters.`;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return `${label} needs a full web address such as https://example.com.`;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return `${label} can open only http and https addresses.`;
  }
  if (url.username || url.password) {
    return `${label} must not carry a user name or password in the address.`;
  }
  return { type: "navigate", url: url.href };
}
