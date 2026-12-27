/**
 * The DOM inspector the errand browser runs in its own CDP isolated world. It reads DOM facts only (tag, role, visible
 * label, input type, autocomplete, name/id/label, enclosing form's submit button, bounding rect) and never page-provided
 * JS state, so page script cannot intercept or spoof it. Kept as plain source text because it is evaluated remotely.
 */
export const ERRAND_TARGET_WORLD = "goatcitadel-errand-inspect";

const TARGET_SCRIPT_BODY = String.raw`
  var MAX_TEXT = 120;
  var ONE_TIME_CODE = /otp|one.?time|verification code|2fa|mfa/i;
  var CONTROL = 'a[href],button,input,select,textarea,summary,label,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="textbox"],[role="combobox"],[role="menuitem"],[role="tab"],[role="switch"],[role="option"],[contenteditable=""],[contenteditable="true"]';
  function clean(value) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  }
  function labelText(el) {
    var parts = [];
    var labelled = el.getAttribute("aria-labelledby");
    if (labelled) {
      labelled.split(/\s+/).forEach(function (id) {
        var ref = id && el.ownerDocument.getElementById(id);
        if (ref) parts.push(ref.textContent);
      });
    }
    if (el.labels) {
      for (var i = 0; i < el.labels.length; i += 1) parts.push(el.labels[i].textContent);
    }
    return clean(parts.join(" "));
  }
  /** The text in an element, with what the page puts into a component's slots. */
  function shownText(el) {
    var parts = [el.innerText];
    el.querySelectorAll("slot").forEach(function (slot) {
      if (!slot.assignedNodes().length) return;
      slot.assignedNodes({ flatten: true }).forEach(function (node) {
        parts.push(node.nodeType === 1 ? shownText(node) : node.textContent);
      });
    });
    return clean(parts.join(" ")) || el.textContent;
  }
  function visibleText(el) {
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute("type") || "").toLowerCase();
    var aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    if (tag === "input" && (type === "submit" || type === "button" || type === "reset")) {
      return clean(el.value || el.getAttribute("value") || type);
    }
    if (tag === "input" || tag === "textarea" || tag === "select") {
      return clean(labelText(el) || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name"));
    }
    return clean(shownText(el) || el.getAttribute("title") || el.getAttribute("alt"));
  }
  function implicitRole(el) {
    var explicit = clean(el.getAttribute("role"));
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute("type") || "text").toLowerCase();
    if (tag === "a") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "img") return "img";
    if (tag === "input") {
      if (type === "checkbox" || type === "radio") return type;
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button";
      if (type === "range") return "slider";
      return "textbox";
    }
    return "generic";
  }
  /** A button or link without words of its own can be named on the component that holds it. */
  function nameOf(el) {
    var name = visibleText(el);
    var host = /^(button|link|menuitem)$/i.test(implicitRole(el)) ? el.getRootNode().host : null;
    for (; host && !/[\p{L}\p{N}]/u.test(name); host = host.getRootNode().host) {
      name = clean(host.getAttribute("aria-label") || host.getAttribute("title")) || name;
    }
    return name;
  }
  /**
   * The control a click on this element reaches, the way the page is shown: from a slotted element to its slot, and
   * from a shadow root to its component. A focusable area counts only in the element's own root: around a component it
   * is mostly the page itself, whose text would hide the component's words.
   */
  function controlAt(hit) {
    var home = hit.getRootNode();
    for (var el = hit; el; el = el.assignedSlot || el.parentElement || el.getRootNode().host) {
      if (el.matches(CONTROL) || (el.hasAttribute("tabindex") && el.getRootNode() === home)) return el;
    }
    return hit;
  }
  function submitTextFor(el) {
    var form = el.form || (el.closest ? el.closest("form") : null);
    if (!form) return undefined;
    var submit = form.querySelector('button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]');
    return submit ? visibleText(submit) || undefined : undefined;
  }
  var SEARCH_NAME = /(^|[^a-z])(q|query|search|keywords?|s)([^a-z]|$)/i;
  function isSubmitControl(el) {
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute("type") || "").toLowerCase();
    // A button whose type is missing or invalid submits its form, as the browser treats it.
    if (tag === "button") return type !== "button" && type !== "reset";
    return tag === "input" && (type === "submit" || type === "image");
  }
  function firstSubmitControl(form) {
    // form.elements leaves out image buttons, which can still be the default button, so walk the document in tree
    // order (this also finds controls tied to the form by a form="" attribute).
    var controls = (form.ownerDocument || document).querySelectorAll("button,input");
    for (var i = 0; i < controls.length; i++) {
      if (controls[i].form === form && isSubmitControl(controls[i])) return controls[i];
    }
    return null;
  }
  function formLooksLikeSearch(form) {
    if (clean(form.getAttribute("role")).toLowerCase() === "search") return true;
    if (form.closest && form.closest('[role="search"],search')) return true;
    if (form.querySelector('input[type="search"]')) return true;
    if (/search/i.test(form.getAttribute("action") || "") || /search/i.test(form.id || "")) return true;
    var fields = form.querySelectorAll("input[name]");
    for (var i = 0; i < fields.length; i += 1) {
      if (SEARCH_NAME.test(fields[i].getAttribute("name") || "")) return true;
    }
    return false;
  }
  function isFrame(el) {
    var tag = el.tagName.toLowerCase();
    return tag === "iframe" || tag === "frame";
  }
  function frameDocument(el) {
    try {
      return el.contentDocument || null;
    } catch (error) {
      return null;
    }
  }
  function frameInset(el) {
    var style = getComputedStyle(el);
    return {
      x: el.clientLeft + (parseFloat(style.paddingLeft) || 0),
      y: el.clientTop + (parseFloat(style.paddingTop) || 0)
    };
  }
  /** Where the element's document origin sits in the top viewport, walking up same-origin frames. */
  function frameOffset(el) {
    var ox = 0, oy = 0;
    var win = el.ownerDocument.defaultView;
    for (var depth = 0; win && depth < 20; depth += 1) {
      var owner = null;
      try { owner = win.frameElement; } catch (error) { owner = null; }
      if (!owner) break;
      var rect = owner.getBoundingClientRect();
      var inset = frameInset(owner);
      ox += rect.left + inset.x;
      oy += rect.top + inset.y;
      win = win.parent;
    }
    return { x: ox, y: oy };
  }
  function describe(el, x, y, ox, oy, opaque) {
    var tag = el.tagName.toLowerCase();
    var isInput = tag === "input";
    var type = isInput ? (el.getAttribute("type") || "text").toLowerCase() : undefined;
    var autocomplete = clean(el.getAttribute("autocomplete")).toLowerCase() || undefined;
    var identity = [el.getAttribute("name"), el.id, labelText(el), el.getAttribute("aria-label"), el.getAttribute("placeholder")].join(" ");
    var rect = el.getBoundingClientRect();
    var left = rect.left + ox;
    var top = rect.top + oy;
    var info = {
      x: x === undefined ? Math.round(left + rect.width / 2) : x,
      y: y === undefined ? Math.round(top + rect.height / 2) : y,
      tagName: tag,
      role: implicitRole(el),
      text: nameOf(el),
      isPasswordLike: type === "password" || (autocomplete !== undefined && autocomplete.indexOf("password") !== -1),
      isOneTimeCode: (autocomplete !== undefined && autocomplete.split(/\s+/).indexOf("one-time-code") !== -1) || ONE_TIME_CODE.test(identity),
      isOpaque: opaque || (isFrame(el) && !frameDocument(el)),
      rect: { x: Math.round(left), y: Math.round(top), width: Math.round(rect.width), height: Math.round(rect.height) }
    };
    if (type !== undefined) info.inputType = type;
    if (autocomplete !== undefined) info.autocomplete = autocomplete;
    var submitText = submitTextFor(el);
    if (submitText !== undefined) info.formSubmitText = submitText;
    var form = el.form || (el.closest ? el.closest("form") : null);
    if (form) {
      var submitter = isSubmitControl(el);
      if (submitter) info.isSubmitControl = true;
      // Enter in a field submits through the form's first submit control, so its formmethod is the one that counts.
      var defaultSubmitter = submitter ? el : firstSubmitControl(form);
      var override = defaultSubmitter ? defaultSubmitter.getAttribute("formmethod") : null;
      info.formMethod = clean(override || form.getAttribute("method") || "get").toLowerCase();
      info.formLooksLikeSearch = formLooksLikeSearch(form);
    }
    if (el.isContentEditable) info.isContentEditable = true;
    return info;
  }
  function describeAt(hit, x, y, ox, oy, opaque) {
    var target = controlAt(hit);
    var info = describe(target, x, y, ox, oy, opaque);
    if (target.getRootNode() === hit.getRootNode()) return info;
    // The control's own text leaves out what a component inside it says.
    var words = visibleText(hit);
    if (info.text.indexOf(words) < 0) info.text = clean(words + " " + info.text);
    return info;
  }
`;

function coordinateLiteral(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError("Viewport coordinates must be finite numbers.");
  return String(value);
}

/** An expression resolving the element at a viewport point, then the nearest interactive ancestor, to its description. */
export function buildDescribePointExpression(x: number, y: number): string {
  return `(function () {${TARGET_SCRIPT_BODY}
    var cx = ${coordinateLiteral(x)}, cy = ${coordinateLiteral(y)}, ox = 0, oy = 0, opaque = false;
    var hit = document.elementFromPoint(cx, cy);
    if (!hit) return null;
    for (var depth = 0; depth < 20; depth += 1) {
      if (hit.shadowRoot) {
        var inner = hit.shadowRoot.elementFromPoint(cx, cy);
        if (inner && inner !== hit) { hit = inner; continue; }
      }
      if (isFrame(hit)) {
        var doc = frameDocument(hit);
        if (!doc) { opaque = true; break; }
        var rect = hit.getBoundingClientRect();
        var inset = frameInset(hit);
        var fx = cx - rect.left - inset.x, fy = cy - rect.top - inset.y;
        var inside = doc.elementFromPoint(fx, fy);
        if (!inside || inside === doc.documentElement) break;
        ox += rect.left + inset.x; oy += rect.top + inset.y;
        cx = fx; cy = fy; hit = inside;
        continue;
      }
      break;
    }
    return describeAt(hit, ${coordinateLiteral(x)}, ${coordinateLiteral(y)}, ox, oy, opaque);
  })()`;
}

/**
 * An expression for the focused element (descending through open shadow roots and same-origin frames): `{ info, element }`,
 * or null when nothing is focused. Evaluated without returnByValue so the element can be inspected over CDP.
 */
export function buildDescribeFocusedExpression(): string {
  return `(function () {${TARGET_SCRIPT_BODY}
    var active = document.activeElement, ox = 0, oy = 0, opaque = false;
    function unfocused(el) { return !el || el === el.ownerDocument.body || el === el.ownerDocument.documentElement; }
    if (unfocused(active)) return null;
    for (var depth = 0; depth < 20; depth += 1) {
      if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue; }
      if (isFrame(active)) {
        var doc = frameDocument(active);
        if (!doc) { opaque = true; break; }
        var inside = doc.activeElement;
        if (unfocused(inside)) break;
        var rect = active.getBoundingClientRect();
        var inset = frameInset(active);
        ox += rect.left + inset.x; oy += rect.top + inset.y;
        active = inside;
        continue;
      }
      break;
    }
    return { info: describe(active, undefined, undefined, ox, oy, opaque), element: active };
  })()`;
}

/**
 * A function declaration (for Runtime.callFunctionOn, `this` = the node CDP found at a point, which may sit inside a
 * closed shadow root) that describes the nearest interactive element. Returns undefined for nodes of other documents.
 */
export function buildDescribeNodeFunction(x: number, y: number): string {
  return `function () {${TARGET_SCRIPT_BODY}
    var hit = this;
    if (hit.nodeType !== 1) hit = hit.parentElement || (hit.parentNode && hit.parentNode.host) || null;
    if (!hit || hit.ownerDocument !== document) return undefined;
    // CDP can answer with a ::before or ::after. The page's own hit test answers with the element it belongs to.
    while (hit.parentElement && !Array.from(hit.parentElement.children).includes(hit)) hit = hit.parentElement;
    var offset = frameOffset(hit);
    // Reject a stale hit if the viewport moved during inspection. Check each
    // shadow root from the resolved node outward, including closed roots.
    var cx = ${coordinateLiteral(x)} - offset.x, cy = ${coordinateLiteral(y)} - offset.y;
    for (var node = hit; node; node = root.host) {
      var root = node.getRootNode();
      if (root.elementFromPoint(cx, cy) !== node) return undefined;
    }
    return describeAt(hit, ${coordinateLiteral(x)}, ${coordinateLiteral(y)}, offset.x, offset.y, false);
  }`;
}
