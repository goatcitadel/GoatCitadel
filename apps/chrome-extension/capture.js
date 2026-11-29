/* global HTMLElement, Node, NodeFilter, URL, document, getComputedStyle, location, window */
// This function is serialized by Chrome and runs in the selected document's isolated world.
export function capturePage(expectedUrl) {
  if (expectedUrl && location.href !== expectedUrl) return null;
  const excluded =
    "script,style,noscript,template,iframe,object,embed,svg,canvas,input,textarea,select,option,[contenteditable],[role=textbox],[hidden],[inert],[aria-hidden=true]";
  const visible = new WeakMap();
  const clips = new WeakMap();
  function isReadable(element) {
    if (!element) return true;
    if (visible.has(element)) return visible.get(element);
    const parent = element.parentElement;
    const closedDetails = parent?.matches("details:not([open])");
    const shownInDetails = !closedDetails || parent.querySelector(":scope > summary") === element;
    const style = getComputedStyle(element);
    const allowed =
      shownInDetails &&
      !element.matches(excluded) &&
      style.display !== "none" &&
      style.visibility === "visible" &&
      style.opacity !== "0" &&
      style.contentVisibility !== "hidden" &&
      style.clip === "auto" &&
      style.clipPath === "none" &&
      isReadable(parent);
    visible.set(element, allowed);
    return allowed;
  }

  function clippingBounds(element) {
    if (!element || element === document.documentElement || element === document.scrollingElement) return undefined;
    if (clips.has(element)) return clips.get(element);
    const inherited = clippingBounds(element.parentElement);
    const style = getComputedStyle(element);
    const clipsX = !["visible", "unset"].includes(style.overflowX);
    const clipsY = !["visible", "unset"].includes(style.overflowY);
    let bounds = inherited;
    if (style.display !== "inline" && style.display !== "contents" && (clipsX || clipsY)) {
      const box = element.getBoundingClientRect();
      const hasLayoutOffset = element instanceof HTMLElement && element.offsetWidth && element.offsetHeight;
      const scaleX = hasLayoutOffset ? box.width / element.offsetWidth : 1;
      const scaleY = hasLayoutOffset ? box.height / element.offsetHeight : 1;
      const x = box.left + element.clientLeft * scaleX;
      const y = box.top + element.clientTop * scaleY;
      bounds = {
        left: Math.max(inherited?.left ?? -Infinity, clipsX ? x : -Infinity),
        right: Math.min(inherited?.right ?? Infinity, clipsX ? x + element.clientWidth * scaleX : Infinity),
        top: Math.max(inherited?.top ?? -Infinity, clipsY ? y : -Infinity),
        bottom: Math.min(inherited?.bottom ?? Infinity, clipsY ? y + element.clientHeight * scaleY : Infinity),
      };
    }
    clips.set(element, bounds);
    return bounds;
  }

  const selection = window.getSelection();
  const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  const body = document.body;
  if (!body) return null;
  const ancestor = range?.commonAncestorContainer;
  const root = ancestor && body.contains(ancestor) ? ancestor : body;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const bounds = document.createRange();
  const maxText = 16_000;
  let text = "";
  let previousBlock;
  let scanned = 0;
  for (let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); node; node = walker.nextNode()) {
    if (range && !range.intersectsNode(node)) continue;
    if (++scanned > 30_000 || text.length > maxText) break;
    const parent = node.parentElement;
    if (!parent || parent.matches("details:not([open])") || !isReadable(parent)) continue;
    const start = range?.startContainer === node ? range.startOffset : 0;
    const end = range?.endContainer === node ? range.endOffset : node.length;
    bounds.setStart(node, start);
    bounds.setEnd(node, end);
    const clip = clippingBounds(parent);
    const boxes = Array.from(bounds.getClientRects()).filter((box) => box.width > 0 && box.height > 0);
    if (
      !boxes.length ||
      (clip &&
        !boxes.every(
          (box) =>
            box.left >= clip.left - 0.5 &&
            box.right <= clip.right + 0.5 &&
            box.top >= clip.top - 0.5 &&
            box.bottom <= clip.bottom + 0.5,
        ))
    )
      continue;
    const value = node.data.slice(start, Math.min(end, start + maxText + 1)).replace(/\s+/gu, " ");
    if (!value.trim()) {
      if (text && value && !text.endsWith(" ")) text += " ";
      continue;
    }
    const block = parent.closest("p,div,li,td,th,section,article,h1,h2,h3,h4,h5,h6,pre,blockquote");
    if (text && block !== previousBlock) text = text.trimEnd() + "\n";
    text += value;
    previousBlock = block;
  }

  const url = new URL(location.href);
  if (!/^https?:$/u.test(url.protocol)) return null;
  const cleanText = (value) =>
    // eslint-disable-next-line no-control-regex -- Drop control characters before handing text to the app.
    value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, "");
  const textPreview = cleanText(text.slice(0, maxText)).trim();
  if (!textPreview) return null;
  const title = cleanText(document.title).replace(/\s+/gu, " ").trim().slice(0, 240);
  return {
    title,
    source: (url.origin + url.pathname).length <= 2048 ? url.origin + url.pathname : url.origin,
    text: textPreview,
    selected: Boolean(range),
    limited: text.length > maxText || scanned > 30_000,
  };
}
