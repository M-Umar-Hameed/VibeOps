import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { buildServer } from "../src/mcp/server.js";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function connectedClient() {
  const { apiKey } = await createActor({ name: uniq("mcp-st"), kind: "agent" });
  const server = await buildServer(apiKey);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

async function newProject() {
  const [p] = await db.insert(projects).values({ key: uniq("st").toLowerCase(), name: "Search Fixture" }).returning();
  return p;
}

type Seed = { projectId: string; title: string; body: string; status?: "open" | "in_progress" | "closed" | "planned" | "review" };

async function seed(rows: Seed[]) {
  for (let i = 0; i < rows.length; i += 50) await db.insert(tickets).values(rows.slice(i, i + 50));
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const content = (res as { content: Array<{ type: string; text: string }> }).content;
  return { text: content[0].text, json: JSON.parse(content[0].text) };
}

describe("MCP search_tickets", () => {
  it("search_tickets stays under 20,000 characters with 200 matching tickets of 10 KB", { timeout: 120_000 }, async () => {
    const term = uniq("big");
    const project = await newProject();
    const body = `${term} ` + "y".repeat(10 * 1024);
    await seed(Array.from({ length: 200 }, (_, i) => ({ projectId: project.id, title: `big ${i}`, body })));

    const client = await connectedClient();
    const { text, json } = await call(client, "search_tickets", { q: term });

    expect(text.length).toBeLessThan(20000);
    expect(json.tickets.length).toBe(20);
    expect(json.total).toBe(200);
    expect(json.returned).toBe(20);
  });

  it("the preview shows the text around the match", async () => {
    const term = uniq("prev");
    const project = await newProject();
    const bodyHit = "a".repeat(500) + term + "b".repeat(500);
    const titleOnlyBody = "c".repeat(1000);
    await seed([
      { projectId: project.id, title: "body hit", body: bodyHit },
      { projectId: project.id, title: `${term} in title`, body: titleOnlyBody },
    ]);

    const client = await connectedClient();
    const { json } = await call(client, "search_tickets", { q: term });
    const [first, second] = json.tickets;

    expect(json.total).toBe(2);
    // Title match first, whatever the update time of the body match.
    expect(first.title).toBe(`${term} in title`);
    expect(first.preview).toBe(titleOnlyBody.slice(0, 300));
    expect(second.title).toBe("body hit");
    expect(second.preview.length).toBeLessThanOrEqual(300);
    expect(second.preview).toContain(term);
  });

  it("filters by project and status", async () => {
    const term = uniq("flt");
    const p1 = await newProject();
    const p2 = await newProject();
    await seed([
      ...Array.from({ length: 6 }, (_, i) => ({ projectId: p1.id, title: `${term} p1 open ${i}`, body: "x", status: "open" as const })),
      { projectId: p1.id, title: `${term} p1 closed`, body: "x", status: "closed" },
      ...Array.from({ length: 3 }, (_, i) => ({ projectId: p2.id, title: `${term} p2 open ${i}`, body: "x", status: "open" as const })),
      ...Array.from({ length: 2 }, (_, i) => ({ projectId: p2.id, title: `${term} p2 closed ${i}`, body: "x", status: "closed" as const })),
    ]);

    const client = await connectedClient();

    const byProject = await call(client, "search_tickets", { q: term, projectId: p1.id });
    expect(byProject.json.total).toBe(7);
    expect(byProject.json.tickets.every((t: { projectId: string }) => t.projectId === p1.id)).toBe(true);

    const byStatus = await call(client, "search_tickets", { q: term, status: "closed" });
    expect(byStatus.json.total).toBe(3);
    expect(byStatus.json.tickets.every((t: { status: string }) => t.status === "closed")).toBe(true);

    const both = await call(client, "search_tickets", { q: term, projectId: p1.id, status: "closed" });
    expect(both.json.total).toBe(1);
    expect(both.json.tickets.map((t: { title: string }) => t.title)).toEqual([`${term} p1 closed`]);

    const limited = await call(client, "search_tickets", { q: term, limit: 5 });
    expect(limited.json.tickets.length).toBe(5);
    expect(limited.json.returned).toBe(5);
    expect(limited.json.total).toBe(12);

    const tooMany = await client.callTool({ name: "search_tickets", arguments: { q: term, limit: 51 } })
      .catch((e: unknown) => e);
    expect(tooMany instanceof Error || (tooMany as { isError?: boolean }).isError === true).toBe(true);
  });

  it("get_ticket returns the full body", async () => {
    const project = await newProject();
    const body = "g".repeat(10240);
    const [t] = await db.insert(tickets).values({ projectId: project.id, title: "full", body }).returning();

    const client = await connectedClient();
    const { json } = await call(client, "get_ticket", { id: t.id });

    expect(json.body.length).toBe(10240);
  });
});
