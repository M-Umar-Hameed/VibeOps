// Batch executor — Epic C §1.2
// Pure functions operating on a passed document node; no chrome globals.

import { collectInteractive, buildSnapshot, refOf, roleOf, getAccessibleName, getValue, drawnParent, editorOf } from "./snapshot.js";
import { keyCodeName, keyCodeNumber, parseKeyCombo, usesCdp, visiblePart, frameOffset } from "./cdp.js";

const MUTATING_VERBS = new Set(["click", "type", "insert", "select", "press", "clickAt"]);

// The focused element itself: activeElement of a document stops at a shadow host or a frame.
// A frame of another site stays an IFRAME here and is refused: the permission does not cover it.
function focusedTarget(doc) {
  let el = doc.activeElement;
  for (;;) {
    let inner = null;
    try { inner = el?.shadowRoot?.activeElement ?? el?.contentDocument?.activeElement ?? null; } catch { inner = null; } // cross-origin frame
    if (!inner) break;
    el = inner;
  }
  if (!el || el.disabled || el.readOnly || !(el.isContentEditable || roleOf(el) === "textbox")) {
    return { ok: false, error: "the focused element takes no text - click into the editor or field first", code: "no_focus" };
  }
  return { el };
}

// Bound the wait for the destination document to load after a navigate; the
// step fails past this. Mutable so a jsdom test can shrink it if needed.
export const NAV_TUNING = { loadTimeoutMs: 15000 };

export const WAIT_TUNING = { timeoutMs: 10000 };

// settledMs: VS Code's editor shows its progress button half a second after the paste.
export const PASTE_TUNING = { pollMs: 50, settledMs: 700, timeoutMs: 5000 };

// A ref whose element left the document is stale, same as an unknown ref.
function liveRef(refMap, ref) {
  const el = refMap.get(ref);
  return el && el.isConnected ? el : undefined;
}

/**
 * Build ref→element map from interactive elements.
 * @param {Document} doc
 * @returns {Map<string, Element>}
 */
function buildRefMap(doc) {
  const interactive = collectInteractive(doc);
  const map = new Map();
  for (const item of interactive) map.set(refOf(item.element, doc), item.element);
  return map;
}

// what a click landed on: role and accessible name, so the caller can see a wrong target
function clickTarget(el, doc) {
  return `${roleOf(el)} ${JSON.stringify(getAccessibleName(el, doc).slice(0, 80))}`;
}

const PAGE_TEXT_MAX = 20000;

// Everything the page shows: innerText does not look into shadow roots, and the text of a root also holds its styles.
function shownPageText(doc) {
  const parts = [];
  const push = (s) => {
    const t = (s ?? "").trim();
    if (t) parts.push(t);
  };
  push(doc.body?.innerText ?? doc.body?.textContent ?? "");
  const visit = (root) => {
    const w = doc.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */);
    for (let el = w.nextNode(); el; el = w.nextNode()) {
      if (el.shadowRoot) {
        for (const c of el.shadowRoot.childNodes) {
          const shown = c.nodeType === 3 || (c.nodeType === 1 && !/^(style|script|template)$/i.test(c.tagName) && doc.defaultView.getComputedStyle(c).display !== "none");
          if (shown) push(c.innerText ?? c.textContent);
        }
        visit(el.shadowRoot);
      }
    }
  };
  if (doc.documentElement) visit(doc.documentElement);
  return parts.join("\n");
}

function pageText(doc) {
  const text = shownPageText(doc);
  return text.length > PAGE_TEXT_MAX ? `${text.slice(0, PAGE_TEXT_MAX)} (${PAGE_TEXT_MAX} of ${text.length} characters)` : text;
}

function waitForText(doc, text) {
  const view = doc.defaultView;
  const hasPage = () => shownPageText(doc).includes(text);
  const hasNames = () => {
    const ctx = {};
    return collectInteractive(doc).some((item) => getAccessibleName(item.element, doc, ctx).includes(text));
  };
  if (hasPage() || hasNames()) return Promise.resolve(true);
  let lastNamesCheck = Date.now();
  let retryTimer = null;
  return new Promise((resolve) => {
    const finish = (ok) => {
      obs.disconnect();
      view.clearTimeout(timer);
      if (retryTimer !== null) { view.clearTimeout(retryTimer); retryTimer = null; }
      resolve(ok);
    };
    const check = (forceNames = false) => {
      if (hasPage()) { finish(true); return; }
      if (forceNames) { lastNamesCheck = Date.now(); if (hasNames()) finish(true); return; }
      const elapsed = Date.now() - lastNamesCheck;
      if (elapsed >= 250) {
        lastNamesCheck = Date.now();
        if (hasNames()) finish(true);
      } else if (retryTimer === null) {
        retryTimer = view.setTimeout(() => { retryTimer = null; check(true); }, 250 - elapsed);
      }
    };
    const obs = new view.MutationObserver(() => check());
    const timer = view.setTimeout(() => finish(hasPage() || hasNames()), WAIT_TUNING.timeoutMs);
    obs.observe(doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
  });
}

export async function executeSteps(doc, steps, grant, targetOrigin, opts = {}) {
  // ponytail: refs resolved at entry and re-collected after a navigate; valid
  // across a stop-on-first batch whose steps target one snapshot.
  let refMap = opts.refMap ?? buildRefMap(doc);
  const results = [];

  for (const step of steps) {
    let result;

    if (step.verb === "navigate") {
      // Mutating: needs an act grant, and the grant binds to the DESTINATION
      // origin (new URL(url).origin === targetOrigin) — not the current page
      // origin — before location is ever touched. Server mirrors the grant
      // demand via MUTATING in browser-routes; this is the destination guard.
      let destOrigin = null;
      try { destOrigin = new URL(step.url).origin; } catch { destOrigin = null; }
      if (grant !== "act") {
        result = { ok: false, error: `no act grant for ${targetOrigin}`, code: "no_grant" };
      } else if (destOrigin !== targetOrigin) {
        result = { ok: false, error: `origin mismatch: navigate ${destOrigin} != granted ${targetOrigin}`, code: "origin_mismatch" };
      } else {
        const loaded = await navigateAndWait(doc, step.url);
        if (!loaded) {
          result = { ok: false, error: "navigation timed out", code: "navigation_timeout" };
        } else {
          refMap = buildRefMap(doc); // re-collect refs against the destination
          result = { ok: true };
        }
      }
    } else if (MUTATING_VERBS.has(step.verb)) {
      const origin = doc.location?.origin ?? ""; // recomputed per step: a prior navigate moved it
      if (grant !== "act") {
        result = { ok: false, error: `no act grant for ${origin}`, code: "no_grant" };
      } else if (origin !== targetOrigin) {
        result = { ok: false, error: `origin mismatch: page ${origin} != granted ${targetOrigin}`, code: "origin_mismatch" };
      } else {
        result = (opts.trusted && usesCdp(step) ? await prepareTrusted(doc, refMap, step) : null) ?? await runMutation(doc, refMap, step);
      }
    } else if (step.verb === "snapshot") {
      result = { ok: true };
    } else if (step.verb === "read") {
      if (step.ref === undefined) {
        result = { ok: true, value: pageText(doc) };
      } else {
        const el = liveRef(refMap, step.ref);
        if (!el) {
          result = { ok: false, error: "that element reference is stale - take a fresh snapshot and use its refs", code: "stale_ref" };
        } else {
          result = { ok: true, value: getValue(el, roleOf(el)) ?? (el.textContent || "").trim() };
        }
      }
    } else if (step.verb === "wait") {
      if (await waitForText(doc, step.text)) {
        refMap = buildRefMap(doc);
        result = { ok: true };
      } else {
        result = { ok: false, error: `text "${step.text}" did not appear within ${WAIT_TUNING.timeoutMs / 1000}s`, code: "wait_timeout" };
      }
    } else if (step.verb === "scroll") {
      if (typeof step.ref === "string") {
        const el = liveRef(refMap, step.ref);
        if (!el) {
          result = { ok: false, error: "that element reference is stale - take a fresh snapshot and use its refs", code: "stale_ref" };
        } else {
          el.scrollIntoView?.({ block: "center" });
          result = { ok: true };
        }
      } else {
        if (opts.trusted) {
          result = { ok: true, cdp: { verb: "scroll", dy: step.dy, w: doc.defaultView.innerWidth, h: doc.defaultView.innerHeight } };
        } else {
          doc.defaultView.scrollBy(0, step.dy);
          result = { ok: true };
        }
      }
    } else {
      result = { ok: false, error: `this extension build does not support the action "${step.verb}" - update the extension from the latest release`, code: "unsupported_verb" };
    }

    results.push(result);
    if (!result.ok) break;
    if (result.cdp) return { results, snapshot: null, refMap };
  }

  const snapshot = buildSnapshot(doc, "");
  return { results, snapshot, refMap };
}

// Assign the current tab's location and resolve true when the destination fires
// load, false on timeout. jsdom drives the load via a dispatched event; in the
// extension the injected script awaits the page's own load event.
// ponytail: a real MV3 navigation tears down THIS injected context — surviving it
// end-to-end needs a persistent content-script bridge (out of this slice). The
// load-wait + ref re-collection is what the jsdom suite pins; worker.js unchanged.
function navigateAndWait(doc, url) {
  const view = doc.defaultView;
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      view.clearTimeout(timer);
      view.removeEventListener("load", onLoad);
      resolve(ok);
    };
    const onLoad = () => finish(true);
    const timer = view.setTimeout(() => finish(false), NAV_TUNING.loadTimeoutMs);
    view.addEventListener("load", onLoad);
    doc.location.assign(url);
  });
}

function clickAtPoint(doc, view, step) {
  const vx = step.x - (view.scrollX || 0);
  const vy = step.y - (view.scrollY || 0);
  const w = view.innerWidth || 0;
  const h = view.innerHeight || 0;
  if (vx < 0 || vy < 0 || (w > 0 && vx > w) || (h > 0 && vy > h)) {
    return { ok: false, error: `point (${step.x},${step.y}) is outside the viewport`, code: "out_of_viewport" };
  }
  const target = doc.elementFromPoint(vx, vy);
  // No fallback to body: a dead zone must report failure, not click something else.
  if (!target) return { ok: false, error: `no element at (${step.x},${step.y})`, code: "no_element" };
  return { vx, vy, target };
}

const isInCodeEditor = (el) => editorOf(el) !== null;

function selectAllElement(el) {
  if (isInCodeEditor(el)) {
    // The field is hidden and holds only a part of the text; the editor's own key selects all of it, and at once.
    const view = el.ownerDocument.defaultView;
    const mac = /mac/i.test(view.navigator.platform);
    const key = new view.KeyboardEvent("keydown", { key: "a", code: "KeyA", keyCode: 65, which: 65, ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true, composed: true });
    if (!el.dispatchEvent(key)) return;
  }
  if (el.isContentEditable || el.getAttribute("contenteditable") !== null) {
    el.ownerDocument.getSelection()?.selectAllChildren(el);
  } else if (typeof el.select === "function") {
    el.select();
  }
}

// Code editors auto-indent after a typed line break; a paste event carries the text unchanged.
// The result of the step when a handler took the paste (preventDefault), otherwise null.
async function pasteInCodeEditor(el, view, text) {
  if (!/[\r\n]/.test(text) || !isInCodeEditor(el)) return null;
  if (!view || typeof view.ClipboardEvent !== "function" || typeof view.DataTransfer !== "function") return null;
  const editor = editorOf(el);
  const before = shownText(editor);
  const clipboardData = new view.DataTransfer();
  clipboardData.setData("text/plain", text);
  const event = new view.ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true, composed: true });
  if (el.dispatchEvent(event)) return null;
  // Taken is not arrived: Google Colab first asks helpers that wait for a runtime. The editor then
  // shows a button that pastes at once.
  const last = plain(text.trimEnd().split(/[\r\n]+/).at(-1));
  for (let waited = 0; ; waited += PASTE_TUNING.pollMs) {
    const button = editor.querySelector(".inline-progress-widget");
    if (button) button.click();
    else {
      const now = shownText(editor);
      if (now.includes(last) && (now !== before || waited >= PASTE_TUNING.settledMs)) return { ok: true };
    }
    if (waited >= PASTE_TUNING.timeoutMs) return { ok: false, error: "the editor took the text but does not show it - take a fresh snapshot and look", code: "paste_pending" };
    await new Promise((resolve) => view.setTimeout(resolve, PASTE_TUNING.pollMs));
  }
}

// Without white space: editors draw dots and arrows for it in a selection.
const plain = (text) => text.replace(/[\s\u00b7\u2192\u200b\u200c]/g, "");
const shownText = (editor) => plain(editor.textContent ?? "");

async function prepareTrusted(doc, refMap, step) {
  const view = doc.defaultView;
  if (step.verb === "press") {
    return { ok: true, cdp: { verb: "press", key: step.key } };
  }
  if (step.verb === "insert") {
    const t = focusedTarget(doc);
    if (!t.el) return t;
    return await pasteInCodeEditor(t.el, t.el.ownerDocument.defaultView, step.text) ?? { ok: true, cdp: { verb: "insert", text: step.text } };
  }
  if (step.verb === "clickAt") {
    const p = clickAtPoint(doc, view, step);
    if (!p.target) return p;
    const o = frameOffset(view);
    return { ok: true, cdp: { verb: "click", x: p.vx + o.x, y: p.vy + o.y } };
  }
  if (step.verb === "click" || step.verb === "type") {
    const el = liveRef(refMap, step.ref);
    if (!el) return { ok: false, error: "that element reference is stale - take a fresh snapshot and use its refs", code: "stale_ref" };
    const edoc = el.ownerDocument;
    const eview = edoc.defaultView;
    el.scrollIntoView?.({ block: "center", behavior: "instant" });
    if (step.verb === "click") {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) {
        // ponytail: zero-size/hidden targets keep the synthetic path
        return null;
      }
      const seen = visiblePart(r, eview);
      // Hit-test in the element's own root: a document-level hit retargets to the shadow host.
      const root = el.getRootNode();
      const hitRoot = typeof root.elementFromPoint === "function" ? root : edoc;
      // The field of a code editor lies behind the lines that it draws.
      const editor = editorOf(el);
      const lands = (hit) => { for (let n = hit; n; n = drawnParent(n)) if (n === el || n === editor) return true; return false; };
      // The middle first; a small toolbar can lie over it and leave the rest free.
      const spots = [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]].map(([x, y]) => ({ x: seen.left + seen.width * x, y: seen.top + seen.height * y }));
      const free = spots.find((p) => lands(hitRoot.elementFromPoint(p.x, p.y)));
      const local = free ?? spots[0];
      if (!free) {
        const hit = hitRoot.elementFromPoint(local.x, local.y);
        const r2 = el.getBoundingClientRect();
        if (r2.left !== r.left || r2.top !== r.top) {
          return { ...await runMutation(doc, refMap, step), fallback: "scroll_unsettled" };
        }
        return { ok: false, error: `element ${step.ref} is covered at (${Math.round(local.x)},${Math.round(local.y)})${hit ? ` by <${hit.tagName.toLowerCase()}>` : ""} - scroll, close the overlay, or take a fresh snapshot`, code: "not_hittable" };
      }
      // Walk up same-origin frames: the frame element must be what the parent sees at the mapped point. Cross-origin parents end the walk (out of scope).
      let px = local.x, py = local.y, w = eview;
      for (;;) {
        let fe = null;
        try { fe = w.frameElement; } catch { fe = null; }
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        px += fr.left; py += fr.top;
        const pdoc = fe.ownerDocument;
        const top = pdoc.elementFromPoint(px, py);
        if (top !== fe) return { ok: false, error: `element ${step.ref} is covered at (${Math.round(px)},${Math.round(py)})${top ? ` by <${top.tagName.toLowerCase()}>` : ""} - scroll, close the overlay, or take a fresh snapshot`, code: "not_hittable" };
        w = pdoc.defaultView;
      }
      const offset = frameOffset(eview);
      return { ok: true, on: clickTarget(el, doc), cdp: { verb: "click", x: local.x + offset.x, y: local.y + offset.y } };
    }
    if (step.verb === "type") {
      el.focus();
      selectAllElement(el);
      return await pasteInCodeEditor(el, eview, step.text) ?? { ok: true, cdp: { verb: "type", text: step.text } };
    }
  }
  return null;
}

async function runMutation(doc, refMap, step) {
  let view = doc.defaultView;
  if (step.verb === "press") {
    const el = doc.activeElement || doc.body;
    // Real key sequence: frameworks check code/keyCode and listen on keypress,
    // and a bare keydown with only key set is ignored by rich editors (Gemini
    // never submitted). Enter on a plain form field also submits the form
    // unless a handler took the default.
    const { key, modifiers } = parseKeyCombo(step.key);
    const vk = keyCodeNumber(key);
    const init = {
      key,
      code: keyCodeName(key),
      keyCode: vk,
      which: vk,
      altKey: (modifiers & 1) !== 0,
      ctrlKey: (modifiers & 2) !== 0,
      metaKey: (modifiers & 4) !== 0,
      shiftKey: (modifiers & 8) !== 0,
      bubbles: true,
      cancelable: true,
    };
    const down = new view.KeyboardEvent("keydown", init);
    const notPrevented = el.dispatchEvent(down);
    el.dispatchEvent(new view.KeyboardEvent("keypress", init));
    el.dispatchEvent(new view.KeyboardEvent("keyup", init));
    if (notPrevented && key === "Enter" && modifiers === 0 && el.form && typeof el.form.requestSubmit === "function" && el.tagName === "INPUT") {
      el.form.requestSubmit();
    }
    return { ok: true };
  }
  // clickAt is the last resort for surfaces the accessibility tree cannot see
  // (canvas, image-only controls). It takes PAGE coordinates; elementFromPoint
  // takes VIEWPORT coordinates, so subtract scroll. A point outside the viewport
  // is refused rather than clamped - clamping would click something the caller
  // never aimed at. Still act-gated server-side like every mutating verb.
  if (step.verb === "clickAt") {
    const p = clickAtPoint(doc, view, step);
    if (!p.target) return p;
    p.target.dispatchEvent(new view.MouseEvent("click", {
      bubbles: true, cancelable: true, clientX: p.vx, clientY: p.vy,
    }));
    return { ok: true };
  }
  if (step.verb === "insert") {
    const t = focusedTarget(doc);
    if (!t.el) return t;
    const el = t.el;
    const edoc = el.ownerDocument || doc;
    const pasted = await pasteInCodeEditor(el, edoc.defaultView, step.text);
    if (pasted) return pasted;
    let inserted = false;
    try { inserted = !!(edoc.execCommand && edoc.execCommand("insertText", false, step.text)); } catch { inserted = false; }
    if (!inserted && typeof el.value !== "string") return { ok: false, error: "the focused element takes no text - click into the editor or field first", code: "no_focus" };
    if (!inserted) {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? start;
      el.value = el.value.slice(0, start) + step.text + el.value.slice(end);
      el.selectionStart = el.selectionEnd = start + step.text.length;
      el.dispatchEvent(new (edoc.defaultView || view).Event("input", { bubbles: true }));
    }
    return { ok: true };
  }
  const el = liveRef(refMap, step.ref);
  if (!el) return { ok: false, error: "that element reference is stale - take a fresh snapshot and use its refs", code: "stale_ref" };
  // Element verbs use the element's own realm (it may live in a same-origin frame).
  view = el.ownerDocument.defaultView;
  if (step.verb === "click") {
    const on = clickTarget(el, doc); // the click can rename the element
    el.scrollIntoView?.({ block: "center" });
    if (el.getAttribute("role") === "option") {
      // react-select selects on mousedown in some versions; el.click() alone never fires it.
      for (const type of ["mousedown", "mouseup", "click"]) {
        el.dispatchEvent(new view.MouseEvent(type, { bubbles: true, cancelable: true, view }));
      }
    } else {
      el.click();
    }
    return { ok: true, on };
  }
  if (step.verb === "type") {
    el.scrollIntoView?.({ block: "center" });
    el.focus();
    if (/[\r\n]/.test(step.text) && isInCodeEditor(el)) {
      selectAllElement(el);
      const pasted = await pasteInCodeEditor(el, view, step.text);
      if (pasted) return pasted;
    }
    if (el.isContentEditable || el.getAttribute("contenteditable") !== null) {
      // Rich editors have no .value: insert text the way a keyboard
      // would so the editor's own input handling sees it.
      let inserted = false;
      try { inserted = el.ownerDocument.execCommand && el.ownerDocument.execCommand("insertText", false, step.text); } catch { inserted = false; }
      if (!inserted) {
        el.textContent = step.text;
        el.dispatchEvent(new view.InputEvent("input", { bubbles: true, inputType: "insertText", data: step.text }));
      }
      return { ok: true };
    }
    let proto = Object.getPrototypeOf(el);
    let setter;
    while (proto) {
      setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) break;
      proto = Object.getPrototypeOf(proto);
    }
    if (setter) setter.call(el, step.text); else el.value = step.text;
    el.dispatchEvent(new view.Event("input", { bubbles: true }));
    el.dispatchEvent(new view.Event("change", { bubbles: true }));
    return { ok: true };
  }
  if (step.verb === "select") {
    el.value = step.option;
    el.dispatchEvent(new view.Event("change", { bubbles: true }));
    return { ok: true };
  }
  return { ok: false, error: `this extension build does not support the action "${step.verb}" - update the extension from the latest release`, code: "unsupported_verb" };
}
