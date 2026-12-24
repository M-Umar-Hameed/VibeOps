import { describe, expect, it } from "vitest";
import { NanoEmbedder, padTo } from "../src/knowledge/embedder.js";
import { configureNanoForTest, stopNano } from "../src/knowledge/nano.js";

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] ** 2; nb += b[i] ** 2; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

describe("padTo", () => {
  it("pads with trailing zeros to the target width", () => {
    expect(padTo([1, 2], 5)).toEqual([1, 2, 0, 0, 0]);
    expect(padTo([1, 2, 3], 3)).toEqual([1, 2, 3]);
  });

  it("preserves cosine similarity", () => {
    const a = [0.1, -0.4, 0.8], b = [0.3, 0.2, -0.5];
    expect(cosine(padTo(a, 10), padTo(b, 10))).toBeCloseTo(cosine(a, b), 12);
  });
});

// The real worker: model download and inference, so not part of the default (offline) suite.
describe.skipIf(!process.env.LOCAL_EMBED_TEST)("NanoEmbedder (live, LOCAL_EMBED_TEST=1)", () => {
  it("puts a question about the Red Planet closer to Mars than to Venus", async () => {
    // The first load must not run into the wait time on a busy computer.
    configureNanoForTest({ waitMs: 600_000 });
    const e = new NanoEmbedder();
    const timed = async (text: string) => {
      const start = performance.now();
      const [v] = await e.embed([text], "query");
      console.log(`question: ${Math.round(performance.now() - start)} ms`);
      return v;
    };
    try {
      const [mars, venus] = await e.embed([
        "Mars has a thin atmosphere and its surface is covered in rust-coloured dust.",
        "Venus is wrapped in thick clouds of sulphuric acid.",
      ]);
      const q = await timed("Which world is called the Red Planet?");
      await timed("Which world is called the Red Planet?");
      for (const v of [q, mars, venus]) {
        expect(v).toHaveLength(1024);
        expect(Math.hypot(...v)).toBeCloseTo(1, 4);
      }
      expect(cosine(q, mars)).toBeGreaterThan(cosine(q, venus));
    } finally { await stopNano(); }
  }, 600_000);
});
