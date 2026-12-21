/** The remote hand-over panel's pure helpers: page coordinates, gesture ids, keyboard steps and the status line. */

/** A press shorter than this reads as a tap. */
const TAP_MAX_MS = 400;

/** The keyboard's arrow-key steps, in the page's own pixels. */
const KEYBOARD_STEP = 10;
const KEYBOARD_STEP_LARGE = 50;
export const KEYBOARD_STEPS: Readonly<Record<string, Point>> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};
/** The press's pointer id when the keyboard holds it; real pointer ids are never negative. */
export const KEYBOARD_POINTER = -1;

export type Point = { x: number; y: number };
export type ShownScreen = { url: string; pause?: string; page?: number };

/** True once the image at `url` is decoded and can go on screen; false if it cannot be shown. */
export async function decodeImage(url: string): Promise<boolean> {
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    return true;
  } catch {
    return false;
  }
}

/** A fresh random id for one press, so another device's press, or a later one here, is never mistaken for it. */
export function newGestureId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Where a pointer event lands on the page, in the page's own pixels, from where it lands on the scaled image. */
export function toPagePoint(
  client: { clientX: number; clientY: number },
  box: { left: number; top: number; width: number; height: number },
  page: { width: number; height: number },
): Point {
  const scaleX = box.width > 0 ? page.width / box.width : 1;
  const scaleY = box.height > 0 ? page.height / box.height : 1;
  const clamp = (value: number, max: number) => Math.min(Math.max(Math.round(value), 0), Math.max(max - 1, 0));
  return {
    x: clamp((client.clientX - box.left) * scaleX, page.width),
    y: clamp((client.clientY - box.top) * scaleY, page.height),
  };
}

export const seconds = (ms: number) => (ms / 1_000).toFixed(1);

/** The keyboard's pointer moved one arrow-key step (larger with Shift), kept on the page. */
export function stepKeyboardPoint(
  point: Point,
  step: Point,
  large: boolean,
  page: { width: number; height: number },
): Point {
  const distance = large ? KEYBOARD_STEP_LARGE : KEYBOARD_STEP;
  const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max - 1);
  return { x: clamp(point.x + step.x * distance, page.width), y: clamp(point.y + step.y * distance, page.height) };
}

/** The line under the page: the press being held, how the last one went, or how to use the page. */
export function describeRemoteStatus(state: {
  holding: boolean;
  heldNowMs: number;
  letGoThere: boolean;
  lastHeldMs?: number;
  keyboardFocus: boolean;
}): string {
  if (state.holding) return `Holding · ${seconds(state.heldNowMs)} s`;
  if (state.letGoThere) return "The errand let go of your press. Press again if the check needs it.";
  if (state.lastHeldMs !== undefined) {
    return state.lastHeldMs < TAP_MAX_MS
      ? "You tapped the page"
      : `You pressed and held for ${seconds(state.lastHeldMs)} s`;
  }
  return state.keyboardFocus
    ? "Arrow keys move the pointer (Shift for bigger steps). Hold Space or Enter to press."
    : "Tap, drag, or press and hold on the page";
}
