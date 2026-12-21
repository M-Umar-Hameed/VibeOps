import { beforeAll, expect, test } from "vitest";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";

let h: Record<string, string>;
let projectId: string;

beforeAll(async () => {
  const { apiKey } = await createActor({ name: "input-errors", kind: "human", role: "admin" });
  h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const [p] = await db.insert(projects).values({ key: `ie-${Date.now()}-${Math.random()}`, name: "IE" }).returning();
  projectId = p.id;
});

const req = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: h, body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body) });

test("input the database rejects is a 400, not a 500", async () => {
  const cases: [string, string, unknown?][] = [
    ["POST", "/tickets", { projectId, title: "x", priority: "urgent" }],
    ["POST", "/tickets", { projectId, title: "x", status: "zzz" }],
    ["POST", "/tickets", { projectId, title: "x", assigneeId: "nope" }],
    ["POST", "/tickets", { projectId, title: "x", assigneeId: "00000000-0000-0000-0000-000000000000" }],
    ["POST", "/tickets", { projectId, title: "nul", body: "a\u0000b" }],
    ["GET", "/tickets?projectId=abc"],
    ["GET", "/tickets?status=bogus"],
    ["PATCH", "/tickets/abc", { expectedVersion: 1, title: "y" }],
    ["POST", "/tickets/abc/verify", {}],
    ["GET", "/projects/abc/settings"],
    ["GET", "/notes/abc"],
    ["GET", "/notes?refId=abc"],
    ["PATCH", "/notes/abc", { expectedVersion: 1, body: "q" }],
    ["DELETE", "/notes/abc", { expectedVersion: 1 }],
    ["POST", "/notes", { body: "x", scope: "project", refId: "abc" }],
    ["GET", "/export/brief?kind=ticket&id=abc"],
  ];
  for (const [method, path, body] of cases) {
    const res = await req(method, path, body);
    expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 400`);
    expect((await res.json()).error).toMatch(/^invalid input/);
  }
});
