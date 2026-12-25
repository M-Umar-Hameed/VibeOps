import { describe, it, expect } from "vitest";
import { snapshotText, formatActSnapshot } from "../src/browser/snapshot-text.js";

describe("snapshotText", () => {
  it("formats 300 nodes within 12000 chars without cutting a line", () => {
    const nodes = Array.from({ length: 300 }, (_, i) => ({
      ref: `ref${i}`,
      role: "button",
      name: `item-${String(i).padStart(4, "0")}-${"x".repeat(10)}`,
      state: ["expanded"],
      rect: { x: 10.123456, y: 20.654321, w: 100.111111, h: 32.999999 },
      anchor: `section-${Math.floor(i / 10)}`,
    }));

    const out = snapshotText({ origin: "https://example.com", viewport: { w: 1280, h: 720 }, nodes });
    expect(out.length).toBeLessThanOrEqual(12_000);
    expect(out).not.toContain("viewport");
    expect(out).not.toContain("10.123456");

    const lines = out.split("\n");
    expect(lines[0]).toBe("page https://example.com");

    const last = lines[lines.length - 1];
    const m = /^(\d+) more elements are not shown$/.exec(last);
    expect(m).not.toBeNull();
    const hidden = Number(m![1]);
    expect(hidden).toBeGreaterThan(0);

    let shown = 0;
    for (const line of lines.slice(1, -1)) {
      if (line.startsWith("in ")) {
        expect(line).toMatch(/^in section-\d+:$/);
      } else {
        expect(line).toMatch(/^ref\d+ button "item-\d{4}-x{10}" \[expanded\]$/);
        shown++;
      }
    }
    expect(shown + hidden).toBe(300);
  });

  it("formats the example node line exactly", () => {
    const out = snapshotText({
      origin: "https://colab.research.google.com",
      nodes: [{ ref: "ref9", role: "button", name: "Runtime", state: ["expanded"], anchor: "" }],
    });
    expect(out).toBe('page https://colab.research.google.com\nref9 button "Runtime" [expanded]');
  });

  it("keeps values with line breaks on one line and cuts values after 200 chars", () => {
    const longValue = `line1\nline2\n${"a".repeat(250)}`;
    const out = snapshotText({
      origin: "https://example.com",
      nodes: [{ ref: "ref1", role: "textbox", name: "Notes", value: longValue }],
    });
    const lines = out.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`ref1 textbox "Notes" =${JSON.stringify(longValue.slice(0, 200))}`);
  });

  it("emits an anchor line once for a group of nodes and skips empty anchors", () => {
    const out = snapshotText({
      origin: "https://example.com",
      nodes: [
        { ref: "ref1", role: "link", name: "Home", anchor: "" },
        { ref: "ref2", role: "button", name: "Save", anchor: "main>form" },
        { ref: "ref3", role: "button", name: "Cancel", anchor: "main>form" },
        { ref: "ref4", role: "link", name: "Help", anchor: "" },
        { ref: "ref5", role: "button", name: "Next", anchor: "footer" },
      ],
    });
    expect(out).toBe([
      "page https://example.com",
      'ref1 link "Home"',
      "in main>form:",
      'ref2 button "Save"',
      'ref3 button "Cancel"',
      'ref4 link "Help"',
      "in footer:",
      'ref5 button "Next"',
    ].join("\n"));
  });
});

describe("formatActSnapshot", () => {
  it("prefixes clicked <on> lines before the snapshot and omits missing on", () => {
    const out = formatActSnapshot({
      results: [{ ok: true, on: 'button "Run"' }, { ok: true }, { ok: true, on: 'link "Docs"' }],
      snapshot: {
        origin: "https://example.com",
        nodes: [{ ref: "ref1", role: "button", name: "Done" }],
      },
    });
    expect(out).toBe([
      'clicked button "Run"',
      'clicked link "Docs"',
      "page https://example.com",
      'ref1 button "Done"',
    ].join("\n"));
  });
});

it("one element with a very long text does not hide the others", () => {
  const nodes = [{ ref: "ref1", role: "link", name: "x".repeat(20_000) }, { ref: "ref2", role: "button", name: "Buy" }];
  const text = snapshotText({ origin: "https://a.test", nodes });
  expect(text.split("\n")).toHaveLength(3);
  expect(text).toContain('ref2 button "Buy"');
});
