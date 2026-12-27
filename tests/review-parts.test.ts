import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayAgent } from "../src/relay/config.js";
import type { ReviewChunk } from "../src/forge/review-chunks.js";
import { reviewChunksIn } from "../src/forge/review-stage.js";
import { createActor } from "../src/services/actors.js";

vi.setConfig({ testTimeout: 60_000 });

const SLOW_ANSWER: RelayAgent = {
  cmd: [process.execPath, "-e", "setTimeout(() => console.log('answer ' + process.argv[1]), 1200)", "{prompt}"],
  roles: ["review"],
};

const chunksOf = (payloads: string[]): ReviewChunk[] => payloads.map((payload) => ({ group: "g1", payload }));

describe("review parts", () => {
  let dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    dirs = [];
  });

  async function readParts(chunks: ReviewChunk[], atOnce?: number) {
    const view = mkdtempSync(join(tmpdir(), "vibeops-review-parts-"));
    dirs.push(view);
    const { actor } = await createActor({ name: `review-parts-${Date.now()}`, kind: "human", role: "admin" });
    let running = 0;
    let highest = 0;
    const phases: string[] = [];
    const results = await reviewChunksIn(view, {
      chunks,
      promptFor: (p) => p,
      agent: SLOW_ANSWER,
      agentName: "slow",
      actorId: actor.id,
      onSpawn: (child: ChildProcess) => {
        running++;
        highest = Math.max(highest, running);
        child.once("exit", () => { running--; });
      },
      onPart: (part) => phases.push(part),
      atOnce,
    });
    return { results, highest, phases };
  }

  it("reads three parts at the same time and keeps their order", async () => {
    const { results, highest, phases } = await readParts(chunksOf(["one", "two", "three", "four", "five"]), 3);
    expect(highest).toBe(3);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.map((r) => r.output.trim())).toEqual(["answer one", "answer two", "answer three", "answer four", "answer five"]);
    expect(phases).toEqual([1, 2, 3, 4, 5].map((n) => `review, part ${n} of 5: g1`));
  });

  it("one after the other when nothing is said", async () => {
    const { results, highest } = await readParts(chunksOf(["one", "two"]));
    expect(highest).toBe(1);
    expect(results.map((r) => r.output.trim())).toEqual(["answer one", "answer two"]);
  });
});
