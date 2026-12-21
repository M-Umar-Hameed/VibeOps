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
    expect((await res.json()).error).toMatch(/^invalid input|must be a uuid/);
  }
});

test("ticket fields are type-checked on create and update", async () => {
  for (const extra of [{ requiresVerification: "yes" }, { body: 5 }, { assigneeId: 7 }, { title: "   " }, { title: "T".repeat(1001) }]) {
    const res = await req("POST", "/tickets", { projectId, title: "ok", ...extra });
    expect(`${JSON.stringify(extra)} ${res.status}`).toBe(`${JSON.stringify(extra)} 400`);
  }
  const t = await (await req("POST", "/tickets", { projectId, title: "typed" })).json();
  expect((await req("PATCH", `/tickets/${t.id}`, "{bad")).status).toBe(400);
  expect((await req("PATCH", `/tickets/${t.id}`, { title: "no version" })).status).toBe(400);
  expect((await req("PATCH", `/tickets/${t.id}`, { expectedVersion: "1", title: "str version" })).status).toBe(400);
  for (const patch of [{ title: "" }, { title: 42 }, { body: null }, { requiresVerification: 1 }]) {
    const res = await req("PATCH", `/tickets/${t.id}`, { expectedVersion: 1, ...patch });
    expect(`${JSON.stringify(patch)} ${res.status}`).toBe(`${JSON.stringify(patch)} 400`);
  }
  const ok = await req("PATCH", `/tickets/${t.id}`, { expectedVersion: 1, title: "renamed", assigneeId: null });
  expect(ok.status).toBe(200);
  expect((await ok.json()).version).toBe(2);
});

test("MCP create_ticket and update_ticket refuse a blank title", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { buildServer } = await import("../src/mcp/server.js");
  const { apiKey } = await createActor({ name: "mcp-title", kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  const blank = await client.callTool({ name: "create_ticket", arguments: { projectId, title: "  " } });
  expect(blank.isError).toBe(true);
  const long = await client.callTool({ name: "create_ticket", arguments: { projectId, title: "T".repeat(1001) } });
  expect(long.isError).toBe(true);
  const made = await client.callTool({ name: "create_ticket", arguments: { projectId, title: "mcp ok" } });
  const t = JSON.parse((made.content as { text: string }[])[0].text);
  const upd = await client.callTool({ name: "update_ticket", arguments: { id: t.id, expectedVersion: 1, title: "" } });
  expect(upd.isError).toBe(true);
});

test("comment and note bodies are validated, malformed note/setting JSON is a 400", async () => {
  const t = await (await req("POST", "/tickets", { projectId, title: "comments" })).json();
  expect((await req("POST", `/tickets/${t.id}/comments`, {})).status).toBe(400);
  expect((await req("POST", `/tickets/${t.id}/comments`, { body: 5 })).status).toBe(400);
  expect((await req("POST", "/notes", { scope: "global" })).status).toBe(400);
  expect((await req("POST", "/notes", { body: "  ", scope: "global" })).status).toBe(400);
  expect((await req("POST", "/notes", { body: "x", scope: "zzz" })).status).toBe(400);
  const n = await (await req("POST", "/notes", { body: "keep", scope: "global" })).json();
  expect((await req("PATCH", `/notes/${n.id}`, "{")).status).toBe(400);
  expect((await req("PATCH", `/notes/${n.id}`, { expectedVersion: n.version, body: 7 })).status).toBe(400);
  expect((await req("PATCH", `/notes/${n.id}`, { expectedVersion: n.version, body: "" })).status).toBe(400);
  expect((await req("PUT", `/projects/${projectId}/settings/vault.path`, "{")).status).toBe(400);
});

test("a project or ticket note without refId is a 400 on REST and MCP", async () => {
  for (const scope of ["project", "ticket"]) {
    const res = await req("POST", "/notes", { body: "x", scope });
    expect(res.status).toBe(400);
  }
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { buildServer } = await import("../src/mcp/server.js");
  const { apiKey } = await createActor({ name: "mcp-refid", kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  for (const [name, args] of [
    ["save_note", { body: "x", scope: "project" }],
    ["save_decision", { text: "x", rationale: "r", scope: "ticket" }],
    ["save_rule", { text: "x", domain: "d", scope: "project" }],
  ] as const) {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0].text).toMatch(/refId required for scope (project|ticket)/);
  }
});

test("MCP tool errors never leak SQL text", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { buildServer } = await import("../src/mcp/server.js");
  const { apiKey } = await createActor({ name: "mcp-sql", kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  for (const [name, args] of [
    ["create_ticket", { projectId: "abc", title: "x" }],
    ["get_ticket_history", { ticketId: "abc" }],
    ["update_ticket", { id: "abc", expectedVersion: 1, title: "y" }],
    ["comment", { ticketId: "abc", body: "x" }],
  ] as const) {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    expect(r.isError, `${name}: ${text}`).toBe(true);
    expect(text, name).not.toMatch(/Failed query|select |insert |params:/i);
    expect(text, name).toMatch(/invalid input/);
  }
});

test("a ticket body over 1,000,000 characters is a 400 on REST and MCP", async () => {
  const big = "b".repeat(1_000_001);
  const created = await req("POST", "/tickets", { projectId, title: "big", body: big });
  expect(created.status).toBe(400);
  expect((await created.json()).error).toBe("body must be at most 1000000 characters");
  const t = await (await req("POST", "/tickets", { projectId, title: "small", body: "b".repeat(1_000_000) })).json();
  expect(t.body).toHaveLength(1_000_000);
  expect((await req("PATCH", `/tickets/${t.id}`, { expectedVersion: t.version, body: big })).status).toBe(400);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { buildServer } = await import("../src/mcp/server.js");
  const { apiKey } = await createActor({ name: "mcp-big", kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  const r = await client.callTool({ name: "create_ticket", arguments: { projectId, title: "big", body: big } });
  expect(r.isError).toBe(true);
});

test("database errors never put query text in a response", async () => {
  const cases: [string, string, unknown?][] = [
    ["PATCH", "/projects/abc", { repoPath: process.cwd() }],
    ["PUT", "/projects/abc/settings/vault.path", { value: "x" }],
  ];
  for (const [method, path, body] of cases) {
    const res = await req(method, path, body);
    const text = await res.text();
    expect(`${method} ${path} ${res.status}`).toMatch(new RegExp(`^${method} ${path.replace(/[?]/g, "\\?")} 40[04]$`));
    expect(text).not.toMatch(/Failed query|select |params:/i);
  }
  // Every missing source on this route answers 200 with an "Error:" text the UI shows as-is.
  const src = await req("GET", "/knowledge/source?kind=note&ref=abc");
  expect(await src.json()).toEqual({ text: "Error: Note abc not found." });
});
