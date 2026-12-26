import { expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { notes } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";

test("REST notes: create, patch (stale + ok), delete, get-after-delete, list", async () => {
  const { apiKey } = await createActor({ name: `notes-api-${Date.now()}`, kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  const created = await app.request("/notes", {
    method: "POST", headers: h,
    body: JSON.stringify({ body: "first draft", scope: "global", title: "Runbook" }),
  });
  expect(created.status).toBe(201);
  const note = await created.json();
  expect(note.title).toBe("Runbook");
  expect(note.version).toBe(1);

  const listedBefore = await app.request(`/notes?scope=global`, { headers: h });
  const before = await listedBefore.json();
  expect(before.some((n: { id: string }) => n.id === note.id)).toBe(true);

  const stale = await app.request(`/notes/${note.id}`, {
    method: "PATCH", headers: h,
    body: JSON.stringify({ expectedVersion: 99, body: "nope" }),
  });
  expect(stale.status).toBe(409);

  const patched = await app.request(`/notes/${note.id}`, {
    method: "PATCH", headers: h,
    body: JSON.stringify({ expectedVersion: 1, body: "second draft" }),
  });
  expect(patched.status).toBe(200);
  const updated = await patched.json();
  expect(updated.version).toBe(2);

  const deleted = await app.request(`/notes/${note.id}`, {
    method: "DELETE", headers: h,
    body: JSON.stringify({ expectedVersion: 2 }),
  });
  expect([200, 204]).toContain(deleted.status);

  const gone = await app.request(`/notes/${note.id}`, { headers: h });
  expect(gone.status).toBe(404);

  const listedAfter = await app.request(`/notes?scope=global`, { headers: h });
  const after = await listedAfter.json();
  expect(after.some((n: { id: string }) => n.id === note.id)).toBe(false);
});

test("REST notes: validation errors return 400", async () => {
  const { apiKey } = await createActor({ name: `notes-api-val-${Date.now()}`, kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  const created = await app.request("/notes", {
    method: "POST", headers: h,
    body: JSON.stringify({ body: "draft", scope: "global" }),
  });
  const note = await created.json();

  const deleteNoVersion = await app.request(`/notes/${note.id}`, { method: "DELETE", headers: h });
  expect(deleteNoVersion.status).toBe(400);

  const patchBadVersion = await app.request(`/notes/${note.id}`, {
    method: "PATCH", headers: h,
    body: JSON.stringify({ expectedVersion: "not-a-number", body: "x" }),
  });
  expect(patchBadVersion.status).toBe(400);

  const badScope = await app.request(`/notes?scope=bogus`, { headers: h });
  expect(badScope.status).toBe(400);
});

test("REST notes: malformed or oversized input is a 400, never a 500 or a stored note", async () => {
  const { apiKey } = await createActor({ name: `notes-api-bad-${Date.now()}`, kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const post = (body: string) => app.request("/notes", { method: "POST", headers: h, body });

  for (const bad of [
    "{}",
    JSON.stringify({ body: "", scope: "global" }),
    JSON.stringify({ body: 123, scope: "global" }),
    JSON.stringify({ body: "x", scope: "bogus" }),
    JSON.stringify({ body: "x", scope: "project" }),
    JSON.stringify({ body: "x", scope: "project", refId: "not-a-uuid" }),
    JSON.stringify({ body: "x", scope: "global", title: { a: 1 } }),
    JSON.stringify({ body: "b".repeat(64_001), scope: "global" }),
    "null",
  ]) {
    expect((await post(bad)).status, bad.slice(0, 60)).toBe(400);
  }

  const note = await (await post(JSON.stringify({ body: "ok", scope: "global" }))).json();
  const patch = (body: string) => app.request(`/notes/${note.id}`, { method: "PATCH", headers: h, body });
  expect((await patch("garbage")).status).toBe(400);
  expect((await patch(JSON.stringify({ expectedVersion: 1, body: { a: 1 } }))).status).toBe(400);
  expect((await patch(JSON.stringify({ expectedVersion: 1, body: "b".repeat(64_001) }))).status).toBe(400);
});

test("REST notes: before paginates without gap or duplicate and rejects bad time with 400", async () => {
  const { apiKey } = await createActor({ name: `notes-api-page-${Date.now()}`, kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  const badBefore = await app.request("/notes?before=not-a-date", { headers: h });
  expect(badBefore.status).toBe(400);

  const proj = await (await app.request("/projects", {
    method: "POST", headers: h,
    body: JSON.stringify({ key: `np-${Date.now()}`, name: "Notes Page" }),
  })).json();

  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const res = await app.request("/notes", {
      method: "POST", headers: h,
      body: JSON.stringify({ body: `page note ${i}`, scope: "project", refId: proj.id, title: `p-${i}` }),
    });
    expect(res.status).toBe(201);
    const n = await res.json();
    ids.push(n.id);
    await db.update(notes).set({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) }).where(eq(notes.id, n.id));
  }

  const p1Res = await app.request(`/notes?scope=project&refId=${proj.id}&limit=2`, { headers: h });
  expect(p1Res.status).toBe(200);
  const p1 = await p1Res.json();
  expect(p1.map((n: { id: string }) => n.id)).toEqual([ids[3], ids[2]]);

  const p2Res = await app.request(`/notes?scope=project&refId=${proj.id}&limit=2&before=${encodeURIComponent(p1[1].createdAt)}`, { headers: h });
  expect(p2Res.status).toBe(200);
  const p2 = await p2Res.json();
  expect(p2.map((n: { id: string }) => n.id)).toEqual([ids[1], ids[0]]);

  const combined = [...p1, ...p2].map((n: { id: string }) => n.id);
  expect(new Set(combined).size).toBe(4);
});
