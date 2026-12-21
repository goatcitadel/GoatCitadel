import { useCallback, useEffect, useId, useRef, useState, type PointerEvent } from "react";
import {
  fetchBrowserErrandRemoteScreen,
  handBackBrowserErrand,
  readBrowserErrandPointerRefusal,
  sendBrowserErrandPointer,
  type BrowserErrandPointerInput,
} from "@goatcitadel/mission-control-shared/api/browser-errand-remote";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { Button } from "../../ui/Button";

/** How often the page image refreshes while nothing is pressed, and while a press is held. */
const SCREEN_IDLE_MS = 500;
const SCREEN_PRESSED_MS = 250;
/** While pressed, a move goes out at least this often so the Gateway knows the finger is still down. */
const HOLD_HEARTBEAT_MS = 800;
/** Moves while pressed go out no more often than this. */
const MOVE_THROTTLE_MS = 100;
/** The Gateway lets go of a remote press after this long; shown so the limit is never a surprise. */
export const REMOTE_HOLD_LIMIT_SECONDS = 20;
/** A press shorter than this reads as a tap. */
const TAP_MAX_MS = 400;

type Point = { x: number; y: number };

/** Where a pointer event lands on the page, in the page's own pixels, from where it lands on the scaled image. */
/** A fresh random id for one press, so another device's press, or a later one here, is never mistaken for it. */
function newGestureId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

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

const seconds = (ms: number) => (ms / 1_000).toFixed(1);

/**
 * While an errand is paused on a bot check: its page, live, with your own finger or mouse relayed to it (tap, drag, or
 * press and hold for as long as you hold), and Hand back. Nothing presses on its own; the Gateway lets go of a press
 * after 20 s or when this device goes quiet.
 */
export function ChatBrowserErrandRemotePanel(props: {
  errandId: string;
  onClose(): void;
  /** The pause ended (handed back here or elsewhere, or stopped): the card's status read takes it from there. */
  onPauseEnded(): void;
}) {
  const { errandId, onClose, onPauseEnded } = props;
  const hintId = useId();
  const [imageUrl, setImageUrl] = useState<string>();
  const [screenError, setScreenError] = useState<string>();
  const [inputError, setInputError] = useState<string>();
  const [pressedSince, setPressedSince] = useState<number>();
  const [heldNowMs, setHeldNowMs] = useState(0);
  const [lastHeldMs, setLastHeldMs] = useState<number>();
  /** The errand's side let go of the press first (its time cap, a lost connection, or a refused press). */
  const [letGoThere, setLetGoThere] = useState(false);
  const [handingBack, setHandingBack] = useState(false);
  /** Where the held press is, as a share of the image, for the ring under the finger. */
  const [ringAt, setRingAt] = useState<{ left: number; top: number }>();
  const imageRef = useRef<HTMLImageElement>(null);
  const pressed = useRef(false);
  /** The finger that started the press; other fingers on the page neither move nor release it. */
  const activePointer = useRef<number | undefined>(undefined);
  /** Counts presses, so a step queued for one press never acts on the next. */
  const gesture = useRef(0);
  /** The Gateway's id for the current press: only this press, from this device, can drag or let go of it. */
  const gestureId = useRef(newGestureId());
  /** The page revision the shown image is of; a press names it so it lands only on that page. */
  const shownPage = useRef<number | undefined>(undefined);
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
  const ended = useRef(onPauseEnded);
  ended.current = onPauseEnded;

  // The live page: one read at a time, faster while a press is held. Stops when the pause ends or the panel closes.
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
        shownPage.current = screen.page;
        const next = URL.createObjectURL(screen.image);
        if (currentUrl) URL.revokeObjectURL(currentUrl);
        currentUrl = next;
        setImageUrl(next);
        setScreenError(undefined);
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
        try {
          const result = await sendBrowserErrandPointer(errandId, next);
          setInputError(undefined);
          return result;
        } catch (error) {
          const refusal = readBrowserErrandPointerRefusal(error);
          // The press this step belonged to is over on the errand's side (or never began there): end it here too, and
          // never press again on its own.
          const pressEnded =
            next.type === "down" ||
            (next.type === "move" &&
              (refusal === "not_pressed" || refusal === "not_yours" || refusal === "page_changed"));
          if (pressEnded && gesture.current === forGesture && pressed.current) {
            endLocally();
            setLetGoThere(refusal === "not_pressed");
          }
          if (refusal === "not_pressed" && next.type === "move") {
            setInputError(undefined);
          } else if (refusal !== "not_pressed" || next.type !== "up") {
            // A release refused because nothing is pressed keeps the error that explains why (a refused press).
            setInputError(describeApiError(error).summary);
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
  useEffect(
    () => () => {
      if (pressed.current) {
        pressed.current = false;
        activePointer.current = undefined;
        pendingMove.current = undefined;
        void send({ type: "up", ...lastPoint.current, gesture: gestureId.current });
      }
    },
    [send],
  );

  const pointAt = (event: PointerEvent<HTMLElement>): Point | undefined => {
    const image = imageRef.current;
    if (!image || !image.naturalWidth) return undefined;
    const box = image.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) {
      setRingAt({ left: (event.clientX - box.left) / box.width, top: (event.clientY - box.top) / box.height });
    }
    return toPagePoint(event, image.getBoundingClientRect(), {
      width: image.naturalWidth,
      height: image.naturalHeight,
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
    gesture.current += 1;
    gestureId.current = newGestureId();
    pressed.current = true;
    activePointer.current = event.pointerId;
    lastPoint.current = point;
    lastMoveAt.current = Date.now();
    setLastHeldMs(undefined);
    setLetGoThere(false);
    setHeldNowMs(0);
    setPressedSince(Date.now());
    // Aimed at the page in the image: if the page has changed since, the Gateway refuses it rather than press elsewhere.
    void send({ type: "down", ...point, gesture: gestureId.current, page: shownPage.current });
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pressed.current || event.pointerId !== activePointer.current) return;
    const point = pointAt(event);
    if (!point) return;
    lastPoint.current = point;
    const now = Date.now();
    if (now - lastMoveAt.current < MOVE_THROTTLE_MS) return;
    lastMoveAt.current = now;
    sendMove(point);
  };

  const release = (event: PointerEvent<HTMLDivElement>) => {
    if (!pressed.current || event.pointerId !== activePointer.current) return;
    pressed.current = false;
    activePointer.current = undefined;
    pendingMove.current = undefined;
    const point = pointAt(event) ?? lastPoint.current;
    const since = pressedSince;
    setPressedSince(undefined);
    void send({ type: "up", ...point, gesture: gestureId.current }).then((result) => {
      // Only an accepted release reads as a tap or a hold; a failed one leaves its error showing instead.
      if (result?.status !== "accepted") return;
      setLastHeldMs(result.heldMs ?? (since === undefined ? undefined : Date.now() - since));
    });
  };

  const handBack = async () => {
    setHandingBack(true);
    try {
      await queue.current;
      await handBackBrowserErrand(errandId);
      ended.current();
    } catch (error) {
      setInputError(describeApiError(error).summary);
    } finally {
      setHandingBack(false);
    }
  };

  const holding = pressedSince !== undefined;
  const status = holding
    ? `Holding · ${seconds(heldNowMs)} s`
    : letGoThere
      ? "The errand let go of your press. Press again if the check needs it."
      : lastHeldMs !== undefined
        ? lastHeldMs < TAP_MAX_MS
          ? "You tapped the page"
          : `You pressed and held for ${seconds(lastHeldMs)} s`
        : "Tap, drag, or press and hold on the page";

  return (
    <div className="mt-3" data-testid="errand-remote-panel">
      <div
        className="relative select-none overflow-hidden rounded-md border border-line-control bg-sunken [-webkit-touch-callout:none] [touch-action:none]"
        aria-describedby={hintId}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={release}
        onPointerCancel={release}
        onContextMenu={(event) => event.preventDefault()}
      >
        {imageUrl ? (
          <img
            ref={imageRef}
            src={imageUrl}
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
        {pressedSince !== undefined && ringAt ? (
          <span
            aria-hidden="true"
            data-testid="errand-remote-ring"
            className="pointer-events-none absolute size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-accent"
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
      {screenError || inputError ? (
        <p className="mt-1.5 text-xs text-status-failed">{inputError ?? screenError}</p>
      ) : null}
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

/**
 * The errand card's remote hand-over while it is paused on a bot check: the "Clear it here" button, then the panel.
 * `onOpenChange` tells the card when the panel stands in for its picture.
 */
export function ChatBrowserErrandRemote(props: {
  errandId: string;
  onOpenChange(open: boolean): void;
  onPauseEnded(): void;
}) {
  const { errandId, onOpenChange, onPauseEnded } = props;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    onOpenChange(open);
  }, [open, onOpenChange]);
  // Unmounting ends the pause's panel, so the card shows its picture again.
  useEffect(() => () => onOpenChange(false), [onOpenChange]);
  if (!open) {
    return (
      <div className="mt-2.5">
        <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
          Clear it here
        </Button>
      </div>
    );
  }
  return (
    <ChatBrowserErrandRemotePanel
      errandId={errandId}
      onClose={() => setOpen(false)}
      onPauseEnded={() => {
        setOpen(false);
        onPauseEnded();
      }}
    />
  );
}
