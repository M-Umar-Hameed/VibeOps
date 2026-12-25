import { describe, it, expect } from "vitest";
import { JSDOM } from "jsdom";
import { buildSnapshot, collectInteractive } from "../extension/snapshot.js";

function dom(html: string) {
  return new JSDOM(html).window.document;
}

describe("buildSnapshot", () => {
  it("pure-text page yields empty nodes list", () => {
    const doc = dom("<html><body><h1>Title</h1><p>Some paragraph</p></body></html>");
    const snap = buildSnapshot(doc, "inst1");
    expect(snap.nodes.length).toBe(0);
  });

  it("returns interactive elements only", () => {
    const doc = dom(`
      <html><body>
        <h1>Title</h1>
        <p>Text</p>
        <button>Click</button>
        <a href="/foo">Link</a>
        <input type="text" value="test">
        <div>Not interactive</div>
      </body></html>
    `);
    const snap = buildSnapshot(doc, "inst1");
    expect(snap.nodes.length).toBe(3);
    expect(snap.nodes.map((n: any) => n.role).sort()).toEqual(["button", "link", "textbox"]);
  });

  describe("accessible name precedence", () => {
    it("aria-label wins over text content", () => {
      const doc = dom('<button aria-label="A">B</button>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("A");
    });

    it("label[for] wins when no aria-label", () => {
      const doc = dom('<label for="x">Email</label><input id="x" type="text">');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("Email");
    });

    it("text content fallback", () => {
      const doc = dom("<button>Click me</button>");
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("Click me");
    });

    it("aria-label beats label[for]", () => {
      const doc = dom('<label for="x">From label</label><input id="x" aria-label="From aria" type="text">');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("From aria");
    });

    it("slotted text in open shadow root gives button name", () => {
      const doc = dom("<my-btn>Connect</my-btn>");
      const host = doc.querySelector("my-btn")!;
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = "<button><slot></slot></button>";
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0]).toMatchObject({ role: "button", name: "Connect" });
    });

    it("host aria-label gives name to inner button without text", () => {
      const doc = dom('<my-btn aria-label="Run all"></my-btn>');
      const host = doc.querySelector("my-btn")!;
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = "<button></button>";
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0]).toMatchObject({ role: "button", name: "Run all" });
    });

    it("own title wins over the host, and a host with several controls names none of them", () => {
      const doc = dom("<x-card>Delete project Alpha</x-card>");
      doc.querySelector("x-card")!.attachShadow({ mode: "open" }).innerHTML = '<button title="Settings"></button><button><img alt="Close"></button><button></button>';
      expect(buildSnapshot(doc, "inst1").nodes.map((n: any) => n.name)).toEqual(["Settings", "Close", ""]);
    });

    it("button title fallback when text is empty", () => {
      const doc = dom('<button title="Close"></button>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("Close");
    });

    it("button text wins over title attribute", () => {
      const doc = dom('<button title="x">Save</button>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("Save");
    });

    it("img alt fallback when button text and title are empty", () => {
      const doc = dom('<button><img src="x.png" alt="Delete"></button>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].name).toBe("Delete");
    });
  });

  describe("value and state", () => {
    it("captures input value", () => {
      const doc = dom('<input type="text" value="v">');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].value).toBe("v");
    });

    it("the field of a code editor shows the lines of the editor", () => {
      const monaco = dom(
        '<div class="monaco-editor"><textarea></textarea><div class="view-lines"><div class="view-line" style="top: 20px">print(\u00a0"hi"\u200b)</div><div class="view-line" style="top: 0px">x\u00a0=\u200b\u00a01</div></div></div>',
      );
      expect(buildSnapshot(monaco, "inst1").nodes[0].value).toBe('x = 1\nprint( "hi")');

      const cm5 = dom(
        '<div class="CodeMirror"><textarea></textarea><div class="CodeMirror-code"><pre class="CodeMirror-line">def\u00a0f():\u200b</pre><pre class="CodeMirror-line">\u00a0\u00a0return\u00a01</pre></div></div>',
      );
      expect(buildSnapshot(cm5, "inst1").nodes[0].value).toBe("def f():\n  return 1");

      const cm6 = dom(
        '<div class="cm-editor"><div class="cm-content" contenteditable="true"><div class="cm-line">a\u00a0+\u200b\u00a0b</div><div class="cm-line">c</div></div></div>',
      );
      expect(buildSnapshot(cm6, "inst1").nodes[0].value).toBe("a + b\nc");

      const empty = dom('<div class="monaco-editor"><textarea></textarea></div>');
      (empty.querySelector("textarea") as HTMLTextAreaElement).value = "fallback";
      expect(buildSnapshot(empty, "inst1").nodes[0].value).toBe("fallback");
    });

    it("never returns the value of a password field", () => {
      const doc = dom('<label for="p">Password</label><input id="p" type="password">');
      (doc.getElementById("p") as HTMLInputElement).value = "hunter2-secret";
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].role).toBe("textbox");
      expect(snap.nodes[0].name).toBe("Password");
      expect(snap.nodes[0].ref).toBeDefined();
      expect(snap.nodes[0].value).toBeUndefined();
      expect(JSON.stringify(snap)).not.toContain("hunter2-secret");
    });

    it("never returns the value of a shown password", () => {
      const doc = dom('<label for="p">Password</label><input id="p" type="text" autocomplete="current-password">');
      (doc.getElementById("p") as HTMLInputElement).value = "shown-secret-9";
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].role).toBe("textbox");
      expect(snap.nodes[0].name).toBe("Password");
      expect(snap.nodes[0].ref).toBeDefined();
      expect(snap.nodes[0].value).toBeUndefined();
      expect(JSON.stringify(snap)).not.toContain("shown-secret-9");
    });

    it("captures disabled state", () => {
      const doc = dom("<button disabled>Go</button>");
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].state).toContain("disabled");
    });

    it("captures aria-disabled state", () => {
      const doc = dom('<button aria-disabled="true">Go</button>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].state).toContain("disabled");
    });

    it("captures checked state for checkbox", () => {
      const doc = dom('<input type="checkbox" checked>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].state).toContain("checked");
    });

    it("captures expanded state", () => {
      const doc = dom('<button aria-expanded="true">Menu</button>');
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].state).toContain("expanded");
    });

    it("omits state when empty", () => {
      const doc = dom("<button>Normal</button>");
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].state).toBeUndefined();
    });
  });

  describe("anchor", () => {
    it("builds anchor from landmarks", () => {
      const doc = dom(`
        <main>
          <form aria-label="Login">
            <button>Go</button>
          </form>
        </main>
      `);
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].anchor).toBe("main>form[Login]");
    });

    it("names the dialog around a button, also through web components", () => {
      const doc = dom('<x-dlg><button>OK</button></x-dlg><div role="alertdialog" aria-label="Sure?"><button>No</button></div>') as any;
      doc.querySelector("x-dlg").attachShadow({ mode: "open" }).innerHTML = '<dialog open aria-label="Replace all?"><slot></slot></dialog>';
      expect(buildSnapshot(doc, "inst1").nodes.map((n: any) => n.anchor)).toEqual(["dialog[Replace all?]", "alertdialog[Sure?]"]);
    });

    it("falls back to heading when no landmark", () => {
      const doc = dom(`
        <div>
          <h2>Section Title</h2>
          <button>Action</button>
        </div>
      `);
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].anchor).toBe("h2[Section Title]");
    });

    it("empty anchor when no landmark or heading", () => {
      const doc = dom("<div><button>Orphan</button></div>");
      const snap = buildSnapshot(doc, "inst1");
      expect(snap.nodes[0].anchor).toBe("");
    });
  });

  it("refs assigned in document order starting at ref1", () => {
    const doc = dom(`
      <button>First</button>
      <button>Second</button>
      <button>Third</button>
    `);
    const snap = buildSnapshot(doc, "inst1");
    expect(snap.nodes.map((n: any) => n.ref)).toEqual(["ref1", "ref2", "ref3"]);
  });

  it("an element keeps its ref across snapshots; a new element gets an unused number", () => {
    const doc = dom(`<button>A</button><button>B</button>`);
    const first = buildSnapshot(doc, "inst1");
    const c = doc.createElement("button");
    c.textContent = "C";
    doc.body.insertBefore(c, doc.body.firstChild);
    const second = buildSnapshot(doc, "inst1");
    const refs = (s: any) => Object.fromEntries(s.nodes.map((n: any) => [n.name, n.ref]));
    expect(refs(second).A).toBe(refs(first).A);
    expect(refs(second).B).toBe(refs(first).B);
    expect(Object.values(refs(first))).not.toContain(refs(second).C);
  });

  it("identity is null, origin is string", () => {
    const doc = dom("<button>X</button>");
    const snap = buildSnapshot(doc, "inst1");
    expect(snap.identity).toBe(null);
    expect(typeof snap.origin).toBe("string");
  });

  it("hostile page content survives verbatim and nothing evaluates", () => {
    const hostile = `"><script>window.__pwned=1</script> \${x} \`bt\``;
    const doc = dom(`<button aria-label="${hostile.replace(/"/g, "&quot;")}">Safe</button>`);
    const snap = buildSnapshot(doc, "inst1");
    expect(snap.nodes[0].name).toBe(hostile);
    expect((new JSDOM(doc.documentElement.outerHTML).window as any).__pwned).toBeUndefined();
  });
});

describe("role precedence", () => {
  it("matches the old pass order when an element fits several roles", () => {
    const doc = dom('<a href="#" role="button">x</a><input role="checkbox"><div role="tab" contenteditable="true">t</div>');
    expect(collectInteractive(doc).map((i) => i.role)).toEqual(["button", "textbox", "textbox"]);
  });
});

describe("T1: rects and viewport metadata", () => {
  it("carries viewport metadata captured with the rects", () => {
    const doc = dom("<html><body><button>Go</button></body></html>");
    const snap = buildSnapshot(doc, "inst1") as any;
    expect(snap.viewport).toBeDefined();
    // dpr is the load-bearing one: captureVisibleTab is physical px, rects are CSS px.
    expect(typeof snap.viewport.dpr).toBe("number");
    expect(snap.viewport.dpr).toBeGreaterThan(0);
    for (const k of ["scrollX", "scrollY", "viewportW", "viewportH"]) {
      expect(typeof snap.viewport[k]).toBe("number");
    }
  });

  it("every node carries a rect field", () => {
    const doc = dom(`<html><body><button>A</button><a href="/x">B</a></body></html>`);
    const snap = buildSnapshot(doc, "inst1") as any;
    expect(snap.nodes.length).toBe(2);
    for (const n of snap.nodes) expect("rect" in n).toBe(true);
  });

  it("a zero-size element records rect null, not a zero box", () => {
    // jsdom gives every element a 0x0 rect, which is exactly the absent case.
    const doc = dom("<html><body><button>Hidden</button></body></html>");
    const snap = buildSnapshot(doc, "inst1") as any;
    expect(snap.nodes[0].rect).toBeNull();
  });

  it("a laid-out element records a page-coordinate box including scroll", () => {
    const doc = dom("<html><body><button>Go</button></body></html>");
    const el = doc.querySelector("button")!;
    (el as any).getBoundingClientRect = () => ({ left: 10, top: 20, width: 30, height: 40 });
    Object.defineProperty(doc.defaultView!, "scrollX", { value: 100, configurable: true });
    Object.defineProperty(doc.defaultView!, "scrollY", { value: 200, configurable: true });
    const snap = buildSnapshot(doc, "inst1") as any;
    expect(snap.nodes[0].rect).toEqual({ x: 110, y: 220, w: 30, h: 40 });
  });
});

it("a contenteditable editor is collected as a textbox even without role", () => {
  const doc = new JSDOM('<div id="ed" contenteditable="true"></div>').window.document;
  const items = collectInteractive(doc);
  expect(items.some((i: any) => i.role === "textbox" && i.element.id === "ed")).toBe(true);
});

it("collects role=option elements as option role with text as name", () => {
  const doc = dom('<div role="listbox"><div role="option">Free</div><div role="option">Paid</div></div>');
  const snap = buildSnapshot(doc, "inst1");
  expect(snap.nodes.length).toBe(2);
  expect(snap.nodes[0]).toMatchObject({ ref: "ref1", role: "option", name: "Free" });
  expect(snap.nodes[1]).toMatchObject({ ref: "ref2", role: "option", name: "Paid" });
});
