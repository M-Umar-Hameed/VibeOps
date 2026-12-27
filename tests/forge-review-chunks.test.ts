import { describe, it, expect } from "vitest";
import { chunkReviewDiff, mergeReviewVerdicts, planReviewChunks } from "../src/forge/review-chunks.js";
import { DIFF_PROMPT_CAP } from "../src/forge/runs.js";

const CAP = DIFF_PROMPT_CAP;
const fileBlock = (path: string, n: number) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` + `+x\n`.repeat(n);
const sizedBlock = (path: string, size: number) => {
  const head = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n+`;
  return head + "x".repeat(size - head.length - 1) + "\n";
};

describe("chunkReviewDiff", () => {
  it("an oversized directory is split at file borders and loses nothing", () => {
    const paths = ["src/forge/a.ts", "src/forge/b.ts", "src/forge/c.ts", "src/forge/d.ts"];
    const blocks = paths.map((p, i) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n` + `+f${i} row\n`.repeat(1500));
    const diff = blocks.join("");
    expect(diff.length).toBeGreaterThan(CAP);
    const { chunks, notReviewed } = planReviewChunks(diff, "STAT", CAP);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.payload.length).toBeLessThanOrEqual(CAP);
      expect(c.payload).not.toContain("TRUNCATED");
    }
    for (const b of blocks) expect(chunks.filter((c) => c.payload.includes(b))).toHaveLength(1);
    expect(chunks.map((c) => c.group)).toEqual(["src/forge (part 1/2)", "src/forge (part 2/2)"]);
    expect(notReviewed).toEqual([]);
  });

  it("a single oversized file is cut with a visible marker", () => {
    const p = "src/forge/big.ts";
    const text = fileBlock(p, 20_000);
    const { chunks, notReviewed } = planReviewChunks(text, "STAT", CAP);
    expect(chunks).toHaveLength(1);
    const payload = chunks[0].payload;
    expect(payload.length).toBeLessThanOrEqual(CAP);
    expect(payload).toContain(p);
    expect(payload).toContain("read the full file in the checkout");
    const missing = Number(payload.match(/(\d+) characters missing/)?.[1]);
    expect(missing).toBeGreaterThan(0);
    expect(payload).toContain(text.slice(0, text.length - missing));
    expect(notReviewed).toEqual([]);
  });

  it("small diffs give the same chunks as before", () => {
    const small = "diff --git a/src/x.ts b/src/x.ts\n+hello\n";
    expect(chunkReviewDiff(small, "S", CAP)).toEqual([{ group: "", payload: small }]);
    const a = fileBlock("src/forge/a.ts", 12_000);
    const b = fileBlock("app/src/b.ts", 12_000);
    const chunks = chunkReviewDiff(a + b, "STAT", CAP);
    expect(chunks.map((c) => c.group).sort()).toEqual(["app/src", "src/forge"]);
    for (const c of chunks) expect(c.payload).toContain("STAT");
    expect(chunks.find((c) => c.group === "src/forge")?.payload).toContain(a);
    expect(chunks.find((c) => c.group === "app/src")?.payload).toContain(b);
  });

  it("files beyond the chunk limit are listed as not reviewed", () => {
    const paths = ["src/a/x.ts", "src/b/x.ts", "src/c/x.ts", "src/d/x.ts"];
    const diff = paths.map((p) => fileBlock(p, 12_000)).join("");
    const { chunks, notReviewed } = planReviewChunks(diff, "STAT", CAP, 2);
    expect(chunks).toHaveLength(2);
    expect(notReviewed).toEqual(["src/c/x.ts", "src/d/x.ts"]);
    for (const c of chunks) {
      expect(c.payload).toContain("NOT REVIEWED");
      expect(c.payload.length).toBeLessThanOrEqual(CAP);
    }
  });

  it("under the cap -> exactly one chunk, payload is the diff verbatim", () => {
    const diff = "diff --git a/src/x.ts b/src/x.ts\n+hello\n";
    const chunks = chunkReviewDiff(diff, "1 file changed", CAP);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].payload).toBe(diff);
  });

  it("over the cap -> one chunk per directory group, each carrying the whole-diff stat", () => {
    const stat = "STAT-SUMMARY 2 files changed";
    const diff = fileBlock("src/forge/a.ts", 12_000) + fileBlock("app/src/b.ts", 12_000);
    expect(diff.length).toBeGreaterThan(CAP);
    const chunks = chunkReviewDiff(diff, stat, CAP);
    expect(chunks.map((c) => c.group).sort()).toEqual(["app/src", "src/forge"]);
    for (const c of chunks) expect(c.payload).toContain(stat); // mutation check: drop stat -> fails
  });

  it("no chunk payload exceeds the cap", () => {
    const stat = "STAT";
    const diff = fileBlock("src/forge/a.ts", 12_000) + fileBlock("app/src/b.ts", 12_000);
    for (const c of chunkReviewDiff(diff, stat, CAP)) expect(c.payload.length).toBeLessThanOrEqual(CAP);
  });

  it("splits a multi-directory diff into distinct groups even when no single group is truncated", () => {
    const stat = "STAT";
    const diff = fileBlock("src/a/x.ts", 5_000) + fileBlock("src/b/y.ts", 5_000) + fileBlock("tests/z.test.ts", 5_000);
    expect(diff.length).toBeGreaterThan(CAP);
    const chunks = chunkReviewDiff(diff, stat, CAP);
    // small folders now share a part
    expect(chunks.map((c) => c.group)).toEqual(["src/a, src/b", "tests"]);
  });
});

describe("planReviewChunks", () => {
  it("names a cut file with a space in its path", () => {
    const { chunks } = planReviewChunks(fileBlock("docs/my notes.md", 15_000), "STAT", CAP);
    expect(chunks[0].payload).toContain("TRUNCATED: docs/my notes.md --");
  });

  it("reviews every directory of a wide change", () => {
    const blocks = Array.from({ length: 12 }, (_, i) => fileBlock(`src/d${i}/x.ts`, 1_500));
    const diff = blocks.join("");
    const { chunks, notReviewed } = planReviewChunks(diff, "STAT", CAP);
    // small folders now share a part
    expect(chunks.length).toBeLessThan(12);
    for (const b of blocks) expect(chunks.filter((c) => c.payload.includes(b))).toHaveLength(1);
    expect(notReviewed).toEqual([]);
  });

  it("nine folders of 5000 signs each and a cap of 40000 give two parts and lose nothing", () => {
    const blocks = Array.from({ length: 9 }, (_, i) => sizedBlock(`src/f${i}/a.ts`, 5_000));
    const { chunks, notReviewed } = planReviewChunks(blocks.join(""), "STAT", 40_000);
    expect(chunks).toHaveLength(2);
    expect(notReviewed).toEqual([]);
    for (const c of chunks) expect(c.payload.length).toBeLessThanOrEqual(40_000);
    for (const b of blocks) expect(chunks.filter((c) => c.payload.includes(b))).toHaveLength(1);
  });

  it("packs a big folder between small ones and tags only the split folder", () => {
    const smallA = sizedBlock("docs/a.md", 30_000);
    const big1 = sizedBlock("src/big/f1.ts", 25_000);
    const big2 = sizedBlock("src/big/f2.ts", 25_000);
    const smallB = sizedBlock("tests/b.ts", 5_000);
    const blocks = [smallA, big1, big2, smallB];
    const { chunks, notReviewed } = planReviewChunks(blocks.join(""), "STAT", CAP);
    expect(chunks.map((c) => c.group)).toEqual(["docs", "src/big (part 1/2)", "src/big (part 2/2), tests"]);
    expect(notReviewed).toEqual([]);
    for (const c of chunks) expect(c.payload.length).toBeLessThanOrEqual(CAP);
    for (const b of blocks) expect(chunks.filter((c) => c.payload.includes(b))).toHaveLength(1);
  });

  it("labels shared parts without part tags and split folders with their own part tag", () => {
    const blocks = [
      sizedBlock("docs/a.md", 10_000),
      sizedBlock("drizzle/001.sql", 10_000),
      sizedBlock("src/api/routes.ts", 10_000),
      sizedBlock("src/forge/a.ts", 20_000),
      sizedBlock("src/forge/b.ts", 20_000),
    ];
    const { chunks, notReviewed } = planReviewChunks(blocks.join(""), "STAT", CAP);
    expect(chunks.map((c) => c.group)).toEqual(["docs, drizzle, src/api", "src/forge (part 1/2)", "src/forge (part 2/2)"]);
    expect(chunks[0].group).not.toContain("(part");
    expect(notReviewed).toEqual([]);
    for (const c of chunks) expect(c.payload.length).toBeLessThanOrEqual(CAP);
  });

  it("keeps every part under the cap even with a long folder-name list", () => {
    const blocks = Array.from({ length: 20 }, (_, i) => sizedBlock(`packages-alpha-${i}/very-long-module-name-${i}/index.ts`, 3_000));
    const diff = blocks.join("");
    const full = planReviewChunks(diff, "STAT", CAP);
    expect(full.notReviewed).toEqual([]);
    for (const c of full.chunks) expect(c.payload.length).toBeLessThanOrEqual(CAP);
    for (const b of blocks) expect(full.chunks.filter((c) => c.payload.includes(b))).toHaveLength(1);

    const capped = planReviewChunks(diff, "STAT", CAP, 1);
    expect(capped.chunks).toHaveLength(1);
    expect(capped.chunks[0].payload.length).toBeLessThanOrEqual(CAP);
    expect(capped.notReviewed.length).toBeGreaterThan(0);
  });
});

describe("mergeReviewVerdicts", () => {
  const chunk = (group: string) => ({ group, payload: "" });

  it("single chunk passes through the reviewer verdict verbatim", () => {
    const m = mergeReviewVerdicts([chunk("")], ["looks good\nVERDICT: PASS"]);
    expect(m.pass).toBe(true);
    expect(m.raw).toBe("looks good\nVERDICT: PASS");
  });

  it("no review output at all is a fail", () => {
    const m = mergeReviewVerdicts([], []);
    expect(m.pass).toBe(false);
    expect(m.raw).toMatch(/VERDICT:\s*FAIL\s*$/);
  });

  it("all chunks pass -> run passes", () => {
    const m = mergeReviewVerdicts([chunk("src/a"), chunk("src/b")], ["VERDICT: PASS", "VERDICT: PASS"]);
    expect(m.pass).toBe(true);
  });

  it("merge appends a not-reviewed note and keeps the verdict last", () => {
    const single = mergeReviewVerdicts([chunk("")], ["looks good\nVERDICT: PASS"], ["src/c/x.ts"]);
    expect(single.pass).toBe(true);
    expect(single.raw).toContain("NOT REVIEWED");
    expect(single.raw).toMatch(/VERDICT:\s*PASS\s*$/);
    const multi = mergeReviewVerdicts([chunk("src/a"), chunk("src/b")], ["VERDICT: PASS", "VERDICT: PASS"], ["src/c/x.ts"]);
    expect(multi.raw).toContain("src/c/x.ts");
    expect(multi.raw).toMatch(/VERDICT:\s*PASS\s*$/);
  });

  it("one chunk failing fails the run even when the others pass", () => {
    const m = mergeReviewVerdicts([chunk("src/a"), chunk("src/b")], ["VERDICT: PASS", "bad\nVERDICT: FAIL"]);
    expect(m.pass).toBe(false);
    expect(m.raw).toContain("=== review chunk: src/a ===");
    expect(m.raw).toContain("=== review chunk: src/b ===");
    expect(m.raw).toMatch(/VERDICT:\s*FAIL\s*$/);
  });

  it("names each packed part header once in the merged report", () => {
    const blocks = Array.from({ length: 9 }, (_, i) => sizedBlock(`src/f${i}/a.ts`, 5_000));
    const { chunks, notReviewed } = planReviewChunks(blocks.join(""), "STAT", CAP);
    const m = mergeReviewVerdicts(chunks, chunks.map((_, i) => `ok ${i}\nVERDICT: PASS`), notReviewed);
    expect(m.pass).toBe(true);
    for (const c of chunks) {
      expect(m.raw.split(`=== review chunk: ${c.group} ===`).length - 1).toBe(1);
    }
  });
});
