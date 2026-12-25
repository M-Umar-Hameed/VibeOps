import type { ActionStep } from "./channel.js";

// Closed verb set is the structural injection defense (Epic C §1.5): a step is
// valid only if its verb is known AND its keys are EXACTLY the shape for that
// verb — no unknown verb, no missing field, no extra field. A page-derived
// string can never smuggle in an executable field, because every non-listed key
// is rejected before anything is enqueued.
const SHAPES: Record<string, Record<string, "string" | "number">> = {
  click: { ref: "string" },
  type: { ref: "string", text: "string" },
  insert: { text: "string" },
  select: { ref: "string", option: "string" },
  press: { key: "string" },
  snapshot: {},
  screenshot: {},
  read: { ref: "string" },
  navigate: { url: "string" },
  clickAt: { x: "number", y: "number" },
  tabs: {},
  newTab: { url: "string" },
  switchTab: { tabId: "number" },
  closeTab: { tabId: "number" },
  wait: { text: "string" },
  scroll: {}, // shape is "exactly one of ref|dy", checked below
};

export function validateSteps(
  steps: unknown,
): { ok: true; steps: ActionStep[] } | { ok: false; error: string } {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, error: "steps must be a non-empty array" };
  }
  for (const step of steps) {
    if (typeof step !== "object" || step === null || Array.isArray(step)) {
      return { ok: false, error: "each step must be an object" };
    }
    const s = step as Record<string, unknown>;
    if (typeof s.verb !== "string" || !(s.verb in SHAPES)) {
      return { ok: false, error: `there is no browser action called "${String(s.verb)}" - use one of: click, type, insert, select, press, snapshot, screenshot, read, navigate, clickAt, tabs, newTab, switchTab, closeTab, wait, scroll` };
    }
    if (s.verb === "scroll") {
      const keys = Object.keys(s).filter((k) => k !== "verb");
      const ok = keys.length === 1 &&
        ((keys[0] === "ref" && typeof s.ref === "string") || (keys[0] === "dy" && Number.isFinite(s.dy)));
      if (!ok) return { ok: false, error: "scroll takes exactly one of ref (string) or dy (finite number)" };
      continue;
    }
    const shape = SHAPES[s.verb];
    const allowed = new Set(["verb", ...Object.keys(shape)]);
    for (const key of Object.keys(s)) {
      if (!allowed.has(key)) return { ok: false, error: `unexpected field "${key}" on ${s.verb} step` };
    }
    for (const [field, type] of Object.entries(shape)) {
      if (typeof s[field] !== type) return { ok: false, error: `${s.verb}.${field} must be a ${type}` };
    }
    // Injection defense for navigate: only absolute http(s) URLs. javascript:/
    // data:/file:/chrome: (and relative URLs) are rejected before anything is
    // enqueued or a location is ever assigned.
    // clickAt coordinates must be real, finite, non-negative page pixels. NaN and
    // Infinity are typeof "number", so the shape check alone is not enough.
    if (s.verb === "clickAt") {
      for (const f of ["x", "y"]) {
        const n = s[f] as number;
        if (!Number.isFinite(n) || n < 0) {
          return { ok: false, error: `clickAt.${f} must be a finite non-negative number` };
        }
      }
    }
    // newTab opens a URL just like navigate does, so it takes the same scheme rule.
    if (s.verb === "navigate" || s.verb === "newTab") {
      let u: URL;
      try { u = new URL(s.url as string); } catch { return { ok: false, error: `${s.verb}.url must be an absolute URL` }; }
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return { ok: false, error: `${s.verb}.url scheme not allowed: ${u.protocol} (http/https only)` };
      }
    }
    if (s.verb === "switchTab" || s.verb === "closeTab") {
      const id = s.tabId as number;
      if (!Number.isInteger(id) || id < 0) return { ok: false, error: `${s.verb}.tabId must be a non-negative integer` };
    }
  }
  return { ok: true, steps: steps as ActionStep[] };
}
