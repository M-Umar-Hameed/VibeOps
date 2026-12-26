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
  read: {},
  navigate: { url: "string" },
  clickAt: { x: "number", y: "number" },
  tabs: {},
  newTab: { url: "string" },
  switchTab: { tabId: "number" },
  closeTab: { tabId: "number" },
  acceptDialogs: {},
  wait: { text: "string" },
  scroll: {}, // shape is "exactly one of ref|dy", checked below
};

// What an agent reads about the tools, over MCP and in the chat.
export const SNAPSHOT_DESCRIPTION = "Snapshot the connected browser (read-only): one line per element with ref, role, \"name\", =\"value\", [state] and @x,y, its centre in page pixels. instanceId optional when one browser is connected.";
export const ACT_DESCRIPTION = "Run mutating steps on a browser instance; requires an act grant for targetOrigin. Each step names its action under \"verb\", for example [{\"verb\":\"click\",\"ref\":\"ref12\"},{\"verb\":\"insert\",\"text\":\"x = 1\"}]. Actions: click {ref}; type {ref, text} replaces the text of a field; insert {text} types at the cursor of the focused element, use it after a click in a code editor; both keep line breaks and indentation; read {ref} gives the text or the value of an element, of a code editor the lines that it shows, read {} the text of the page; select {ref, option}; press {key}, also combinations such as \"Control+Enter\"; clickAt {x, y} in page pixels; scroll {ref} or {dy}; wait {text}; navigate {url}; newTab {url} opens it in a new active tab and gives its tabId, and later steps in the same batch run there; closeTab {tabId}; acceptDialogs {}. A question of the page (\"Delete it?\", unsaved text) is answered with Cancel and its text is in the answer; put acceptDialogs before the step to answer OK for the rest of the batch. navigate and newTab need an act grant for the DESTINATION origin (http/https only), closeTab for the site of that tab.";

const MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta"]);

function keyProblem(spec: string): string | null {
  const mods = spec === "+" ? [] : spec.split("+");
  const key = spec === "+" ? spec : mods.pop() ?? "";
  if (!key || mods.some((m) => !MODIFIERS.has(m))) {
    return `press.key "${spec}" is not a key - write combinations like Control+Enter, the modifiers are Control, Shift, Alt and Meta`;
  }
  const command = mods.includes("Control") || mods.includes("Meta");
  if (/^(copy|cut|paste)$/i.test(key) || (command && /^([cvx]|insert)$/i.test(key)) || (mods.includes("Shift") && /^(insert|delete)$/i.test(key))) {
    return "the browser link does not use the owner's clipboard - write text with type or insert";
  }
  return null;
}

const MAX_WORDS = 12;

/** Plain words for the owner's card. Typed text is never in them: only how many characters. */
export function stepWords(steps: readonly ActionStep[]): string[] {
  const chars = (t: unknown) => { const n = String(t ?? "").length; return `${n} character${n === 1 ? "" : "s"}`; };
  const words = steps.map((raw) => {
    const s = raw as Record<string, any>;
    switch (s.verb) {
      case "newTab": return `Open ${s.url} in a new tab`;
      case "navigate": return `Go to ${s.url}`;
      case "click": return `Click ${s.ref}`;
      case "type": return `Type ${chars(s.text)} into ${s.ref}`;
      case "insert": return `Type ${chars(s.text)}`;
      case "select": return `Choose an option in ${s.ref}`;
      case "press": return `Press ${s.key}`;
      case "clickAt": return `Click at ${s.x}, ${s.y}`;
      case "scroll": return "Scroll";
      case "wait": return "Wait for text to appear";
      case "switchTab": return `Switch to tab ${s.tabId}`;
      case "closeTab": return `Close tab ${s.tabId}`;
      case "acceptDialogs": return "Accept questions of the page";
      default: return "Read the page";
    }
  });
  if (words.length <= MAX_WORDS) return words;
  return [...words.slice(0, MAX_WORDS - 1), `and ${words.length - MAX_WORDS + 1} more steps`];
}

/** Origins that newTab and navigate steps lead to. */
export function destinationOrigins(steps: readonly ActionStep[]): string[] {
  const out: string[] = [];
  for (const raw of steps) {
    const s = raw as Record<string, any>;
    if (s.verb !== "newTab" && s.verb !== "navigate") continue;
    try { out.push(new URL(s.url).origin.toLowerCase()); } catch { /* validateSteps rejects it */ }
  }
  return out;
}

/** The steps for a log: typed text replaced by its length. */
export function maskTyped(steps: unknown): unknown {
  if (!Array.isArray(steps)) return steps;
  return steps.map((s) => s && typeof s === "object" && (s.verb === "type" || s.verb === "insert") && typeof s.text === "string"
    ? { ...s, text: `[${s.text.length} characters]` }
    : s);
}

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
    if (typeof s.verb !== "string") return { ok: false, error: 'each step names its action under "verb", for example {"verb":"click","ref":"ref12"}' };
    if (!(s.verb in SHAPES)) {
      return { ok: false, error: `there is no browser action called "${s.verb}" - use one of: click, type, insert, select, press, snapshot, screenshot, read, navigate, clickAt, tabs, newTab, switchTab, closeTab, acceptDialogs, wait, scroll` };
    }
    if (s.verb === "read") {
      for (const key of Object.keys(s)) {
        if (key !== "verb" && key !== "ref") return { ok: false, error: `unexpected field "${key}" on read step` };
      }
      if (s.ref !== undefined && typeof s.ref !== "string") return { ok: false, error: "read.ref must be a string" };
      continue;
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
    if (s.verb === "press") {
      const problem = keyProblem(s.key as string);
      if (problem) return { ok: false, error: problem };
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
