import { describe, it, expect, vi } from "vitest";
import { JSDOM } from "jsdom";
import { executeSteps, WAIT_TUNING, PASTE_TUNING } from "../extension/execute.js";
import { buildSnapshot } from "../extension/snapshot.js";

describe("stable refs", () => {
  const page = () => domAt('<button id="a">A</button><button id="b">B</button>', "https://github.com/");

  it("click keeps target ref after inserting element before it and reports on", async () => {
    const doc = page();
    const refB = buildSnapshot(doc, "inst1").nodes.find((n: any) => n.name === "B")!.ref;
    const hits: string[] = [];
    for (const id of ["a", "b"]) doc.getElementById(id)!.addEventListener("click", () => hits.push(id));
    const c = doc.createElement("button");
    c.id = "c";
    c.textContent = "C";
    c.addEventListener("click", () => hits.push("c"));
    doc.body.insertBefore(c, doc.getElementById("a"));
    const result = await executeSteps(doc, [{ verb: "click", ref: refB }], "act", "https://github.com");
    expect(hits).toEqual(["b"]);
    expect(result.results[0]).toEqual({ ok: true, on: 'button "B"' });
  });

  it("a removed element's ref is stale_ref", async () => {
    const doc = page();
    const refB = buildSnapshot(doc, "inst1").nodes.find((n: any) => n.name === "B")!.ref;
    doc.getElementById("b")!.remove();
    const result = await executeSteps(doc, [{ verb: "click", ref: refB }], "act", "https://github.com");
    expect(result.results[0]).toMatchObject({ ok: false, code: "stale_ref" });
  });
});

function dom(html: string) {
  return new JSDOM(html).window.document;
}

function domAt(html: string, url: string) {
  return new JSDOM(html, { url }).window.document;
}

// Replace location.assign with a plain stub so assign() is observable and origin is
// controllable — jsdom's real location.assign is a no-op that never changes href.
function stubLocation(doc: any, origin: string, assign: (u: string) => void) {
  const sym = Object.getOwnPropertySymbols(doc)[0];
  if (sym && doc[sym]?._location) {
    doc[sym]._location.assign = assign;
  }
}

describe("executeSteps", () => {
  it("read returns node text", async () => {
    const doc = dom('<button id="b1">Hello</button>');
    const result = (await executeSteps(doc, [{ verb: "read", ref: "ref1" }])) as any;
    expect(result.results[0]).toEqual({ ok: true, value: "Hello" });
    expect(result.snapshot.nodes).toBeDefined();
    expect(Array.isArray(result.snapshot.nodes)).toBe(true);
  });

  it("trailing snapshot present on failure", async () => {
    const doc = dom("<button>X</button>");
    const result = (await executeSteps(doc, [{ verb: "read", ref: "BOGUS" }])) as any;
    expect(result.results[0].ok).toBe(false);
    expect(result.snapshot).toBeDefined();
    expect(Array.isArray(result.snapshot.nodes)).toBe(true);
  });

  it("stops on first failure (mutation check)", async () => {
    const doc = dom("<button>X</button>");
    const result = await executeSteps(doc, [
      { verb: "read", ref: "BOGUS" },
      { verb: "read", ref: "ref1" },
    ]);
    expect(result.results.length).toBe(1);
    expect(result.results[0].ok).toBe(false);
  });

  it("snapshot step returns ok:true", async () => {
    const doc = dom("<button>X</button>");
    const result = await executeSteps(doc, [{ verb: "snapshot" }]);
    expect(result.results[0]).toEqual({ ok: true });
    expect(result.snapshot).toBeDefined();
  });

  describe("mutating verbs — grant + origin gated", () => {
    it("refuses without a grant, DOM unchanged, names the origin", async () => {
      const doc = domAt('<input type="text" value="original">', "https://github.com/");
      const input = doc.querySelector("input") as any;
      const result = await executeSteps(doc, [{ verb: "type", ref: "ref1", text: "injected" }], undefined, undefined);
      expect(result.results[0]).toEqual({ ok: false, error: "no act grant for https://github.com", code: "no_grant" });
      expect(input.value).toBe("original");
    });

    it("refuses on origin mismatch even with grant act (extension-side mutation check)", async () => {
      const doc = domAt('<input type="text" value="original">', "https://evil.com/");
      const input = doc.querySelector("input") as any;
      const result = await executeSteps(doc, [{ verb: "type", ref: "ref1", text: "injected" }], "act", "https://github.com");
      expect(result.results[0].ok).toBe(false);
      expect((result.results[0] as any).error).toContain("https://evil.com");
      expect((result.results[0] as any).error).toContain("https://github.com");
      expect(input.value).toBe("original");
    });

    it("executes click when grant act and origin matches", async () => {
      const doc = domAt('<button id="b1">Go</button>', "https://github.com/");
      let clicked = false;
      doc.querySelector("#b1")!.addEventListener("click", () => { clicked = true; });
      const result = await executeSteps(doc, [{ verb: "click", ref: "ref1" }], "act", "https://github.com");
      expect(result.results[0]).toEqual({ ok: true, on: 'button "Go"' });
      expect(clicked).toBe(true);
    });

    it("executes type (value + input/change) when grant act and origin matches", async () => {
      const doc = domAt('<input type="text" value="">', "https://github.com/");
      const input = doc.querySelector("input") as any;
      let changed = false;
      input.addEventListener("change", () => { changed = true; });
      const result = await executeSteps(doc, [{ verb: "type", ref: "ref1", text: "hello" }], "act", "https://github.com");
      expect(result.results[0]).toEqual({ ok: true });
      expect(input.value).toBe("hello");
      expect(changed).toBe(true);
    });

    it("executes type through prototype value setter on tracked inputs", async () => {
      const doc = domAt('<input type="text" value="">', "https://github.com/");
      const view = doc.defaultView as any;
      const input = doc.querySelector("input") as any;
      const native = Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")!;
      let tracked = "";
      Object.defineProperty(input, "value", {
        configurable: true,
        get() { return native.get!.call(this); },
        set(v) { tracked = v; native.set!.call(this, v); },
      });
      let seen: string | null = null;
      input.addEventListener("input", () => {
        if (input.value !== tracked) seen = input.value;
      });
      await executeSteps(doc, [{ verb: "type", ref: "ref1", text: "hello" }], "act", "https://github.com");
      expect(seen).toBe("hello");
      expect(doc.activeElement).toBe(input);
    });

    it("executes type on a non-contenteditable role=textbox div without throwing", async () => {
      const doc = domAt('<div role="textbox"></div>', "https://github.com/");
      const div = doc.querySelector("div") as any;
      let changed = false;
      div.addEventListener("change", () => { changed = true; });
      const result = await executeSteps(doc, [{ verb: "type", ref: "ref1", text: "hello" }], "act", "https://github.com");
      expect(result.results[0]).toEqual({ ok: true });
      expect(div.value).toBe("hello");
      expect(changed).toBe(true);
    });

    it("executes clickAt when grant act and origin matches", async () => {
      const doc = domAt('<button id="b">Go</button>', "https://github.com/");
      (doc as any).elementFromPoint = () => doc.querySelector("#b");
      let clicked = false;
      doc.querySelector("#b")!.addEventListener("click", () => { clicked = true; });
      const result = await executeSteps(doc, [{ verb: "clickAt", x: 1, y: 1 }], "act", "https://github.com");
      expect(result.results[0]).toEqual({ ok: true });
      expect(clicked).toBe(true);
    });

    it("refuses clickAt without a grant with no_grant, not unsupported_verb", async () => {
      const doc = domAt('<button id="b">Go</button>', "https://github.com/");
      const result = await executeSteps(doc, [{ verb: "clickAt", x: 1, y: 1 }], undefined, undefined);
      expect((result.results[0] as any).code).toBe("no_grant");
    });

    it("executes click on role=option with mousedown, mouseup, and click events", async () => {
      const doc = domAt('<div role="option">Free</div>', "https://github.com/");
      const opt = doc.querySelector('[role="option"]') as any;
      const events: string[] = [];
      for (const t of ["mousedown", "mouseup", "click"]) {
        opt.addEventListener(t, () => events.push(t));
      }
      const result = await executeSteps(doc, [{ verb: "click", ref: "ref1" }], "act", "https://github.com");
      expect(result.results[0]).toEqual({ ok: true, on: 'option "Free"' });
      expect(events).toEqual(["mousedown", "mouseup", "click"]);
    });
  });

  describe("navigate — grant + destination-origin gated", () => {
    it("refuses without an act grant, location untouched", async () => {
      const doc = domAt("<button>Go</button>", "https://github.com/");
      const assign = vi.fn();
      stubLocation(doc, "https://github.com", assign);
      const result = await executeSteps(doc, [{ verb: "navigate", url: "https://github.com/x" }], undefined, undefined);
      expect(result.results[0].ok).toBe(false);
      expect(assign).not.toHaveBeenCalled();
    });

    it("refuses when destination origin != targetOrigin, without touching location", async () => {
      const doc = domAt("<button>Go</button>", "https://github.com/");
      const assign = vi.fn();
      stubLocation(doc, "https://github.com", assign);
      const result = await executeSteps(doc, [{ verb: "navigate", url: "https://evil.com/x" }], "act", "https://github.com");
      expect(result.results[0].ok).toBe(false);
      expect((result.results[0] as any).error).toContain("https://evil.com");
      expect(assign).not.toHaveBeenCalled();
    });

    it("granted navigate assigns location; subsequent step runs against the loaded document", async () => {
      const doc = domAt('<button id="start">Start</button>', "https://github.com/");
      const view = doc.defaultView as any;
      const assign = vi.fn((_url: string) => {
        // simulate the destination page loading into the tab, then fire load
        doc.body.innerHTML = '<button id="dest">Repo</button>';
        setTimeout(() => view.dispatchEvent(new view.Event("load")), 0);
      });
      stubLocation(doc, "https://github.com", assign);
      const result = await executeSteps(
        doc,
        [{ verb: "navigate", url: "https://github.com/org/repo" }, { verb: "read", ref: "ref2" }],
        "act",
        "https://github.com",
      );
      expect(assign).toHaveBeenCalledWith("https://github.com/org/repo");
      expect(result.results[0]).toEqual({ ok: true });
      expect(result.results[1]).toEqual({ ok: true, value: "Repo" });
    });
  });

  it("hostile read returns literal value", async () => {
    const doc = dom("<button>`$&#123;x&#125;` &lt;script&gt;</button>");
    const result = (await executeSteps(doc, [{ verb: "read", ref: "ref1" }])) as any;
    expect(result.results[0].value).toBe("`${x}` <script>");
  });

  it("read trims whitespace", async () => {
    const doc = dom("<button>  spaced  </button>");
    const result = (await executeSteps(doc, [{ verb: "read", ref: "ref1" }])) as any;
    expect(result.results[0].value).toBe("spaced");
  });

  it("read without a ref gives the text of the page, also from shadow roots", async () => {
    const doc = dom("<body><p>Main text</p><x-empty></x-empty><x-a></x-a><x-b></x-b></body>");
    doc.querySelector("x-empty")!.attachShadow({ mode: "open" }).innerHTML = "   ";
    const sa = doc.querySelector("x-a")!.attachShadow({ mode: "open" });
    sa.innerHTML = '<style>.a{color:red}</style>Plain<span>Shadow A</span><i style="display:none">hidden</i><x-nested></x-nested>';
    sa.querySelector("x-nested")!.attachShadow({ mode: "open" }).innerHTML = "<span>Nested</span>";
    doc.querySelector("x-b")!.attachShadow({ mode: "open" }).innerHTML = "<span>Shadow B</span>";
    const result = (await executeSteps(doc, [{ verb: "read" }])) as any;
    expect(result.results[0]).toEqual({ ok: true, value: "Main text\nPlain\nShadow A\nNested\nShadow B" });
  });

  it("wait finds a text that stands behind the part that read shows", async () => {
    const doc = dom(`<body><p>${"a".repeat(20500)}</p><p>the end</p></body>`);
    expect(((await executeSteps(doc, [{ verb: "wait", text: "the end" }])) as any).results[0]).toEqual({ ok: true });
  });

  it("a very long page text is cut and says so", async () => {
    const long = "a".repeat(20500);
    const doc = dom(`<body><p>${long}</p></body>`);
    const result = (await executeSteps(doc, [{ verb: "read" }])) as any;
    expect(result.results[0]).toEqual({ ok: true, value: `${"a".repeat(20000)} (20000 of 20500 characters)` });
  });
});

describe("rich editors and real key events", () => {
  it("type into a contenteditable editor inserts the text and fires input", async () => {
    const doc = domAt('<div id="ed" contenteditable="true" role="textbox"></div>', "https://github.com");
    const seen: string[] = [];
    doc.getElementById("ed")!.addEventListener("input", (e: any) => seen.push(e.inputType ?? "input"));
    const result = (await executeSteps(doc, [{ verb: "type", ref: "ref1", text: "what is vibeops" }], "act", "https://github.com")) as any;
    expect(result.results[0]).toEqual({ ok: true });
    expect(doc.getElementById("ed")!.textContent).toBe("what is vibeops");
    expect(seen.length).toBeGreaterThan(0);
  });

  it("press dispatches keydown, keypress and keyup with code and keyCode on the focused element", async () => {
    const doc = domAt('<div id="ed" contenteditable="true" role="textbox"></div>', "https://github.com");
    const ed = doc.getElementById("ed") as any;
    ed.focus();
    const events: any[] = [];
    for (const t of ["keydown", "keypress", "keyup"]) ed.addEventListener(t, (e: any) => events.push({ t, key: e.key, code: e.code, keyCode: e.keyCode }));
    const result = (await executeSteps(doc, [{ verb: "press", key: "Enter" }], "act", "https://github.com")) as any;
    expect(result.results[0]).toEqual({ ok: true });
    expect(events.map((e) => e.t)).toEqual(["keydown", "keypress", "keyup"]);
    expect(events[0]).toMatchObject({ key: "Enter", code: "Enter", keyCode: 13 });
  });

  it("press Enter inside a form input submits the form when nobody prevents it", async () => {
    const doc = domAt('<form id="f"><input id="q" type="text" /></form>', "https://github.com");
    const form = doc.getElementById("f") as any;
    let submitted = 0;
    form.requestSubmit = () => { submitted++; };
    (doc.getElementById("q") as any).focus();
    await executeSteps(doc, [{ verb: "press", key: "Enter" }], "act", "https://github.com");
    expect(submitted).toBe(1);
  });

  it("press Enter does not submit when a handler prevents the keydown", async () => {
    const doc = domAt('<form id="f"><input id="q" type="text" /></form>', "https://github.com");
    const form = doc.getElementById("f") as any;
    let submitted = 0;
    form.requestSubmit = () => { submitted++; };
    const q = doc.getElementById("q") as any;
    q.addEventListener("keydown", (e: any) => e.preventDefault());
    q.focus();
    await executeSteps(doc, [{ verb: "press", key: "Enter" }], "act", "https://github.com");
    expect(submitted).toBe(0);
  });

  it("press Control Enter in a form input dispatches keydown with ctrlKey true and key Enter without submitting", async () => {
    const doc = domAt('<form id="f"><input id="q" type="text" /></form>', "https://github.com");
    const form = doc.getElementById("f") as any;
    let submitted = 0;
    form.requestSubmit = () => { submitted++; };
    const q = doc.getElementById("q") as any;
    const seen: any[] = [];
    q.addEventListener("keydown", (e: any) => {
      seen.push({ key: e.key, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, shiftKey: e.shiftKey });
    });
    q.focus();
    const result = (await executeSteps(doc, [{ verb: "press", key: "Control+Enter" }], "act", "https://github.com")) as any;
    expect(result.results[0]).toEqual({ ok: true });
    expect(seen).toEqual([{ key: "Enter", ctrlKey: true, altKey: false, metaKey: false, shiftKey: false }]);
    expect(submitted).toBe(0);
  });
  it("failures carry stable codes", async () => {
    const doc = domAt("<button>X</button>", "https://github.com/");
    const stale = (await executeSteps(doc, [{ verb: "read", ref: "BOGUS" }])) as any;
    expect(stale.results[0].code).toBe("stale_ref");
    const noGrant = (await executeSteps(doc, [{ verb: "click", ref: "ref1" }])) as any;
    expect(noGrant.results[0].code).toBe("no_grant");
    const unknown = (await executeSteps(doc, [{ verb: "bogusverb" }], "act", "https://github.com")) as any;
    expect(unknown.results[0].code).toBe("unsupported_verb");
    expect(unknown.results[0].error).toBe(
      'this extension build does not support the action "bogusverb" - update the extension from the latest release'
    );
  });
  it("wait succeeds when text appears and times out with a code otherwise", async () => {
    const saved = { ...WAIT_TUNING };
    WAIT_TUNING.timeoutMs = 300;
    try {
      const doc = dom("<body><p>Loading</p></body>");
      setTimeout(() => { doc.body.append("Done"); }, 50);
      const ok = (await executeSteps(doc, [{ verb: "wait", text: "Done" }])) as any;
      expect(ok.results[0]).toEqual({ ok: true });
      const never = (await executeSteps(dom("<body>x</body>"), [{ verb: "wait", text: "Nope" }])) as any;
      expect(never.results[0].ok).toBe(false);
      expect(never.results[0].code).toBe("wait_timeout");
    } finally {
      Object.assign(WAIT_TUNING, saved);
    }
  });
  it("wait returns as soon as the text appears", async () => {
    const saved = { ...WAIT_TUNING };
    WAIT_TUNING.timeoutMs = 10000;
    try {
      const doc = dom("<body><p>Loading</p></body>");
      setTimeout(() => { doc.body.append("Done"); }, 20);
      const t0 = performance.now();
      const ok = (await executeSteps(doc, [{ verb: "wait", text: "Done" }])) as any;
      const elapsed = performance.now() - t0;
      console.log(JSON.stringify({ waitElapsedMs: Math.round(elapsed) }));
      expect(ok.results[0]).toEqual({ ok: true });
      expect(elapsed).toBeLessThan(80);
    } finally {
      Object.assign(WAIT_TUNING, saved);
    }
  });
  it("wait sees text revealed by toggling an attribute", async () => {
    const saved = { ...WAIT_TUNING };
    WAIT_TUNING.timeoutMs = 2000;
    try {
      const doc = dom('<body><p id="m" hidden>Secret</p></body>');
      const m = doc.getElementById("m")!;
      // jsdom has no innerText; emulate Chrome, which omits hidden text.
      Object.defineProperty(doc.body, "innerText", { get: () => (m.hasAttribute("hidden") ? "" : "Secret") });
      setTimeout(() => m.removeAttribute("hidden"), 20);
      const t0 = performance.now();
      const ok = (await executeSteps(doc, [{ verb: "wait", text: "Secret" }])) as any;
      expect(ok.results[0]).toEqual({ ok: true });
      expect(performance.now() - t0).toBeLessThan(500);
    } finally {
      Object.assign(WAIT_TUNING, saved);
    }
  });
  it("wait timeout leaves no observer running", async () => {
    const saved = { ...WAIT_TUNING };
    WAIT_TUNING.timeoutMs = 50;
    try {
      const doc = dom("<body>x</body>");
      const spy = vi.spyOn((doc.defaultView as any).MutationObserver.prototype, "disconnect");
      const never = (await executeSteps(doc, [{ verb: "wait", text: "Nope" }])) as any;
      expect(never.results[0].code).toBe("wait_timeout");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(WAIT_TUNING, saved);
    }
  });
  it("wait finds a text that stands only in the name of a button", async () => {
    const saved = { ...WAIT_TUNING };
    WAIT_TUNING.timeoutMs = 2000;
    try {
      const doc = dom('<body><button id="b" aria-label="Saving"></button></body>');
      setTimeout(() => { doc.getElementById("b")!.setAttribute("aria-label", "All changes saved"); }, 20);
      const ok = (await executeSteps(doc, [{ verb: "wait", text: "All changes saved" }])) as any;
      expect(ok.results[0]).toEqual({ ok: true });
    } finally {
      Object.assign(WAIT_TUNING, saved);
    }
  });
});

describe("trusted click across roots", () => {
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top });
  it("trusted click on a shadow element hit-tests inside its shadow root", async () => {
    const doc = domAt('<div id="host"></div>', "https://a.test/");
    const host = doc.getElementById("host") as any;
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = "<button>S</button>";
    const btn = root.querySelector("button") as any;
    btn.getBoundingClientRect = () => box(10, 20, 100, 40);
    root.elementFromPoint = () => btn;
    (doc as any).elementFromPoint = () => host;
    const res = (await executeSteps(doc, [{ verb: "click", ref: "ref1" }], "act", "https://a.test", { trusted: true })) as any;
    expect(res.results[0].cdp.verb).toBe("click");
  });
  it("trusted click on a framed element offsets by the frame rect", async () => {
    const doc = domAt('<iframe id="f"></iframe>', "https://a.test/");
    const iframe = doc.getElementById("f") as any;
    const fd = iframe.contentDocument;
    fd.body.innerHTML = "<button>F</button>";
    const btn = fd.querySelector("button");
    btn.getBoundingClientRect = () => box(10, 20, 100, 40);
    fd.elementFromPoint = () => btn;
    iframe.getBoundingClientRect = () => box(0, 100, 300, 150);
    (doc as any).elementFromPoint = () => iframe;
    const res = (await executeSteps(doc, [{ verb: "click", ref: "ref1" }], "act", "https://a.test", { trusted: true })) as any;
    expect(res.results[0].cdp).toEqual({ verb: "click", x: 60, y: 140 });
  });
});

describe("scroll verb and scrollIntoView centering", () => {
  it("scroll by ref calls scrollIntoView with center block", async () => {
    const doc = dom('<button id="b">A</button>');
    const btn = doc.querySelector("#b") as any;
    btn.scrollIntoView = vi.fn();
    const result = await executeSteps(doc, [{ verb: "scroll", ref: "ref1" }]);
    expect(result.results[0]).toEqual({ ok: true });
    expect(btn.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  });

  it("scroll by dy calls scrollBy with 0, dy", async () => {
    const doc = dom('<button id="b">A</button>');
    const view = doc.defaultView as any;
    view.scrollBy = vi.fn();
    const result = await executeSteps(doc, [{ verb: "scroll", dy: 500 }]);
    expect(result.results[0]).toEqual({ ok: true });
    expect(view.scrollBy).toHaveBeenCalledWith(0, 500);
  });

  it("scroll with stale ref returns stale_ref", async () => {
    const doc = dom('<button id="b">A</button>');
    const result = await executeSteps(doc, [{ verb: "scroll", ref: "BOGUS" }]);
    expect((result.results[0] as any).code).toBe("stale_ref");
  });

  it("click and type call scrollIntoView({ block: 'center' }) on target", async () => {
    const doc = domAt('<button id="b">Go</button><input id="i" type="text">', "https://github.com/");
    const btn = doc.querySelector("#b") as any;
    const input = doc.querySelector("#i") as any;
    btn.scrollIntoView = vi.fn();
    input.scrollIntoView = vi.fn();
    await executeSteps(doc, [{ verb: "click", ref: "ref1" }], "act", "https://github.com");
    expect(btn.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    await executeSteps(doc, [{ verb: "type", ref: "ref2", text: "hi" }], "act", "https://github.com");
    expect(input.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  });
});

describe("trusted mode (CDP prepare)", () => {
  it("click prepares CDP coordinates, does not call click listener, stops early, and returns null snapshot", async () => {
    const doc = domAt('<button id="b1">Go</button><button id="b2">Read me</button>', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    (doc as any).elementFromPoint = () => btn;
    btn.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 });
    let clicked = false;
    btn.addEventListener("click", () => { clicked = true; });
    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }, { verb: "read", ref: "ref2" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results.length).toBe(1);
    expect(out.results[0]).toEqual({ ok: true, on: 'button "Go"', cdp: { verb: "click", x: 60, y: 40 } });
    expect(clicked).toBe(false);
    expect(out.snapshot).toBeNull();
  });

  it("covered target returns not_hittable and does not fire click listener", async () => {
    const doc = domAt('<button id="b1">Go</button><div id="overlay">Over</div>', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    const overlay = doc.querySelector("#overlay") as any;
    (doc as any).elementFromPoint = () => overlay;
    btn.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 });
    let clicked = false;
    btn.addEventListener("click", () => { clicked = true; });
    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results.length).toBe(1);
    expect(out.results[0]).toEqual({
      ok: false,
      error: "element ref1 is covered at (60,40) by <div> - scroll, close the overlay, or take a fresh snapshot",
      code: "not_hittable",
    });
    expect(out.results[0].cdp).toBeUndefined();
    expect(clicked).toBe(false);
  });

  it("hit on a child element counts as hittable and returns cdp", async () => {
    const doc = domAt('<button id="b1"><span id="s1">Go</span></button>', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    const span = doc.querySelector("#s1") as any;
    (doc as any).elementFromPoint = () => span;
    btn.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 });
    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results.length).toBe(1);
    expect(out.results[0]).toEqual({ ok: true, on: 'button "Go"', cdp: { verb: "click", x: 60, y: 40 } });
  });

  it("elementFromPoint returning null returns not_hittable", async () => {
    const doc = domAt('<button id="b1">Go</button>', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    (doc as any).elementFromPoint = () => null;
    btn.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 });
    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results.length).toBe(1);
    expect(out.results[0]).toEqual({
      ok: false,
      error: "element ref1 is covered at (60,40) - scroll, close the overlay, or take a fresh snapshot",
      code: "not_hittable",
    });
  });

  it("click with zero-size rect falls back to synthetic", async () => {
    const doc = domAt('<button id="b1">Go</button>', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    let clicked = false;
    btn.addEventListener("click", () => { clicked = true; });
    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(clicked).toBe(true);
    expect(out.results[0]).toEqual({ ok: true, on: 'button "Go"' });
    expect(out.results[0].cdp).toBeUndefined();
  });

  it("type into input prepares CDP type, focuses element, selects content, keeps value", async () => {
    const doc = domAt('<input type="text" value="old">', "https://github.com/");
    const input = doc.querySelector("input") as any;
    const out = (await executeSteps(
      doc,
      [{ verb: "type", ref: "ref1", text: "new" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "type", text: "new" } });
    expect(doc.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(3);
    expect(input.value).toBe("old");
  });

  it("trusted type without grant returns no_grant without cdp field and leaves value unchanged", async () => {
    const doc = domAt('<input type="text" value="old">', "https://github.com/");
    const input = doc.querySelector("input") as any;
    const out = (await executeSteps(
      doc,
      [{ verb: "type", ref: "ref1", text: "new" }],
      undefined,
      undefined,
      { trusted: true }
    )) as any;
    expect(out.results[0].code).toBe("no_grant");
    expect(out.results[0].cdp).toBeUndefined();
    expect(input.value).toBe("old");
  });

  it("insert puts text at the cursor of a focused textarea without clearing existing text", async () => {
    const doc = domAt("<textarea>ab</textarea>", "https://github.com/");
    const ta = doc.querySelector("textarea") as any;
    ta.focus();
    ta.selectionStart = 1;
    ta.selectionEnd = 1;
    let fired = 0;
    ta.addEventListener("input", () => fired++);
    const out = (await executeSteps(doc, [{ verb: "insert", text: "XY" }], "act", "https://github.com")) as any;
    expect(out.results[0]).toEqual({ ok: true });
    expect(ta.value).toBe("aXYb");
    expect(fired).toBeGreaterThan(0);
  });

  it("insert without a focused element is refused with no_focus and changes nothing", async () => {
    for (const opts of [undefined, { trusted: true }]) {
      const doc = domAt("<textarea>ab</textarea>", "https://github.com/");
      const out = (await executeSteps(doc, [{ verb: "insert", text: "X" }], "act", "https://github.com", opts as any)) as any;
      expect(out.results[0].code).toBe("no_focus");
      expect((doc.querySelector("textarea") as any).value).toBe("ab");
    }
  });

  it("insert without an act grant is refused with no_grant", async () => {
    const doc = domAt("<textarea>ab</textarea>", "https://github.com/");
    const ta = doc.querySelector("textarea") as any;
    ta.focus();
    const out = (await executeSteps(doc, [{ verb: "insert", text: "x" }], undefined, undefined)) as any;
    expect(out.results[0].code).toBe("no_grant");
    expect(ta.value).toBe("ab");
  });

  it("trusted insert on a focused element returns cdp insert", async () => {
    const doc = domAt("<textarea>ab</textarea>", "https://github.com/");
    (doc.querySelector("textarea") as any).focus();
    const out = (await executeSteps(doc, [{ verb: "insert", text: "x" }], "act", "https://github.com", { trusted: true })) as any;
    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "insert", text: "x" } });
  });

  it("trusted click on origin mismatch returns origin_mismatch without cdp", async () => {
    const doc = domAt('<button id="b1">Go</button>', "https://evil.com/");
    const btn = doc.querySelector("#b1") as any;
    btn.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 });
    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results[0].code).toBe("origin_mismatch");
    expect(out.results[0].cdp).toBeUndefined();
  });

  it("press Enter prepares CDP press without dispatching keydown", async () => {
    const doc = domAt('<input type="text">', "https://github.com/");
    const input = doc.querySelector("input") as any;
    input.focus();
    let keydownDispatched = false;
    input.addEventListener("keydown", () => { keydownDispatched = true; });
    const out = (await executeSteps(
      doc,
      [{ verb: "press", key: "Enter" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "press", key: "Enter" } });
    expect(keydownDispatched).toBe(false);
  });

  it("scroll dy prepares CDP scroll while scroll ref returns ok:true without cdp", async () => {
    const doc = domAt('<button id="b1">Go</button>', "https://github.com/");
    const view = doc.defaultView as any;
    const outDy = (await executeSteps(
      doc,
      [{ verb: "scroll", dy: 300 }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(outDy.results[0]).toEqual({
      ok: true,
      cdp: { verb: "scroll", dy: 300, w: view.innerWidth, h: view.innerHeight },
    });

    const outRef = (await executeSteps(
      doc,
      [{ verb: "scroll", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(outRef.results[0]).toEqual({ ok: true });
    expect(outRef.results[0].cdp).toBeUndefined();
  });

  it("clickAt outside the viewport returns out_of_viewport in trusted mode", async () => {
    const doc = domAt("<body></body>", "https://github.com/");
    const view = doc.defaultView as any;
    view.innerWidth = 800;
    view.innerHeight = 600;
    const out = (await executeSteps(
      doc,
      [{ verb: "clickAt", x: 9999, y: 9999 }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;
    expect(out.results[0].code).toBe("out_of_viewport");
    expect(out.results[0].cdp).toBeUndefined();
  });

  it("refMap reuse resolves against initial snapshot map across DOM changes", async () => {
    const doc = domAt('<div id="container"><button id="a">A</button></div>', "https://github.com/");
    const initial = (await executeSteps(
      doc,
      [{ verb: "read", ref: "ref1" }],
      "act",
      "https://github.com"
    )) as any;
    expect(initial.refMap.get("ref1").id).toBe("a");

    const btnZ = doc.createElement("button");
    btnZ.id = "z";
    btnZ.textContent = "Z";
    doc.querySelector("#container")!.insertBefore(btnZ, doc.querySelector("#a"));

    const reused = (await executeSteps(
      doc,
      [{ verb: "read", ref: "ref1" }],
      "act",
      "https://github.com",
      { refMap: initial.refMap }
    )) as any;
    expect(reused.results[0].value).toBe("A");
  });

  it("trusted click and type call scrollIntoView with instant behavior", async () => {
    const doc = domAt('<button id="b1">Go</button><input id="i1" type="text">', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    const input = doc.querySelector("#i1") as any;
    btn.scrollIntoView = vi.fn();
    input.scrollIntoView = vi.fn();
    btn.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 40 });
    (doc as any).elementFromPoint = () => btn;

    await executeSteps(doc, [{ verb: "click", ref: "ref1" }], "act", "https://github.com", { trusted: true });
    expect(btn.scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "instant" });

    await executeSteps(doc, [{ verb: "type", ref: "ref2", text: "hello" }], "act", "https://github.com", { trusted: true });
    expect(input.scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
  });

  it("unsettled scroll falls back to synthetic mutation and reports fallback", async () => {
    const doc = domAt('<button id="b1">Go</button>', "https://github.com/");
    const btn = doc.querySelector("#b1") as any;
    let callCount = 0;
    btn.getBoundingClientRect = () => {
      callCount++;
      return callCount === 1
        ? { left: 10, top: 20, width: 100, height: 40 }
        : { left: 10, top: 300, width: 100, height: 40 };
    };
    (doc as any).elementFromPoint = () => doc.body;
    let clicked = false;
    btn.addEventListener("click", () => { clicked = true; });

    const out = (await executeSteps(
      doc,
      [{ verb: "click", ref: "ref1" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;

    expect(out.results[0]).toEqual({ ok: true, on: 'button "Go"', fallback: "scroll_unsettled" });
    expect(out.results[0].cdp).toBeUndefined();
    expect(clicked).toBe(true);
    expect(out.snapshot).not.toBeNull();
  });

  it("type action returns CDP type data and does not return CDP click coordinates", async () => {
    const doc = domAt('<input id="i1" type="text" value="existing">', "https://github.com/");
    const out = (await executeSteps(
      doc,
      [{ verb: "type", ref: "ref1", text: "abc" }],
      "act",
      "https://github.com",
      { trusted: true }
    )) as any;

    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "type", text: "abc" } });
    expect(out.results[0].cdp.verb).toBe("type");
    expect((out.results[0].cdp as any).x).toBeUndefined();
    expect((out.results[0].cdp as any).y).toBeUndefined();
  });
});

describe("what a step really reaches", () => {
  const act = (doc: any, steps: any[], opts?: any) => executeSteps(doc, steps, "act", "https://a.test", opts) as any;

  it("insert is refused when a button or a frame of another site has the focus", async () => {
    for (const html of ["<button>Bold</button>", '<iframe src="https://other.test/"></iframe>', "<textarea readonly></textarea>"]) {
      for (const opts of [undefined, { trusted: true }]) {
        const doc = domAt(html, "https://a.test/") as any;
        Object.defineProperty(doc, "activeElement", { value: doc.body.firstElementChild });
        const out = await act(doc, [{ verb: "insert", text: "x" }], opts);
        expect(out.results[0], html).toMatchObject({ ok: false, code: "no_focus" });
      }
    }
  });

  it("insert goes into an editable body, the way of older rich editors", async () => {
    const doc = domAt("<p>text</p>", "https://a.test/") as any;
    doc.body.setAttribute("contenteditable", "true");
    const out = await act(doc, [{ verb: "insert", text: "x" }], { trusted: true });
    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "insert", text: "x" } });
  });

  it("read gives what a field holds now, but never a password", async () => {
    const doc = domAt('<textarea>old</textarea><input type="password" value="secret">', "https://a.test/") as any;
    doc.querySelector("textarea").value = "new text";
    const out = await act(doc, [{ verb: "read", ref: "ref1" }, { verb: "read", ref: "ref2" }]);
    expect(out.results.map((r: any) => r.value)).toEqual(["new text", ""]);
  });

  it("a click names the element as it was before the click, on one line", async () => {
    const doc = domAt('<button aria-label="Follow&#10;ref9 button">x</button>', "https://a.test/") as any;
    const b = doc.querySelector("button");
    b.addEventListener("click", () => b.setAttribute("aria-label", "Unfollow"));
    const out = await act(doc, [{ verb: "click", ref: "ref1" }]);
    expect(out.results[0]).toEqual({ ok: true, on: 'button "Follow\\nref9 button"' });
  });

  it("a click goes to the part of a very wide field that the window shows", async () => {
    const doc = domAt('<input type="text">', "https://a.test/") as any;
    doc.querySelector("input").getBoundingClientRect = () => ({ left: 100, top: 20, width: 77_000, height: 20 });
    doc.elementFromPoint = (x: number) => x < doc.defaultView.innerWidth ? doc.querySelector("input") : null;
    const out = await act(doc, [{ verb: "click", ref: "ref1" }], { trusted: true });
    expect(out.results[0]).toMatchObject({ ok: true, cdp: { verb: "click", x: (100 + doc.defaultView.innerWidth) / 2, y: 30 } });
  });

  it("a click goes beside a small bar that covers the middle", async () => {
    const doc = domAt('<button>Wide</button><div id="bar"></div>', "https://a.test/") as any;
    doc.querySelector("button").getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 40 });
    doc.elementFromPoint = (x: number) => (x > 180 && x < 220 ? doc.getElementById("bar") : doc.querySelector("button"));
    expect((await act(doc, [{ verb: "click", ref: "ref1" }], { trusted: true })).results[0]).toMatchObject({ ok: true, cdp: { verb: "click", x: 100, y: 20 } });
  });

  it("a click may land on an icon that the button of a component shows in its slot", async () => {
    const doc = domAt("<x-btn><i></i></x-btn>", "https://a.test/") as any;
    const root = doc.querySelector("x-btn").attachShadow({ mode: "open" });
    root.innerHTML = '<button aria-label="Move down"><slot></slot></button>';
    root.querySelector("button").getBoundingClientRect = () => ({ left: 10, top: 20, width: 40, height: 40 });
    root.elementFromPoint = doc.elementFromPoint = () => doc.querySelector("i");
    expect((await act(doc, [{ verb: "click", ref: "ref1" }], { trusted: true })).results[0]).toMatchObject({ ok: true, on: 'button "Move down"', cdp: { x: 30, y: 40 } });
  });

  it("a click on the hidden field of a code editor may land on the lines that cover it", async () => {
    const doc = domAt('<div class="monaco-editor"><textarea></textarea><div id="line"></div></div><div id="over"></div>', "https://a.test/") as any;
    doc.querySelector("textarea").getBoundingClientRect = () => ({ left: 10, top: 20, width: 2, height: 20, right: 12, bottom: 40 });
    doc.elementFromPoint = () => doc.getElementById("line");
    expect((await act(doc, [{ verb: "click", ref: "ref1" }], { trusted: true })).results[0]).toMatchObject({ ok: true, cdp: { verb: "click", x: 11, y: 30 } });
    doc.elementFromPoint = () => doc.getElementById("over");
    expect((await act(doc, [{ verb: "click", ref: "ref1" }], { trusted: true })).results[0]).toMatchObject({ ok: false, code: "not_hittable" });
  });
});

describe("type into code editors", () => {
  const TEXT = "for i in range(3):\n    print(i)\nprint(2)";
  function editorDoc(html: string) {
    const doc = domAt(html, "https://a.test/") as any;
    const w = doc.defaultView;
    if (typeof w.DataTransfer !== "function") {
      w.DataTransfer = class {
        d: Record<string, string> = {};
        setData(t: string, v: string) { this.d[t] = v; }
        getData(t: string) { return this.d[t] ?? ""; }
      };
    }
    if (typeof w.ClipboardEvent !== "function") {
      w.ClipboardEvent = class extends w.Event {
        clipboardData: any;
        constructor(type: string, init: any = {}) { super(type, init); this.clipboardData = init.clipboardData; }
      };
    }
    return doc;
  }
  const show = (doc: any, e: any) => doc.querySelector(".monaco-editor")?.append(e.clipboardData.getData("text/plain"));
  function listen(doc: any, prevent: boolean) {
    const seen: string[] = [];
    doc.querySelector("textarea").addEventListener("paste", (e: any) => {
      seen.push(e.clipboardData.getData("text/plain"));
      if (prevent) { e.preventDefault(); show(doc, e); }
    });
    return seen;
  }
  const run = (doc: any, trusted: boolean, text = TEXT) =>
    executeSteps(doc, [{ verb: "type", ref: "ref1", text }], "act", "https://a.test", trusted ? { trusted: true } : undefined) as any;
  const MONACO = '<div class="monaco-editor"><textarea></textarea></div>';

  it("trusted type with line breaks inside monaco-editor pastes unchanged without cdp", async () => {
    const doc = editorDoc(MONACO);
    const seen = listen(doc, true);
    const out = await run(doc, true);
    expect(out.results[0]).toEqual({ ok: true });
    expect(out.results[0].cdp).toBeUndefined();
    expect(seen).toEqual([TEXT]);
  });

  it("selects the whole text of the editor by its own key before the paste", async () => {
    for (const trusted of [true, false]) {
      const doc = editorDoc(MONACO);
      const order: string[] = [];
      const ta = doc.querySelector("textarea");
      ta.addEventListener("keydown", (e: any) => order.push(`${e.ctrlKey || e.metaKey ? "Control+" : ""}${e.key} ${e.keyCode}`));
      ta.addEventListener("paste", (e: any) => { order.push("paste"); e.preventDefault(); show(doc, e); });
      await run(doc, trusted);
      expect(order).toEqual(["Control+a 65", "paste"]);
    }
  });

  it("a paste that waits for the editor's helpers is ended by its button, and the step waits for the text", async () => {
    for (const trusted of [true, false]) {
      const doc = editorDoc(MONACO);
      const editor = doc.querySelector(".monaco-editor");
      doc.querySelector("textarea").addEventListener("paste", (e: any) => {
        e.preventDefault();
        const text = e.clipboardData.getData("text/plain");
        setTimeout(() => {
          const b = doc.createElement("div");
          b.className = "inline-progress-widget";
          b.addEventListener("click", () => { b.remove(); editor.append(text); });
          editor.append(b);
        }, 120);
      });
      expect((await run(doc, trusted)).results[0]).toEqual({ ok: true });
      expect(editor.textContent).toBe(TEXT);
    }
  });

  it("a paste that never arrives is an error, not ok", async () => {
    const saved = { ...PASTE_TUNING };
    PASTE_TUNING.timeoutMs = 200;
    try {
      const doc = editorDoc(MONACO);
      doc.querySelector("textarea").addEventListener("paste", (e: any) => e.preventDefault());
      expect((await run(doc, true)).results[0]).toMatchObject({ ok: false, code: "paste_pending" });
    } finally {
      Object.assign(PASTE_TUNING, saved);
    }
  });

  it("without a handler taking the paste, trusted type still gives the cdp step", async () => {
    const doc = editorDoc(MONACO);
    const out = await run(doc, true);
    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "type", text: TEXT } });
  });

  it("textarea outside an editor gets no paste event", async () => {
    const doc = editorDoc("<div><textarea></textarea></div>");
    const seen = listen(doc, true);
    const out = await run(doc, true);
    expect(seen).toEqual([]);
    expect(out.results[0]).toEqual({ ok: true, cdp: { verb: "type", text: TEXT } });
  });

  it("finds the editor around a field in a shadow root", async () => {
    const doc = editorDoc('<div class="monaco-editor"><x-input></x-input></div>');
    const root = doc.querySelector("x-input").attachShadow({ mode: "open" });
    root.innerHTML = "<textarea></textarea>";
    const seen: string[] = [];
    root.querySelector("textarea").addEventListener("paste", (e: any) => { e.preventDefault(); show(doc, e); seen.push(e.clipboardData.getData("text/plain")); });
    expect((await run(doc, true)).results[0]).toEqual({ ok: true });
    expect(seen).toEqual([TEXT]);
    // insert goes to the field with the focus, not to the shadow host
    root.querySelector("textarea").focus();
    const out = await executeSteps(doc, [{ verb: "insert", text: TEXT }], "act", "https://a.test", { trusted: true }) as any;
    expect(out.results[0]).toEqual({ ok: true });
    expect(seen).toEqual([TEXT, TEXT]);
  });

  it("single-line text in an editor is not pasted", async () => {
    const doc = editorDoc(MONACO);
    const seen = listen(doc, true);
    const out = await run(doc, true, "x = 1");
    expect(seen).toEqual([]);
    expect(out.results[0].cdp).toEqual({ verb: "type", text: "x = 1" });
  });

  it("untrusted type pastes and leaves the value alone", async () => {
    const doc = editorDoc(MONACO);
    const seen = listen(doc, true);
    const out = await run(doc, false);
    expect(out.results[0]).toEqual({ ok: true });
    expect(seen).toEqual([TEXT]);
    expect(doc.querySelector("textarea").value).toBe("");
  });
});
