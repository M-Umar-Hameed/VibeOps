import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { listNotes, saveNote } from "../src/services/notes.js";
import { app } from "../src/api/app.js";
import { buildServer } from "../src/mcp/server.js";

vi.stubEnv("EMBED_PROVIDER", "fake");

async function seed() {
  const { actor, apiKey } = await createActor({ name: `src-${randomUUID()}`, kind: "human" });
  const project = await createProject({ key: `src-${randomUUID()}`, name: `Source ${randomUUID()}` });
  const manual = await saveNote(actor.id, { body: `typed ${randomUUID()}`, scope: "project", refId: project.id, source: "manual" });
  const auto = await saveNote(actor.id, { body: `captured ${randomUUID()}`, scope: "project", refId: project.id, source: "auto", confidence: 0.8 });
  return { apiKey, project, manual, auto };
}

test("listNotes filters by source: manual, auto, or all without it", async () => {
  const { project, manual, auto } = await seed();
  const ids = async (source?: "manual" | "auto") =>
    (await listNotes({ scope: "project", refId: project.id, source })).map((n) => n.id).sort();
  expect(await ids("manual")).toEqual([manual.id]);
  expect(await ids("auto")).toEqual([auto.id]);
  expect(await ids()).toEqual([manual.id, auto.id].sort());
});

test("GET /notes takes source manual or auto, refuses another value with 400, and gives all without it", async () => {
  const { apiKey, project, manual, auto } = await seed();
  const h = { Authorization: `Bearer ${apiKey}` };
  const get = (q: string) => app.request(`/notes?scope=project&refId=${project.id}${q}`, { headers: h });
  const idsOf = async (q: string) => ((await (await get(q)).json()) as { id: string }[]).map((n) => n.id).sort();
  expect(await idsOf("&source=manual")).toEqual([manual.id]);
  expect(await idsOf("&source=auto")).toEqual([auto.id]);
  expect(await idsOf("")).toEqual([manual.id, auto.id].sort());
  const bad = await get("&source=owner");
  expect(bad.status).toBe(400);
  expect(await bad.json()).toEqual({ error: "invalid source" });
});

test("list_notes leaves automatic notes out unless automatic is true", async () => {
  const { apiKey, project, manual, auto } = await seed();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([(await buildServer(apiKey)).connect(b), c.connect(a)]);
  const ids = async (args: Record<string, unknown>) => {
    const res = await c.callTool({ name: "list_notes", arguments: { scope: "project", refId: project.id, ...args } });
    const text = (res.content as { text: string }[]).map((x) => x.text).join("\n");
    return (JSON.parse(text) as { id: string }[]).map((n) => n.id).sort();
  };
  expect(await ids({})).toEqual([manual.id]);
  expect(await ids({ automatic: true })).toEqual([manual.id, auto.id].sort());
});
