import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import type { Embedder } from "../src/knowledge/embedder.js";
import { recall, formatRecall } from "../src/services/recall.js";

const DIM = 1024;

// Automatic decisions sit exactly on the question; written ones sit further away but still match.
const embedder: Embedder = {
  model: "test-source-order",
  dim: DIM,
  async embed(texts: string[]) {
    return texts.map((t) => {
      const v = new Array<number>(DIM).fill(0);
      const cosine = t.includes("MANUALMARK") ? 0.6 : 1;
      v[0] = cosine;
      v[1] = Math.sqrt(1 - cosine * cosine);
      return v;
    });
  },
};

test("decisions written on purpose stand first and are never cut by automatic ones", async () => {
  const { actor } = await createActor({ name: `order-${randomUUID()}`, kind: "human" });
  const project = await createProject({ key: `order-${randomUUID()}`, name: `Order ${randomUUID()}` });
  const save = (body: string, source: "manual" | "auto") =>
    saveNote(actor.id, {
      body: `${body} lantern config kept`, scope: "project", refId: project.id, kind: "decision", source,
      ...(source === "auto" ? { confidence: 0.8 } : {}),
    }, embedder);
  const autoIds = new Set<string>();
  for (let i = 0; i < 3; i++) autoIds.add((await save(`AUTOMARK ${i}`, "auto")).id);
  const manual = [];
  for (let i = 0; i < 3; i++) manual.push(await save(`MANUALMARK ${i}`, "manual"));

  const r = await recall("where is the lantern config kept", { projectId: project.id }, embedder);
  // The three match equally well, so their order among themselves is open.
  expect(r.decisions.slice(0, 3).map((d) => d.id).sort()).toEqual(manual.map((d) => d.id).sort());
  expect(r.decisions.slice(3).filter((d) => !autoIds.has(d.id)).map((d) => d.body)).toEqual([]);
  expect(r.decisions).toHaveLength(5);

  const block = formatRecall(r);
  for (const d of manual) expect(block).toContain(d.body);
});
