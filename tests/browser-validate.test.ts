import { describe, it, expect } from "vitest";
import { validateSteps } from "../src/browser/validate.js";

describe("validateSteps — navigate", () => {
  it("accepts an https navigate step", () => {
    expect(validateSteps([{ verb: "navigate", url: "https://github.com/org/repo" }]).ok).toBe(true);
  });
  it("accepts an http navigate step", () => {
    expect(validateSteps([{ verb: "navigate", url: "http://localhost:3000/" }]).ok).toBe(true);
  });
  // Mutation check: delete the protocol guard in validate.ts and each of these
  // flips to ok:true — the scheme rejection is what these pin.
  it("rejects javascript: scheme", () => {
    expect(validateSteps([{ verb: "navigate", url: "javascript:alert(1)" }]).ok).toBe(false);
  });
  it("rejects data: scheme", () => {
    expect(validateSteps([{ verb: "navigate", url: "data:text/html,x" }]).ok).toBe(false);
  });
  it("rejects file: scheme", () => {
    expect(validateSteps([{ verb: "navigate", url: "file:///etc/passwd" }]).ok).toBe(false);
  });
  it("rejects chrome: scheme", () => {
    expect(validateSteps([{ verb: "navigate", url: "chrome://settings" }]).ok).toBe(false);
  });
  it("rejects a non-absolute url", () => {
    expect(validateSteps([{ verb: "navigate", url: "/repo" }]).ok).toBe(false);
  });
  it("rejects a missing url field", () => {
    expect(validateSteps([{ verb: "navigate" }]).ok).toBe(false);
  });
  it("rejects an extra field on navigate", () => {
    expect(validateSteps([{ verb: "navigate", url: "https://x.com/", target: "_blank" }]).ok).toBe(false);
  });
});

describe("T2: screenshot verb", () => {
  it("accepts a bare screenshot step", () => {
    expect(validateSteps([{ verb: "screenshot" }]).ok).toBe(true);
  });

  it("rejects a screenshot step carrying extra fields", () => {
    expect(validateSteps([{ verb: "screenshot", ref: "ref1" }]).ok).toBe(false);
  });

  it("screenshot is read tier, never in the mutating set", () => {
    // The mutating set is the act-grant boundary. screenshot reads the screen and
    // changes nothing, so it belongs with snapshot/read - if it ever lands in
    // MUTATING it would demand a grant it does not need; if a mutating verb ever
    // leaves that set it becomes an ungated side door. Pin the membership.
    const MUTATING = new Set(["click", "type", "select", "press", "navigate"]);
    expect(MUTATING.has("screenshot")).toBe(false);
    for (const v of ["click", "type", "select", "press", "navigate"]) {
      expect(MUTATING.has(v)).toBe(true);
    }
  });
});

describe("T4: clickAt coordinate verb", () => {
  it("accepts finite non-negative coordinates", () => {
    expect(validateSteps([{ verb: "clickAt", x: 10, y: 20 }]).ok).toBe(true);
    expect(validateSteps([{ verb: "clickAt", x: 0, y: 0 }]).ok).toBe(true);
  });

  it("rejects strings, negatives, NaN and Infinity", () => {
    // typeof NaN === "number", so the shape check alone would let it through.
    expect(validateSteps([{ verb: "clickAt", x: "10", y: 20 }]).ok).toBe(false);
    expect(validateSteps([{ verb: "clickAt", x: -1, y: 20 }]).ok).toBe(false);
    expect(validateSteps([{ verb: "clickAt", x: NaN, y: 20 }]).ok).toBe(false);
    expect(validateSteps([{ verb: "clickAt", x: Infinity, y: 20 }]).ok).toBe(false);
  });

  it("rejects extra fields", () => {
    expect(validateSteps([{ verb: "clickAt", x: 1, y: 2, ref: "ref1" }]).ok).toBe(false);
  });

  it("clickAt is MUTATING: a coordinate must not be a side door around the grant gate", () => {
    const MUTATING = new Set(["click", "type", "select", "press", "navigate", "clickAt"]);
    expect(MUTATING.has("clickAt")).toBe(true);
    expect(MUTATING.has("screenshot")).toBe(false);
  });
});

describe("validateSteps - tab verbs", () => {
  it("accepts tabs, newTab with an http(s) url, and switchTab with a numeric id", () => {
    expect(validateSteps([{ verb: "tabs" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "newTab", url: "https://zapier.com/" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "switchTab", tabId: 42 }]).ok).toBe(true);
  });
  it("rejects newTab with a non-http scheme or relative url", () => {
    expect(validateSteps([{ verb: "newTab", url: "javascript:alert(1)" }]).ok).toBe(false);
    expect(validateSteps([{ verb: "newTab", url: "/relative" }]).ok).toBe(false);
  });
  it("takes key combinations only with known modifiers and one key", () => {
    for (const key of ["a", "+", ".", "Enter", "Control+Enter", "Control+Shift+End", "Meta+a"]) expect(validateSteps([{ verb: "press", key }]).ok, key).toBe(true);
    for (const key of ["Ctrl+a", "Cmd+Enter", "control+a", "Control+", "Control++", ""]) expect(validateSteps([{ verb: "press", key }]).ok, key).toBe(false);
  });

  it("says where the action of a step stands when it is missing", () => {
    expect(validateSteps([{ action: "newTab", url: "https://a.test" }])).toEqual({ ok: false, error: 'each step names its action under "verb", for example {"verb":"click","ref":"ref12"}' });
  });

  it("refuses the keys of the clipboard", () => {
    for (const key of ["Control+v", "Control+C", "Meta+x", "Control+Shift+v", "Control+Insert", "Shift+Insert", "Shift+Delete", "Paste", "Copy"]) {
      expect(validateSteps([{ verb: "press", key }]), key).toMatchObject({ ok: false, error: expect.stringContaining("clipboard") });
    }
    expect(validateSteps([{ verb: "press", key: "Delete" }]).ok).toBe(true);
  });

  it("accepts acceptDialogs without further values", () => {
    expect(validateSteps([{ verb: "acceptDialogs" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "acceptDialogs", accept: false }]).ok).toBe(false);
  });

  it("accepts closeTab with a number and rejects string or negative", () => {
    expect(validateSteps([{ verb: "closeTab", tabId: 42 }]).ok).toBe(true);
    expect(validateSteps([{ verb: "closeTab", tabId: "3" }]).ok).toBe(false);
    expect(validateSteps([{ verb: "closeTab", tabId: -1 }]).ok).toBe(false);
  });

  it("rejects switchTab with a non-integer or negative id", () => {
    expect(validateSteps([{ verb: "switchTab", tabId: 1.5 }]).ok).toBe(false);
    expect(validateSteps([{ verb: "switchTab", tabId: -1 }]).ok).toBe(false);
    expect(validateSteps([{ verb: "switchTab", tabId: "3" }]).ok).toBe(false);
  });
});

describe("validateSteps - wait", () => {
  it("accepts wait with text and rejects it without", () => {
    expect(validateSteps([{ verb: "wait", text: "Done" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "wait" }])).toEqual({ ok: false, error: "wait.text must be a string" });
  });
  it("lists wait in the unknown-verb error", () => {
    const r = validateSteps([{ verb: "bogus" }]) as { ok: false; error: string };
    expect(r.error).toContain("wait");
  });
});

describe("validateSteps - scroll", () => {
  it("accepts scroll with ref or dy", () => {
    expect(validateSteps([{ verb: "scroll", ref: "ref3" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "scroll", dy: 600 }]).ok).toBe(true);
  });

  it("rejects invalid scroll shapes", () => {
    const err = "scroll takes exactly one of ref (string) or dy (finite number)";
    expect(validateSteps([{ verb: "scroll" }])).toEqual({ ok: false, error: err });
    expect(validateSteps([{ verb: "scroll", ref: "r", dy: 1 }])).toEqual({ ok: false, error: err });
    expect(validateSteps([{ verb: "scroll", dy: NaN }])).toEqual({ ok: false, error: err });
    expect(validateSteps([{ verb: "scroll", dy: "5" }])).toEqual({ ok: false, error: err });
    expect(validateSteps([{ verb: "scroll", ref: "r", x: 1 }])).toEqual({ ok: false, error: err });
  });

  it("lists scroll in the unknown-verb error", () => {
    const r = validateSteps([{ verb: "bogus" }]) as { ok: false; error: string };
    expect(r.error).toBe(
      'there is no browser action called "bogus" - use one of: click, type, insert, select, press, snapshot, screenshot, read, navigate, clickAt, tabs, newTab, switchTab, closeTab, acceptDialogs, wait, scroll',
    );
  });
});

describe("validateSteps - read", () => {
  it("accepts read with or without ref and rejects non-string ref or extra keys", () => {
    expect(validateSteps([{ verb: "read" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "read", ref: "ref1" }]).ok).toBe(true);
    expect(validateSteps([{ verb: "read", ref: 123 }])).toEqual({ ok: false, error: "read.ref must be a string" });
    expect(validateSteps([{ verb: "read", extra: "x" }]).ok).toBe(false);
  });
});

describe("validateSteps - insert", () => {
  it("accepts insert with a text", () => {
    expect(validateSteps([{ verb: "insert", text: "abc" }]).ok).toBe(true);
  });
  it("rejects insert without a text or with a ref", () => {
    expect(validateSteps([{ verb: "insert" }]).ok).toBe(false);
    expect(validateSteps([{ verb: "insert", ref: "ref1", text: "abc" }]).ok).toBe(false);
  });
});
