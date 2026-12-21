import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import {
  describeBrowserErrandPointerRefusal,
  fetchBrowserErrandRemoteScreen,
  handBackBrowserErrand,
  readBrowserErrandPointerRefusal,
  sendBrowserErrandPointer,
  type BrowserErrandPointerInput,
} from "@goatcitadel/mission-control-shared/api/browser-errand-remote";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { Button } from "../../ui/Button";
import {
  decodeImage,
  describeRemoteStatus,
  KEYBOARD_POINTER,
  KEYBOARD_STEPS,
  newGestureId,
  stepKeyboardPoint,
  toPagePoint,
  type Point,
  type ShownScreen,
} from "./browser-errand-remote-input";

/** How often the page image refreshes while nothing is pressed, and while a press is held. */
const SCREEN_IDLE_MS = 500;
const SCREEN_PRESSED_MS = 250;
/** While pressed, a move goes out at least this often so the Gateway knows the finger is still down. */
const HOLD_HEARTBEAT_MS = 800;
/** Moves while pressed go out no more often than this. */
const MOVE_THROTTLE_MS = 100;
/** The Gateway lets go of a remote press after this long; shown so the limit is never a surprise. */
export const REMOTE_HOLD_LIMIT_SECONDS = 20;

/**
 * While an errand is paused on a bot check: its page, live, with your own finger or mouse relayed to it (tap, drag, or
 * press and hold for as long as you hold), and Hand back. The keyboard works too: the arrow keys move the pointer, and
 * Space or Enter presses for as long as it is held. Nothing presses on its own; the Gateway lets go of a press after 20 s
 * or when this device goes quiet.
 */
export function ChatBrowserErrandRemotePanel(props: {
  errandId: string;
  onClose(): void;
  /** The pause ended (handed back here or elsewhere, or stopped): the card's status read takes it from there. */
  onPauseEnded(): void;
}) {
  const { errandId, onClose, onPauseEnded } = props;
  const hintId = useId();
  /** The image on screen, with the pause and page revision it shows: they change together, never apart. */
  const [shown, setShown] = useState<ShownScreen>();
  const [screenError, setScreenError] = useState<string>();
  const [inputError, setInputError] = useState<string>();
  const [pressedSince, setPressedSince] = useState<number>();
  const [heldNowMs, setHeldNowMs] = useState(0);
  const [lastHeldMs, setLastHeldMs] = useState<number>();
  /** The errand's side let go of the press first (its time cap, a lost connection, or a refused press). */
  const [letGoThere, setLetGoThere] = useState(false);
  const [handingBack, setHandingBack] = useState(false);
  /** Where the pointer is, as a share of the image, for the ring under the finger or the keyboard's pointer. */
  const [ringAt, setRingAt] = useState<{ left: number; top: number }>();
  /** The page has keyboard focus: its pointer shows, ready to move with the arrow keys. */
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  const pressed = useRef(false);
  /** The finger (or the keyboard) that started the press; others on the page neither move nor release it. */
  const activePointer = useRef<number | undefined>(undefined);
  /** Counts presses, so a step queued for one press never acts on the next. */
  const gesture = useRef(0);
  /** The Gateway's id for the current press: only this press, from this device, can drag or let go of it. */
  const gestureId = useRef(newGestureId());
  /**
   * The pause and page revision of the image on screen, set as it is put on screen (before the browser paints it), so a
   * press is never aimed with one image's spot and another image's page.
   */
  const shownScreen = useRef<{ pause?: string; page?: number }>({});
  /** The keyboard's pointer, in the page's own pixels. */
  const keyboardPoint = useRef<Point | undefined>(undefined);
  /**
   * The newest move not sent yet, with the press it belongs to. A slow connection sends only the latest one, never a
   * backlog of stale moves.
   */
  const pendingMove = useRef<{ point: Point; gesture: number; id: string } | undefined>(undefined);
  /** The press whose move is waiting in the queue, if any. */
  const moveQueuedFor = useRef<number | undefined>(undefined);
  const lastPoint = useRef<Point>({ x: 0, y: 0 });
  const lastMoveAt = useRef(0);
  /** Pointer steps reach the Gateway one at a time, in order. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  /** False once the panel closes: a press still queued then is never sent, while releases still go. */
  // The error line below is an always-present live region, visually hidden but never display:none while empty, so a
  // refusal is announced while focus stays on the page; the held-time readout stays outside it.
  const open = useRef(true);
  const ended = useRef(onPauseEnded);
  ended.current = onPauseEnded;

  useLayoutEffect(() => {
    shownScreen.current = shown ? { pause: shown.pause, page: shown.page } : {};
  }, [shown]);

  // The live page: one read at a time, faster while a press is held. Stops when the pause ends or the panel closes.
  // Each image is decoded before it replaces the one on screen, so the old one (and its page) stays until then.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let currentUrl: string | undefined;
    const controller = new AbortController();
    const read = async () => {
      try {
        const screen = await fetchBrowserErrandRemoteScreen(errandId, controller.signal);
        if (cancelled) return;
        if (!screen) {
          ended.current();
          return;
        }
        const next = URL.createObjectURL(screen.image);
        const decoded = await decodeImage(next);
        if (cancelled || !decoded) {
          URL.revokeObjectURL(next);
        } else {
          if (currentUrl) URL.revokeObjectURL(currentUrl);
          currentUrl = next;
          setShown({ url: next, pause: screen.pause, page: screen.page });
          setScreenError(undefined);
        }
      } catch (error) {
        if (cancelled) return;
        setScreenError(describeApiError(error).summary);
      }
      if (!cancelled) timer = setTimeout(read, pressed.current ? SCREEN_PRESSED_MS : SCREEN_IDLE_MS);
    };
    void read();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer) clearTimeout(timer);
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [errandId]);

  /** Ends the press here without sending anything: the errand's side has already let go, or never pressed. */
  const endLocally = useCallback(() => {
    pressed.current = false;
    activePointer.current = undefined;
    pendingMove.current = undefined;
    setPressedSince(undefined);
  }, []);

  const send = useCallback(
    (input: BrowserErrandPointerInput, forGesture = gesture.current) => {
      const step = queue.current.then(async () => {
        if (!open.current && input.type !== "up") return undefined;
        let next = input;
        if (input.type === "move") {
          if (moveQueuedFor.current === forGesture) moveQueuedFor.current = undefined;
          const pending = pendingMove.current;
          // A release, or a newer press, since this move was queued makes it obsolete.
          if (!pending || pending.gesture !== forGesture || !pressed.current || gesture.current !== forGesture) {
            return undefined;
          }
          pendingMove.current = undefined;
          next = { type: "move", ...pending.point, gesture: pending.id };
        }
        // An answer for an earlier press never changes what this panel says about the current one.
        const current = () => gesture.current === forGesture;
        try {
          const result = await sendBrowserErrandPointer(errandId, next);
          if (current()) setInputError(undefined);
          return result;
        } catch (error) {
          const refusal = readBrowserErrandPointerRefusal(error);
          if (next.type === "down" && refusal === undefined) {
            // No answer, so the press may have landed: let go of it at once (release only, never a second press), so
            // the button is not left down until the Gateway's own safety release.
            await sendBrowserErrandPointer(errandId, { type: "up", x: next.x, y: next.y, gesture: next.gesture }).catch(
              () => undefined,
            );
          }
          // The press this step belonged to is over on the errand's side (or never began there): end it here too, and
          // never press again on its own.
          const pressEnded =
            next.type === "down" ||
            (next.type === "move" &&
              (refusal === "not_pressed" || refusal === "not_yours" || refusal === "page_changed"));
          if (pressEnded && current() && pressed.current) {
            endLocally();
            setLetGoThere(refusal === "not_pressed");
          }
          if (!current()) return undefined;
          if (refusal === "not_pressed" && next.type === "move") {
            setInputError(undefined);
          } else if (refusal !== "not_pressed" || next.type !== "up") {
            // A release refused because nothing is pressed keeps the error that explains why (a refused press).
            setInputError(describeBrowserErrandPointerRefusal(error) ?? describeApiError(error).summary);
          }
          return undefined;
        }
      });
      queue.current = step;
      return step;
    },
    [errandId, endLocally],
  );

  const sendMove = useCallback(
    (point: Point) => {
      const current = gesture.current;
      pendingMove.current = { point, gesture: current, id: gestureId.current };
      if (moveQueuedFor.current === current) return;
      moveQueuedFor.current = current;
      // One move per press waits in the queue at a time and reads that press's newest point when its turn comes.
      void send({ type: "move", ...point, gesture: gestureId.current }, current).catch(() => undefined);
    },
    [send],
  );

  // While pressed: the held-time readout, and a heartbeat so the Gateway keeps holding.
  useEffect(() => {
    if (pressedSince === undefined) return;
    const tick = setInterval(() => setHeldNowMs(Date.now() - pressedSince), 100);
    const heartbeat = setInterval(() => sendMove(lastPoint.current), HOLD_HEARTBEAT_MS);
    return () => {
      clearInterval(tick);
      clearInterval(heartbeat);
    };
  }, [pressedSince, sendMove]);

  // Closing the panel mid-press lets go at once instead of waiting for the Gateway's safety release.
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      if (pressed.current) {
        pressed.current = false;
        activePointer.current = undefined;
        pendingMove.current = undefined;
        void send({ type: "up", ...lastPoint.current, gesture: gestureId.current });
      }
    };
  }, [send]);

  /** The ring's place on the image for a point in the page's own pixels. */
  const showRingAt = (point: Point) => {
    const image = imageRef.current;
    if (!image?.naturalWidth || !image.naturalHeight) return;
    setRingAt({ left: point.x / image.naturalWidth, top: point.y / image.naturalHeight });
  };

  const pointAt = (event: PointerEvent<HTMLElement>): Point | undefined => {
    const image = imageRef.current;
    if (!image || !image.naturalWidth) return undefined;
    const point = toPagePoint(event, image.getBoundingClientRect(), {
      width: image.naturalWidth,
      height: image.naturalHeight,
    });
    showRingAt(point);
    return point;
  };

  /** Starts a press at a point on the page, from a finger, the mouse, or the keyboard. */
  const startPress = (point: Point, pointerId: number) => {
    gesture.current += 1;
    gestureId.current = newGestureId();
    pressed.current = true;
    activePointer.current = pointerId;
    lastPoint.current = point;
    lastMoveAt.current = Date.now();
    setLastHeldMs(undefined);
    setLetGoThere(false);
    setHeldNowMs(0);
    setPressedSince(Date.now());
    // Aimed at the pause and page in the image: if either has changed since, the Gateway refuses it rather than press
    // elsewhere.
    const { pause, page } = shownScreen.current;
    void send({ type: "down", ...point, gesture: gestureId.current, page, pause });
  };

  /** Moves the held press, at most every `MOVE_THROTTLE_MS`. */
  const movePress = (point: Point) => {
    lastPoint.current = point;
    const now = Date.now();
    if (now - lastMoveAt.current < MOVE_THROTTLE_MS) return;
    lastMoveAt.current = now;
    sendMove(point);
  };

  /** Lets go of the held press at a point; only an accepted release of this press reads as a tap or a hold. */
  const endPress = (point: Point) => {
    pressed.current = false;
    activePointer.current = undefined;
    pendingMove.current = undefined;
    const since = pressedSince;
    const forGesture = gesture.current;
    setPressedSince(undefined);
    void send({ type: "up", ...point, gesture: gestureId.current }, forGesture).then((result) => {
      if (result?.status !== "accepted" || gesture.current !== forGesture) return;
      setLastHeldMs(result.heldMs ?? (since === undefined ? undefined : Date.now() - since));
    });
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (pressed.current || event.button !== 0) return;
    const point = pointAt(event);
    if (!point) return;
    event.preventDefault();
    try {
      // Keeps a drag that leaves the image reporting here; without it the press still works inside the image.
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Intentionally ignored: a pointer the browser no longer tracks cannot be captured, and the press goes on.
    }
    startPress(point, event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pressed.current || event.pointerId !== activePointer.current) return;
    const point = pointAt(event);
    if (point) movePress(point);
  };

  const release = (event: PointerEvent<HTMLDivElement>) => {
    if (!pressed.current || event.pointerId !== activePointer.current) return;
    endPress(pointAt(event) ?? lastPoint.current);
  };

  /** The keyboard's pointer, starting in the middle of the page. */
  const readKeyboardPoint = (): Point | undefined => {
    const image = imageRef.current;
    if (!image?.naturalWidth || !image.naturalHeight) return undefined;
    keyboardPoint.current ??= { x: Math.round(image.naturalWidth / 2), y: Math.round(image.naturalHeight / 2) };
    return keyboardPoint.current;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const point = readKeyboardPoint();
    const image = imageRef.current;
    if (!point || !image) return;
    const step = KEYBOARD_STEPS[event.key];
    if (step) {
      event.preventDefault();
      if (pressed.current && activePointer.current !== KEYBOARD_POINTER) return;
      const next = stepKeyboardPoint(point, step, event.shiftKey, {
        width: image.naturalWidth,
        height: image.naturalHeight,
      });
      keyboardPoint.current = next;
      showRingAt(next);
      if (pressed.current) movePress(next);
      return;
    }
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (event.repeat || pressed.current) return;
      showRingAt(point);
      startPress(point, KEYBOARD_POINTER);
      return;
    }
    if (event.key === "Escape" && pressed.current && activePointer.current === KEYBOARD_POINTER) {
      event.preventDefault();
      endPress(point);
    }
  };

  const onKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (pressed.current && activePointer.current === KEYBOARD_POINTER)
      endPress(keyboardPoint.current ?? lastPoint.current);
  };

  const onBlur = () => {
    setKeyboardFocus(false);
    // Focus leaving the page lets go of a keyboard press, as lifting the key would.
    if (pressed.current && activePointer.current === KEYBOARD_POINTER)
      endPress(keyboardPoint.current ?? lastPoint.current);
  };

  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.matches(":focus-visible")) return;
    setKeyboardFocus(true);
    const point = readKeyboardPoint();
    if (point) showRingAt(point);
  };

  const handBack = async () => {
    const { pause } = shownScreen.current;
    if (!pause) {
      setInputError("Wait for the errand's page to show, then hand back.");
      return;
    }
    setHandingBack(true);
    try {
      await queue.current;
      await handBackBrowserErrand(errandId, pause);
      ended.current();
    } catch (error) {
      setInputError(describeApiError(error).summary);
    } finally {
      setHandingBack(false);
    }
  };

  const holding = pressedSince !== undefined;
  const status = describeRemoteStatus({ holding, heldNowMs, letGoThere, lastHeldMs, keyboardFocus });

  return (
    <div className="mt-3" data-testid="errand-remote-panel">
      <div
        role="application"
        aria-label="The errand's page. Arrow keys move the pointer; hold Space or Enter to press."
        tabIndex={shown ? 0 : -1}
        className="relative select-none overflow-hidden rounded-md border border-line-control bg-sunken focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [-webkit-touch-callout:none] [touch-action:none]"
        aria-describedby={hintId}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={release}
        onPointerCancel={release}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onFocus={onFocus}
        onBlur={onBlur}
        onContextMenu={(event) => event.preventDefault()}
      >
        {shown ? (
          <img
            ref={imageRef}
            src={shown.url}
            alt="Live view of the errand's page"
            draggable={false}
            className="block h-auto w-full"
          />
        ) : (
          // The errand's page is 1280 x 800, so the placeholder takes the image's shape and nothing jumps when it loads.
          <p className="flex items-center justify-center text-xs text-fg-muted" style={{ aspectRatio: "16 / 10" }}>
            Loading the errand's page…
          </p>
        )}
        {(holding || keyboardFocus) && ringAt ? (
          <span
            aria-hidden="true"
            data-testid="errand-remote-ring"
            className={`pointer-events-none absolute size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-accent${holding ? "" : " border-dashed"}`}
            style={{ left: `${ringAt.left * 100}%`, top: `${ringAt.top * 100}%` }}
          />
        ) : null}
      </div>
      <div className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-xs text-fg-muted">
        <span id={hintId} className={holding ? "text-accent" : undefined}>
          {status}
        </span>
        <span>{holding ? `Lets go at ${REMOTE_HOLD_LIMIT_SECONDS} s` : "Live"}</span>
      </div>
      <p aria-live="polite" className="mt-1.5 text-xs text-status-failed empty:sr-only">
        {inputError ?? screenError}
      </p>
      <div className="mt-2.5 flex flex-wrap justify-between gap-2">
        <Button size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button
          size="sm"
          variant={lastHeldMs !== undefined ? "primary" : "secondary"}
          loading={handingBack}
          loadingLabel="Handing back…"
          disabled={holding}
          onClick={() => void handBack()}
        >
          Hand back
        </Button>
      </div>
    </div>
  );
}
