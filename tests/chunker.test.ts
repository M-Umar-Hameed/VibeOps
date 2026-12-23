import { expect, test } from "vitest";
import { chunkMarkdown } from "../src/knowledge/chunker.js";

test("splits on headings into indexed chunks", () => {
  const md = "# A\nalpha text\n\n# B\nbeta text";
  const chunks = chunkMarkdown(md);
  expect(chunks.length).toBe(2);
  expect(chunks[0].index).toBe(0);
  expect(chunks[0].content).toContain("alpha");
  expect(chunks[1].content).toContain("beta");
});

test("subdivides an oversize section", () => {
  const big = "# Big\n" + Array.from({ length: 50 }, (_, i) => `para ${i}`).join("\n\n");
  const chunks = chunkMarkdown(big, 100);
  expect(chunks.length).toBeGreaterThan(1);
  for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(100 + 40);
});

test("empty input yields no chunks", () => {
  expect(chunkMarkdown("   \n\n ")).toEqual([]);
});

test("a heading without text joins the next section", () => {
  expect(chunkMarkdown("# A\n## B\nbody")).toEqual([{ index: 0, content: "# A\n## B\nbody" }]);
});

test("a heading joined to an oversize section still splits on paragraphs", () => {
  const big = "## Head\n# Big\n" + Array.from({ length: 50 }, (_, i) => `para ${i}`).join("\n\n");
  const chunks = chunkMarkdown(big, 100);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks[0].content.startsWith("## Head\n# Big\n")).toBe(true);
  for (const c of chunks) expect(c.content.length).toBeLessThanOrEqual(100);
});

test("trailing empty headings are dropped", () => {
  expect(chunkMarkdown("# A\nbody\n## Tail")).toEqual([{ index: 0, content: "# A\nbody" }]);
});

test("a document with only headings still gives one chunk", () => {
  expect(chunkMarkdown("# A\n## B")).toEqual([{ index: 0, content: "# A\n## B" }]);
});

test("documents without empty headings give the same chunks as before", () => {
  expect(chunkMarkdown("# A\nalpha\n\n# B\nbeta")).toEqual([
    { index: 0, content: "# A\nalpha" },
    { index: 1, content: "# B\nbeta" },
  ]);
});
