import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";

test("projects + actors endpoints: auth, create, list, no key leak", async () => {
  const { apiKey } = await createActor({ name: "p3", kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  expect((await app.request("/projects")).status).toBe(401);

  const key = `proj-${Date.now()}`;
  const created = await app.request("/projects", {
    method: "POST", headers: h, body: JSON.stringify({ key, name: "Proj Three" }),
  });
  expect(created.status).toBe(201);

  const dup = await app.request("/projects", {
    method: "POST", headers: h, body: JSON.stringify({ key, name: "again" }),
  });
  expect(dup.status).toBe(409);

  const list = await (await app.request("/projects", { headers: h })).json();
  expect(list.some((p: any) => p.key === key)).toBe(true);

  const actorsList = await (await app.request("/actors", { headers: h })).json();
  expect(actorsList.length).toBeGreaterThan(0);
  expect(actorsList.every((a: any) => !("apiKeyHash" in a))).toBe(true);
});

test("GET /tickets/:id returns a ticket and 404s for a missing id, and lists comments", async () => {
  const { apiKey } = await createActor({ name: "p3b", kind: "human" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const proj = await (await app.request("/projects", {
    method: "POST", headers: h, body: JSON.stringify({ key: `pk-${Date.now()}-${Math.random()}`, name: "P" }),
  })).json();
  const ticket = await (await app.request("/tickets", {
    method: "POST", headers: h, body: JSON.stringify({ projectId: proj.id, title: "read me" }),
  })).json();

  const got = await app.request(`/tickets/${ticket.id}`, { headers: h });
  expect(got.status).toBe(200);
  expect((await got.json()).id).toBe(ticket.id);

  const missing = await app.request(`/tickets/00000000-0000-0000-0000-000000000000`, { headers: h });
  expect(missing.status).toBe(404);

  await app.request(`/tickets/${ticket.id}/comments`, { method: "POST", headers: h, body: JSON.stringify({ body: "hi" }) });
  const list = await (await app.request(`/tickets/${ticket.id}/comments`, { headers: h })).json();
  expect(list.some((cm: any) => cm.body === "hi")).toBe(true);
});

test("a project with its folder is made in one step, and a wrong folder leaves nothing behind", async () => {
  const { apiKey } = await createActor({ name: "p4", kind: "human", role: "admin" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const post = (body: unknown, headers = h) => app.request("/projects", { method: "POST", headers, body: JSON.stringify(body) });
  const names = async () => ((await (await app.request("/projects", { headers: h })).json()) as { name: string }[]).map((p) => p.name);
  const name = `My Shop ${Date.now()}`;

  const wrong = await post({ name, repoPath: join(tmpdir(), "nope", "not-there") });
  expect(wrong.status).toBe(400);
  expect((await wrong.json()).error).toMatch(/does not exist/);
  expect(await names()).not.toContain(name);

  const dir = mkdtempSync(join(tmpdir(), "one-step-"));
  try {
    const made = await post({ name, repoPath: dir });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ name, key: name.toLowerCase().replaceAll(" ", "-"), repoPath: dir, isGit: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // A member may make projects, but the folder in which agents work is set by an admin.
  const member = await createActor({ name: "p4m", kind: "agent", role: "member" });
  expect((await post({ name: `m ${Date.now()}`, repoPath: tmpdir() }, { ...h, Authorization: `Bearer ${member.apiKey}` })).status).toBe(403);
});

test("a project without a key gets a free one, also when its name has no Latin letter", async () => {
  const { apiKey } = await createActor({ name: "p5", kind: "human", role: "admin" });
  const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const key = async (body: unknown) => (await (await app.request("/projects", { method: "POST", headers: h, body: JSON.stringify(body) })).json()).key as string;
  const one = await key({ name: "\u0645\u062a\u062c\u0631\u064a" }), two = await key({ name: "\u5e97", key: "" });
  expect(one).toMatch(/^project(-\d+)?$/);
  expect(two).toMatch(/^project-\d+$/);
  expect(two).not.toBe(one);
});
