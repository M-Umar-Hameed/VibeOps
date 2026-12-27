import { describe, it, expect } from "vitest";
import { inArray } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { notes } from "../src/db/schema.js";
import type { Embedder } from "../src/knowledge/embedder.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import { asksForSomething, recall, NAMED_MIN_SCORE, RECALL_MIN_SCORE, meaningWords } from "../src/services/recall.js";
import { upsertSourceDoc } from "../src/services/knowledge.js";

const DIM = 1024;
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function basis(i: number, j: number, cosine: number): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[i] = cosine;
  if (cosine !== 1) v[j] = Math.sqrt(Math.max(0, 1 - cosine * cosine));
  return v;
}

function controlledEmbedder(byMatch: { test: string; vec: number[] }[], fallback: number[]): { embedder: Embedder; calls: string[][] } {
  const calls: string[][] = [];
  const embedder: Embedder = {
    model: "test-controlled",
    dim: DIM,
    async embed(texts: string[]) {
      calls.push(texts);
      return texts.map((t) => byMatch.find((m) => t.includes(m.test))?.vec ?? fallback);
    },
  };
  return { embedder, calls };
}

describe("recall relevance", () => {
  it.each([
    ["ok", false], ["thanks", false], ["go on", false], ["Say only: ready", false], ["yes do that", false],
    ["sandbox cleanup?", true], ["src/forge/runs.ts", true], ["what does termQuery do", true],
    ["如何在脚本中推广票证", true], ["メモリの制限は何ですか", true], ["วิธีสำรองฐานข้อมูล", true], ["好的", false],
  ])("%s asks for something stored: %s", (q, want) => expect(asksForSomething(q)).toBe(want));

  it("skips search and returns rules only for small talk", async () => {
    const { actor } = await createActor({ name: uniq("rel-st"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("SmallTalk") });
    const rule = `${uniq("rule")} always verify before merging`;
    await saveNote(actor.id, { body: rule, scope: "project", refId: project.id, kind: "rule" });

    const { embedder, calls } = controlledEmbedder([], basis(0, 1, 1));
    expect(meaningWords("ok")).toEqual([]);
    expect(meaningWords("thanks please continue")).toEqual([]);

    for (const q of ["ok", "thanks", "yes sure go ahead"]) {
      const r = await recall(q, { projectId: project.id }, embedder);
      expect(r.rules.map((n) => n.body)).toContain(rule);
      expect(r.decisions).toEqual([]);
      expect(r.knowledge).toEqual([]);
    }
    expect(calls).toHaveLength(0);
  });

  it("drops knowledge below RECALL_MIN_SCORE and keeps knowledge at or above it", async () => {
    const { actor } = await createActor({ name: uniq("rel-k"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("KnowledgeScore") });
    const low = `${uniq("lowk")} filler passage about deployment`;
    const high = `${uniq("highk")} useful passage about deployment`;
    const query = "deployment pipeline question alpha";

    const { embedder } = controlledEmbedder([
      { test: query, vec: basis(700, 701, 1) },
      { test: low, vec: basis(700, 701, 0.40) },
      { test: high, vec: basis(700, 702, 0.50) },
    ], basis(703, 704, 1));

    await upsertSourceDoc("vault", `${project.id}:low.md`, low, embedder, undefined, project.id);
    await upsertSourceDoc("vault", `${project.id}:high.md`, high, embedder, undefined, project.id);
    // Avoid unused warning while proving actor setup isn't required for vault rows.
    expect(actor.id).toBeTruthy();
    expect(RECALL_MIN_SCORE).toBe(0.44);

    const r = await recall(query, { projectId: project.id, limit: 20 }, embedder);
    expect(r.knowledge.some((h) => h.content.includes(high))).toBe(true);
    expect(r.knowledge.some((h) => h.content.includes(low))).toBe(false);
  });

  it("keeps decisions at or above MIN_SCORE (0.3) and drops decisions below it", async () => {
    const { actor } = await createActor({ name: uniq("rel-d"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("DecisionScore") });
    // No word in common with the question: shared words are a way of their own (see below).
    const low = `${uniq("lowd")} drop old lanes`;
    const high = `${uniq("highd")} keep new worker strategy`;
    const query = "worker strategy architecture question";

    const { embedder } = controlledEmbedder([
      { test: query, vec: basis(710, 711, 1) },
      { test: low, vec: basis(710, 711, 0.25) },
      { test: high, vec: basis(710, 712, 0.35) },
    ], basis(713, 714, 1));

    await saveNote(actor.id, { body: low, scope: "project", refId: project.id, kind: "decision" }, embedder);
    await saveNote(actor.id, { body: high, scope: "project", refId: project.id, kind: "decision" }, embedder);

    const r = await recall(query, { projectId: project.id, limit: 20 }, embedder);
    expect(r.decisions.map((d) => d.body)).toContain(high);
    expect(r.decisions.map((d) => d.body)).not.toContain(low);
  });

  it("in a small project a shared word brings a decision whose vector is far away", async () => {
    const { actor } = await createActor({ name: uniq("rel-w"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("SharedWord") });
    const { embedder } = controlledEmbedder([{ test: "clear text", vec: basis(740, 741, 1) }], basis(742, 743, 1));
    const save = (body: string) => saveNote(actor.id, { body, scope: "project", refId: project.id, kind: "decision" }, embedder);
    const needed = await save("Every error is a ShopError from src/errors.js, never a plain Error");
    const other = await save("The newsletter goes out on Tuesday morning");

    const r = await recall("applyDiscount must throw an error with a clear text", { projectId: project.id }, embedder);
    expect(r.decisions.map((d) => d.id)).toContain(needed.id);
    expect(r.decisions.map((d) => d.id)).not.toContain(other.id);
  });

  it("beside many global decisions one shared word still brings the own ones of a small project, and no global one", async () => {
    const { actor } = await createActor({ name: uniq("rel-g"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("SmallBesideGlobal") });
    const { embedder } = controlledEmbedder([{ test: "shippingCost", vec: basis(760, 761, 1) }], basis(762, 763, 1));
    const global: string[] = [];
    try {
      for (let i = 0; i < 44; i++) global.push((await saveNote(actor.id, { body: `calendar entry ${uniq("filler")}`, scope: "global", kind: "decision" }, embedder)).id);
      const far = await saveNote(actor.id, { body: "Load tests run on the staging computer", scope: "global", kind: "decision" }, embedder);
      global.push(far.id);
      const own = await saveNote(actor.id, { body: "New tests go into test/unit", scope: "project", refId: project.id, kind: "decision" }, embedder);

      const got = (await recall("Write tests for the function shippingCost", { projectId: project.id }, embedder)).decisions.map((d) => d.id);
      expect(got).toContain(own.id);
      expect(got).not.toContain(far.id);
    } finally {
      await db.update(notes).set({ deletedAt: new Date() }).where(inArray(notes.id, global));
    }
  });

  it("a captured decision has to fit clearly, one written on purpose may be further away", async () => {
    const { actor } = await createActor({ name: uniq("rel-a"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("Captured") });
    const near = uniq("near"), purpose = uniq("purpose"), loose = uniq("loose");
    const { embedder } = controlledEmbedder([
      { test: "where does the lamp hang", vec: basis(770, 771, 1) },
      // The search counts four fifths of the score of a captured note.
      { test: near, vec: basis(770, 772, 0.6) },
      { test: purpose, vec: basis(770, 773, RECALL_MIN_SCORE - 0.08) },
      { test: loose, vec: basis(770, 774, 0.5) },
    ], basis(775, 776, 1));
    const save = (body: string, source: "manual" | "auto") => saveNote(actor.id, { body, scope: "project", refId: project.id, kind: "decision", source, confidence: 0.9 }, embedder);
    const [a, b, c] = [await save(near, "auto"), await save(purpose, "manual"), await save(loose, "auto")];

    const got = (await recall("where does the lamp hang", { projectId: project.id }, embedder)).decisions.map((d) => d.id);
    expect(got).toContain(a.id);
    expect(got).toContain(b.id);
    expect(got).not.toContain(c.id);
  });

  it("in a big project one shared word is not enough, several telling ones are", async () => {
    const { actor } = await createActor({ name: uniq("rel-wb"), kind: "agent" });
    const project = await createProject({ key: uniq("k"), name: uniq("ManyDecisions") });
    const { embedder } = controlledEmbedder([{ test: "please", vec: basis(750, 751, 1) }], basis(752, 753, 1));
    const save = (body: string) => saveNote(actor.id, { body, scope: "project", refId: project.id, kind: "decision" }, embedder);
    for (let i = 0; i < 44; i++) await save(`calendar entry ${uniq("filler")}`);
    const promote = await save("Nobody may promote tickets from a machine without the switch");
    const dark = await save("The switch for dark colours stands in the menu");

    const ids = async (q: string) => (await recall(q, { projectId: project.id }, embedder)).decisions.map((d) => d.id);
    expect(await ids("please promote the finished tickets")).toEqual([promote.id]);
    expect(await ids("please add a switch for sounds")).not.toContain(dark.id);
  });

  it("ignores exact-word hits for plain words but keeps exact-word hits for identifiers", async () => {
    const { project } = { project: await createProject({ key: uniq("k"), name: uniq("ExactHits") }) };
    const plainWord = "zxqvplainwordalpha";
    const ident = `checkFooBar${Date.now()}`;
    const plainDoc = `unrelated note containing ${plainWord} somewhere inside`;
    const identDoc = `configuration reference documenting ${ident} timeout behavior`;
    const nameOnlyDoc = `release guide that mentions ${ident} in passing`;
    const plainQuery = `about ${plainWord} details question`;
    const identQuery = `find where ${ident} configured`;

    const { embedder } = controlledEmbedder([
      { test: plainQuery, vec: basis(720, 721, 1) },
      { test: identQuery, vec: basis(720, 721, 1) },
      { test: plainDoc, vec: basis(722, 723, 1) },
      { test: identDoc, vec: basis(720, 725, NAMED_MIN_SCORE + 0.01) },
      { test: nameOnlyDoc, vec: basis(720, 728, NAMED_MIN_SCORE - 0.05) },
    ], basis(726, 727, 1));

    await upsertSourceDoc("vault", `${project.id}:plain.md`, plainDoc, embedder, undefined, project.id);
    await upsertSourceDoc("vault", `${project.id}:ident.md`, identDoc, embedder, undefined, project.id);
    await upsertSourceDoc("vault", `${project.id}:name-only.md`, nameOnlyDoc, embedder, undefined, project.id);

    const rPlain = await recall(plainQuery, { projectId: project.id, limit: 20 }, embedder);
    expect(rPlain.knowledge.some((h) => h.content.includes(plainDoc))).toBe(false);

    const rIdent = await recall(identQuery, { projectId: project.id, limit: 20 }, embedder);
    expect(rIdent.knowledge.some((h) => h.content.includes(identDoc))).toBe(true);
    expect(rIdent.knowledge.some((h) => h.content.includes(nameOnlyDoc))).toBe(false);

    // Without a vector there is no score to go by: the name decides.
    const noVector = { ...embedder, embed: async () => { throw new Error("no model"); } };
    const rWords = await recall(identQuery, { projectId: project.id, limit: 20 }, noVector);
    expect(rWords.knowledge.some((h) => h.content.includes(nameOnlyDoc))).toBe(true);
  });
});
