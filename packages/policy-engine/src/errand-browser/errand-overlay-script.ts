/**
 * The errand overlay as it runs inside the page, in GoatCitadel's own isolated world ("goatcitadel-errand").
 *
 * The page's scripts share the DOM with this world but not its JavaScript globals, so they cannot see this code, the
 * overlay API it installs, or the CDP binding it reports through. The overlay draws into a closed shadow root on a
 * fixed, top-most host, so page script cannot read or restyle what is inside it, and a MutationObserver re-attaches
 * the host if the page removes it.
 *
 * `errandOverlayMain` is serialized with `Function.prototype.toString`, so it must stay self-contained: it may use only
 * its parameter and browser globals, never anything else from this module.
 */

export const ERRAND_OVERLAY_WORLD = "goatcitadel-errand";
export const ERRAND_OVERLAY_BINDING = "__gcErrandOverlayEvent";
export const ERRAND_OVERLAY_API = "__gcErrandOverlay";

/** User-facing labels and instructions shown in the browser overlay. */
export const ERRAND_OVERLAY_COPY = {
  banner: "GoatCitadel is using this browser",
  takeOver: "Take over",
  handBack: "Hand back",
  stop: "Stop",
  useChat: "Review and decide in GoatCitadel Chat.",
} as const;

const ERRAND_OVERLAY_CONSTANTS = {
  binding: ERRAND_OVERLAY_BINDING,
  api: ERRAND_OVERLAY_API,
  copy: ERRAND_OVERLAY_COPY,
  colors: {
    accent: "#5ce9ff",
    navy: "#0e1a27",
    text: "#e6f7fb",
    dim: "rgba(4, 10, 16, 0.58)",
  },
  zIndex: 2147483647,
  /** Input this soon after GoatCitadel's own automation input ends is still treated as automation's. */
  automationGraceMs: 150,
  /** The renderer flag recovers from a lost clear. The controller filters all events until its active dispatch ends. */
  automationExpiryMs: 2_000,
  /** Re-attaching the host is limited so a hostile page cannot ping-pong it forever; then it backs off. */
  reattach: { budget: 20, windowMs: 1_000, backoffMinMs: 250, backoffMaxMs: 2_000 },
  motion: {
    minMs: 220,
    maxMs: 400,
    msPerPx: 0.36,
    arcRatio: 0.12,
    arcMaxPx: 48,
    settleMs: 80,
    overshootMaxPx: 6,
    trailMs: 180,
    trailMaxDots: 24,
  },
} as const;

export type ErrandOverlayConstants = typeof ERRAND_OVERLAY_CONSTANTS;

interface Point {
  x: number;
  y: number;
}

interface Rect extends Point {
  width: number;
  height: number;
}

type OverlayEventPayload = { type: "take_over" | "hand_back" | "stop" };

interface OverlayState {
  mode: "hidden" | "driving" | "approval" | "taken_over" | "sign_in";
  bannerText?: string;
  cursor?: Point;
  requestId?: string;
  title?: string;
  body?: string;
  targetRect?: Rect;
}

function errandOverlayMain(c: ErrandOverlayConstants): void {
  if (window.top !== window) {
    return;
  }
  const scope = globalThis as unknown as Record<string, unknown>;
  if (scope[c.api]) {
    return;
  }
  const binding = scope[c.binding];
  const report = (payload: OverlayEventPayload): void => {
    if (typeof binding === "function") {
      (binding as (message: string) => void)(JSON.stringify(payload));
    }
  };

  // ---- DOM -------------------------------------------------------------------------------------------------------
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  // A site's style-src can reject both a <style> element and a host style attribute.
  // Keep the overlay's stylesheet and its visibility switch inside the closed shadow root.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      all: initial !important;
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      pointer-events: none !important;
      z-index: ${c.zIndex} !important;
      display: none !important;
    }
    * { box-sizing: border-box; }
    .layer { position: fixed; inset: 0; pointer-events: none; font: 500 13px/1.4 system-ui, "Segoe UI", sans-serif;
      color: ${c.colors.text}; }
    .spot { position: fixed; border-radius: 6px; outline: 2px solid ${c.colors.accent}; outline-offset: 2px;
      box-shadow: 0 0 0 200vmax ${c.colors.dim}; pointer-events: none; }
    .blocker { position: fixed; inset: 0; pointer-events: auto; background: transparent; }
    .cursor { position: fixed; left: 0; top: 0; padding: 2px 0 0 4px; pointer-events: none;
      font: 24px/1 "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5)); will-change: transform; }
    .cursor::before { content: ""; position: absolute; left: -3px; top: -3px; width: 6px; height: 6px;
      box-sizing: border-box; border: 1px solid ${c.colors.navy}; border-radius: 50%;
      background: ${c.colors.accent}; }
    .dot { position: fixed; left: 0; top: 0; width: 6px; height: 6px; margin: -3px 0 0 -3px; border-radius: 50%;
      background: ${c.colors.accent}; pointer-events: none; animation: fade ${c.motion.trailMs}ms linear forwards; }
    @keyframes fade { from { opacity: 0.55; } to { opacity: 0; } }
    .banner { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); display: flex; align-items: center;
      gap: 12px; padding: 8px 10px 8px 16px; border: 1px solid ${c.colors.accent}; border-radius: 10px;
      background: ${c.colors.navy}; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35); pointer-events: none;
      width: max-content; max-width: calc(100vw - 16px); flex-wrap: wrap; overflow-wrap: anywhere; }
    .banner .text { color: ${c.colors.accent}; }
    .card { position: fixed; width: min(320px, calc(100vw - 16px)); padding: 14px 16px; border: 1px solid ${c.colors.accent};
      border-radius: 12px; background: ${c.colors.navy}; box-shadow: 0 10px 32px rgba(0, 0, 0, 0.45);
      pointer-events: auto; display: flex; flex-direction: column; overflow: auto; overflow-wrap: anywhere; }
    .card .title { color: ${c.colors.accent}; font-size: 15px; font-weight: 600; margin: 0 0 6px; }
    .card .body { margin: 0 0 12px; white-space: pre-wrap; min-height: 0; overflow: auto; overscroll-behavior: contain; }
    .card .notice { margin: 10px 0 0; color: ${c.colors.accent}; }
    button { pointer-events: auto; font: inherit; border-radius: 8px; padding: 6px 12px; cursor: pointer;
      border: 1px solid ${c.colors.accent}; background: transparent; color: ${c.colors.accent}; }
    button:focus-visible, .card .body:focus-visible { outline: 2px solid ${c.colors.text}; outline-offset: 2px; }
    [hidden] { display: none !important; }
  `);
  root.adoptedStyleSheets = [sheet];
  const hostStyle = (sheet.cssRules[0] as CSSStyleRule).style;
  const layer = document.createElement("div");
  layer.className = "layer";
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) {
      element.textContent = text;
    }
    return element;
  };
  const spot = make("div", "spot");
  const blocker = make("div", "blocker");
  const trail = make("div", "trail");
  const cursor = make("div", "cursor");
  cursor.setAttribute("aria-hidden", "true");
  cursor.textContent = "🐐";

  const banner = make("div", "banner");
  banner.setAttribute("role", "status");
  const bannerText = make("span", "text");
  const takeOver = make("button", "", c.copy.takeOver);
  const handBack = make("button", "", c.copy.handBack);
  const stop = make("button", "", c.copy.stop);
  banner.append(bannerText, takeOver, handBack, stop);

  const card = make("div", "card");
  card.setAttribute("role", "dialog");
  const cardTitle = make("p", "title");
  const cardBody = make("p", "body");
  const cardNotice = make("p", "notice", c.copy.useChat);
  cardTitle.id = "errand-approval-title";
  cardBody.id = "errand-approval-description";
  cardBody.tabIndex = 0;
  cardNotice.id = "errand-approval-instruction";
  card.setAttribute("aria-labelledby", cardTitle.id);
  card.setAttribute("aria-describedby", `${cardBody.id} ${cardNotice.id}`);
  card.append(cardTitle, cardBody, cardNotice);

  layer.append(spot, blocker, trail, cursor, banner, card);
  root.append(layer);
  for (const button of [takeOver, handBack, stop]) {
    button.type = "button";
    button.addEventListener("mousedown", (event) => event.preventDefault());
  }
  // Escape also provides keyboard access to Stop.
  stop.tabIndex = -1;

  // ---- State -----------------------------------------------------------------------------------------------------
  let state: OverlayState = { mode: "hidden" };
  let renderedRevision = 0;
  let suspended = false;
  let pageFocus: HTMLElement | SVGElement | undefined;
  let approvalFocus: HTMLElement = cardBody;
  let cursorAt: Point | undefined;
  let cursorTarget: Point | undefined;
  let automation = false;
  let automationEndedAt = Number.NEGATIVE_INFINITY;
  let automationSetAt = Number.NEGATIVE_INFINITY;
  const inputBlocked = (): boolean =>
    suspended ||
    (automation && performance.now() - automationSetAt < c.automationExpiryMs) ||
    performance.now() - automationEndedAt < c.automationGraceMs;

  for (const element of [cardBody, stop]) {
    element.addEventListener("focus", () => {
      approvalFocus = element;
    });
  }

  const focusApproval = (reattached = false): void => {
    if (document.activeElement === host) return;
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (!reattached || (active && active !== document.body && active !== document.documentElement)) {
      pageFocus = active instanceof HTMLElement || active instanceof SVGElement ? active : undefined;
    }
    (reattached ? approvalFocus : cardBody).focus({ preventScroll: true });
  };

  const restorePageFocus = (): void => {
    const previous = pageFocus;
    pageFocus = undefined;
    if (document.activeElement !== host) return;
    if (previous?.isConnected) {
      previous.focus({ preventScroll: true });
    }
    if (document.activeElement === host && root.activeElement instanceof HTMLElement) {
      root.activeElement.blur();
    }
  };

  const applyHostStyle = (): void => {
    const display = suspended || state.mode === "hidden" ? "none" : "block";
    if (hostStyle.display !== display) hostStyle.setProperty("display", display, "important");
    for (const attribute of Array.from(host.attributes)) {
      host.removeAttribute(attribute.name);
    }
  };

  // ---- Re-attach when the page removes or restyles the host ------------------------------------------------------
  // A page observer that removes or restyles the host on every mutation would ping-pong with ours forever inside one
  // microtask checkpoint and wedge the renderer. Past the budget, reactions move to a timer and back off.
  let reactions: number[] = [];
  let backoffMs: number = c.reattach.backoffMinMs;
  let backoffTimer = 0;
  let lastReactionAt = Number.NEGATIVE_INFINITY;
  const throttled = (work: () => void) => (): void => {
    const now = performance.now();
    if (backoffTimer) return;
    if (now - lastReactionAt >= c.reattach.windowMs) backoffMs = c.reattach.backoffMinMs;
    lastReactionAt = now;
    reactions = reactions.filter((at) => now - at < c.reattach.windowMs);
    if (reactions.length < c.reattach.budget) {
      reactions.push(now);
      work();
      return;
    }
    if (!backoffTimer) {
      backoffTimer = window.setTimeout(() => {
        backoffTimer = 0;
        reactions = [];
        lastReactionAt = performance.now();
        work();
      }, backoffMs);
      backoffMs = Math.min(backoffMs * 2, c.reattach.backoffMaxMs);
    }
  };
  let observedRoot: Element | null = null;
  const ensureAttached = (): void => {
    let documentRoot = document.documentElement;
    if (!documentRoot && document.readyState !== "loading") {
      documentRoot = document.appendChild(document.createElement("html"));
    }
    if (!documentRoot) {
      return;
    }
    const reattached = host.parentNode !== documentRoot;
    if (reattached) {
      documentRoot.appendChild(host);
    }
    if (observedRoot !== documentRoot) {
      rootObserver.disconnect();
      observedRoot = documentRoot;
      rootObserver.observe(documentRoot, { childList: true });
    }
    applyHostStyle();
    if (reattached && !suspended && state.mode === "approval" && !card.hidden) {
      layoutApproval();
      focusApproval(true);
    }
  };
  const onMutation = throttled(() => ensureAttached());
  const rootObserver = new MutationObserver(onMutation);
  new MutationObserver(onMutation).observe(document, { childList: true });
  new MutationObserver(onMutation).observe(host, { attributes: true });
  ensureAttached();
  document.addEventListener("DOMContentLoaded", ensureAttached);

  const onControl = (element: HTMLElement, handler: (event: MouseEvent) => void): void => {
    element.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!event.isTrusted || inputBlocked()) {
        return;
      }
      handler(event);
    });
  };
  onControl(takeOver, () => report({ type: "take_over" }));
  onControl(handBack, () => report({ type: "hand_back" }));
  onControl(stop, () => report({ type: "stop" }));
  const onKey = (event: KeyboardEvent): void => {
    if (!event.isTrusted) return;
    if (event.type === "keydown" && event.key === "Escape" && state.mode !== "hidden" && !inputBlocked()) {
      report({ type: "stop" });
    }
    if (state.mode !== "approval") return;
    // Page handlers receive no approval keystrokes. Native scrolling and the Stop button still work inside the overlay.
    event.stopImmediatePropagation();
    if (event.key === "Tab" && !inputBlocked() && !card.hidden) {
      event.preventDefault();
      if (event.type === "keydown") {
        (root.activeElement === cardBody ? stop : cardBody).focus({ preventScroll: true });
      }
    } else if (event.key === "Escape" || !event.composedPath().includes(host)) {
      event.preventDefault();
    }
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keypress", onKey, true);
  window.addEventListener("keyup", onKey, true);

  // ---- Cursor motion ---------------------------------------------------------------------------------------------
  // A quadratic Bezier from the current point to the target, bowed by a small perpendicular arc, eased in and out,
  // then a brief damped spring along the travel direction so the cursor settles instead of stopping dead.
  let frame = 0;
  let fallback = 0;
  let lastDot = 0;
  const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const placeCursor = (point: Point): void => {
    cursorAt = point;
    // The cyan dot is centered on the cursor origin to mark the exact action point.
    cursor.style.transform = `translate(${point.x}px, ${point.y}px)`;
  };
  const dropDot = (point: Point, now: number): void => {
    if (now - lastDot < 16) {
      return;
    }
    lastDot = now;
    const dot = make("div", "dot");
    dot.style.transform = `translate(${point.x}px, ${point.y}px)`;
    trail.append(dot);
    while (trail.childElementCount > c.motion.trailMaxDots) {
      trail.firstElementChild?.remove();
    }
    setTimeout(() => dot.remove(), c.motion.trailMs + 20);
  };
  const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const moveCursor = (target: Point): void => {
    if (cursorTarget && cursorTarget.x === target.x && cursorTarget.y === target.y) {
      return;
    }
    cursorTarget = target;
    cancelAnimationFrame(frame);
    clearTimeout(fallback);
    const from = cursorAt;
    const dx = from ? target.x - from.x : 0;
    const dy = from ? target.y - from.y : 0;
    const distance = Math.hypot(dx, dy);
    if (!from || distance < 1 || reducedMotion()) {
      trail.replaceChildren();
      placeCursor(target);
      return;
    }
    const total = Math.min(c.motion.maxMs, Math.max(c.motion.minMs, c.motion.minMs + distance * c.motion.msPerPx));
    const settle = Math.min(c.motion.settleMs, total * 0.25);
    const glide = total - settle;
    const ux = dx / distance;
    const uy = dy / distance;
    const bow = Math.min(distance * c.motion.arcRatio, c.motion.arcMaxPx) * (dx >= 0 ? -1 : 1);
    const control = { x: from.x + dx / 2 - uy * bow, y: from.y + dy / 2 + ux * bow };
    const overshoot = Math.min(c.motion.overshootMaxPx, distance * 0.02);
    const started = performance.now();
    const step = (now: number): void => {
      const elapsed = now - started;
      if (elapsed < glide) {
        const t = easeInOut(elapsed / glide);
        const inverse = 1 - t;
        const point = {
          x: inverse * inverse * from.x + 2 * inverse * t * control.x + t * t * target.x,
          y: inverse * inverse * from.y + 2 * inverse * t * control.y + t * t * target.y,
        };
        placeCursor(point);
        dropDot(point, now);
        frame = requestAnimationFrame(step);
        return;
      }
      const u = Math.min(1, (elapsed - glide) / settle);
      const spring = overshoot * Math.exp(-5 * u) * Math.sin(3 * Math.PI * u);
      placeCursor({ x: target.x + ux * spring, y: target.y + uy * spring });
      if (u < 1) {
        frame = requestAnimationFrame(step);
      } else {
        placeCursor(target);
      }
    };
    frame = requestAnimationFrame(step);
    // Background windows throttle animation frames; never leave the cursor short of its target.
    fallback = window.setTimeout(() => {
      cancelAnimationFrame(frame);
      placeCursor(target);
    }, total + 120);
  };

  // ---- Layout ----------------------------------------------------------------------------------------------------
  const placeCard = (target: Rect, point: Point): void => {
    const gap = 16;
    const viewWidth = window.innerWidth;
    const viewHeight = window.innerHeight;
    const bannerBottom = banner.getBoundingClientRect().bottom + 8;
    const top = bannerBottom <= viewHeight / 2 ? bannerBottom : 8;
    card.style.maxHeight = `${Math.max(0, viewHeight - top - 8)}px`;
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    const clampY = (y: number) => Math.max(top, Math.min(y, viewHeight - height - 8));
    const clampX = (x: number) => Math.max(8, Math.min(x, viewWidth - width - 8));
    const candidates: Point[] = [
      { x: target.x + target.width + gap, y: clampY(point.y - 24) },
      { x: target.x - gap - width, y: clampY(point.y - 24) },
      { x: clampX(point.x - width / 2), y: target.y + target.height + gap },
      { x: clampX(point.x - width / 2), y: target.y - gap - height },
    ];
    const fits = (p: Point) => p.x >= 8 && p.y >= top && p.x + width <= viewWidth - 8 && p.y + height <= viewHeight - 8;
    const chosen = candidates.find(fits) ?? { x: clampX(point.x + gap), y: clampY(point.y + gap) };
    card.style.left = `${Math.round(chosen.x)}px`;
    card.style.top = `${Math.round(chosen.y)}px`;
  };

  function layoutApproval(): void {
    if (!suspended && state.mode === "approval" && !card.hidden && state.targetRect && state.cursor) {
      placeCard(state.targetRect, state.cursor);
    }
  }

  const render = ({ state: next, revision }: { state: OverlayState; revision: number }): void => {
    if (revision < renderedRevision) return;
    renderedRevision = revision;
    const previous = state;
    if (previous.mode === "approval" && next.mode !== "approval") restorePageFocus();
    state = next;
    applyHostStyle();
    if (next.mode === "hidden") {
      return;
    }
    bannerText.textContent = next.bannerText ?? c.copy.banner;
    takeOver.hidden = next.mode !== "driving";
    handBack.hidden = next.mode !== "taken_over" && next.mode !== "sign_in";
    const approval = next.mode === "approval";
    const showCard = approval && Boolean(next.requestId && next.targetRect && next.cursor);
    const cardWasHidden = card.hidden;
    spot.hidden = !showCard;
    blocker.hidden = !approval;
    card.hidden = !showCard;
    const showCursor = next.mode === "driving" || approval;
    cursor.style.display = showCursor ? "block" : "none";
    trail.hidden = !showCursor;
    if (showCursor && next.cursor) {
      moveCursor(next.cursor);
    }
    if (showCard && next.targetRect && next.cursor) {
      const rect = next.targetRect;
      spot.style.left = `${rect.x}px`;
      spot.style.top = `${rect.y}px`;
      spot.style.width = `${rect.width}px`;
      spot.style.height = `${rect.height}px`;
      if (
        cardWasHidden ||
        previous.mode !== "approval" ||
        previous.requestId !== next.requestId ||
        previous.title !== next.title ||
        previous.body !== next.body
      ) {
        cardTitle.textContent = next.title ?? "";
        cardBody.textContent = next.body ?? "";
        cardBody.scrollTop = 0;
      }
      layoutApproval();
      if (!suspended && (cardWasHidden || previous.mode !== "approval" || previous.requestId !== next.requestId)) {
        focusApproval();
      }
    }
  };

  window.addEventListener("resize", layoutApproval);

  const controlRect = (element: HTMLElement) => {
    if (element.hidden || element.closest("[hidden]")) {
      return undefined;
    }
    const box = element.getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  };

  const api = {
    render,
    /** Resolves after the change is painted (or on a timer, if no frames come) with the actual host state. */
    setSuspended(value: boolean): Promise<{ installed: true; displayed: boolean }> {
      if (value && !suspended) restorePageFocus();
      suspended = value;
      ensureAttached();
      if (!suspended && state.mode === "approval" && !card.hidden) {
        layoutApproval();
        focusApproval();
      }
      const actual = () => ({
        installed: true as const,
        displayed: host.isConnected && window.getComputedStyle(host).display !== "none",
      });
      return new Promise((resolve) => {
        const done = setTimeout(() => resolve(actual()), 60);
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            clearTimeout(done);
            resolve(actual());
          }),
        );
      });
    },
    setAutomationInput(active: boolean): { installed: true; automation: boolean } {
      if (automation && !active) {
        automationEndedAt = performance.now();
      }
      automation = active;
      if (active) {
        automationSetAt = performance.now();
      }
      return { installed: true, automation };
    },
    snapshot() {
      const displayed = host.isConnected && window.getComputedStyle(host).display !== "none";
      return {
        connected: host.isConnected,
        displayed,
        mode: state.mode,
        bannerText: displayed ? bannerText.textContent : null,
        notice: displayed && !card.hidden ? cardNotice.textContent : null,
        cursor: cursorAt ?? null,
        controls: displayed
          ? {
              take_over: controlRect(takeOver),
              hand_back: controlRect(handBack),
              stop: controlRect(stop),
            }
          : {},
      };
    },
  };
  Object.defineProperty(scope, c.api, { value: Object.freeze(api), configurable: false, writable: false });
}

/** The overlay program evaluated in the isolated world of every new document (and of the current one at attach). */
export const ERRAND_OVERLAY_SOURCE = `(${errandOverlayMain.toString()})(${JSON.stringify(ERRAND_OVERLAY_CONSTANTS)});`;
