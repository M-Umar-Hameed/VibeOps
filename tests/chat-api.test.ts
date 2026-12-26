import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { setChatAgent } from "../src/chat/turns.js";
import * as store from "../src/chat/store.js";
import { withSetting } from "./helpers/settings.js";

process.env.EMBED_PROVIDER = "fake";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-api-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function memberHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-api-member"), kind: "human", role: "member" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

describe("chat API", () => {
  afterEach(() => {
    setChatAgent(async () => ({ ok: true, text: "default" }));
    delete process.env.VIBEOPS_RELAY_CONFIG;
  });

  it("GET /chat/models returns the roster with only the sdk lane toolCapable", async () => {
    const cfgPath = join(mkdtempSync(join(tmpdir(), "chat-models-cfg-")), "relay.json");
    writeFileSync(cfgPath, JSON.stringify({
      workdir: tmpdir(),
      agents: {
        "claude-sdk": { cmd: ["claude"], type: "sdk", roles: ["work"], models: [{ name: "opus", tier: "expensive", quality: 5 }] },
        agy: { cmd: ["agy", "{model}"], roles: ["plan", "work"], models: [{ name: "flash", tier: "cheap", quality: 3 }] },
      },
    }));
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    const h = await adminHeaders();
    const res = await app.request("/chat/models", { headers: h });
    expect(res.status).toBe(200);
    const roster = await res.json();
    const sdk = roster.find((r: any) => r.agent === "claude-sdk");
    const cli = roster.find((r: any) => r.agent === "agy");
    expect(sdk.toolCapable).toBe(true);
    expect(cli.toolCapable).toBe(false);
    expect(cli.models).toEqual([{ name: "flash", efforts: [] }]);
  });

  it("GET /chat/models: an http lane with saved models lists exactly those, skipping the catalog fetch", async () => {
    const cfgPath = join(mkdtempSync(join(tmpdir(), "chat-models-http-saved-")), "relay.json");
    writeFileSync(cfgPath, JSON.stringify({
      workdir: tmpdir(),
      agents: {
        openrouter: {
          type: "http", roles: [], baseUrl: "https://openrouter.ai/api/v1", keySetting: "openrouterApiKey",
          models: [{ name: "anthropic/claude-3.5-sonnet", tier: "cheap", quality: 4 }],
        },
      },
    }));
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    // Empty key override: the shared test database can carry a real
    // openrouterApiKey from another run, which would make the route fetch the
    // live catalog instead of taking the no-key path this test is about.
    await withSetting("openrouterApiKey", "", async () => {
      const h = await adminHeaders();
      const res = await app.request("/chat/models", { headers: h });
      expect(res.status).toBe(200);
      const roster = await res.json();
      const or = roster.find((r: any) => r.agent === "openrouter");
      expect(or.models).toEqual([{ name: "anthropic/claude-3.5-sonnet", efforts: ["low", "medium", "high"] }]);
    });
  });

  it("GET /chat/models: an http lane without saved models and no key lists no models", async () => {
    const cfgPath = join(mkdtempSync(join(tmpdir(), "chat-models-http-nokey-")), "relay.json");
    writeFileSync(cfgPath, JSON.stringify({
      workdir: tmpdir(),
      agents: {
        openrouter: { type: "http", roles: [], baseUrl: "https://openrouter.ai/api/v1", keySetting: "openrouterApiKey" },
      },
    }));
    process.env.VIBEOPS_RELAY_CONFIG = cfgPath;

    await withSetting("openrouterApiKey", "", async () => {
      const h = await adminHeaders();
      const res = await app.request("/chat/models", { headers: h });
      expect(res.status).toBe(200);
      const roster = await res.json();
      const or = roster.find((r: any) => r.agent === "openrouter");
      expect(or.models).toEqual([]);
    });
  });

  it("POST /chat/sessions creates a session", async () => {
    const h = await adminHeaders();
    const res = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ title: "API test session", model: "opus" }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBeDefined();
    expect(body.title).toBe("API test session");
    expect(body.model).toBe("opus");
  });

  it("POST /chat/sessions validates freedom like PATCH", async () => {
    const h = await adminHeaders();
    const bad = await app.request("/chat/sessions", {
      method: "POST", headers: h, body: JSON.stringify({ freedom: "yolo" }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("invalid freedom level");

    const noProj = await app.request("/chat/sessions", {
      method: "POST", headers: h, body: JSON.stringify({ freedom: "edit" }),
    });
    expect(noProj.status).toBe(400);
    expect((await noProj.json()).error).toBe("a chat without a project must stay at read");

    const readOk = await app.request("/chat/sessions", {
      method: "POST", headers: h, body: JSON.stringify({ freedom: "read" }),
    });
    expect(readOk.status).toBe(201);
    expect((await readOk.json()).freedom).toBe("read");

    const { createProject } = await import("../src/services/projects.js");
    const proj = await createProject({ key: `cfr-${Math.random().toString(36).slice(2, 8)}`.toLowerCase(), name: "Freedom proj" });
    const withProj = await app.request("/chat/sessions", {
      method: "POST", headers: h, body: JSON.stringify({ projectId: proj.id, freedom: "edit" }),
    });
    expect(withProj.status).toBe(201);
    expect((await withProj.json()).freedom).toBe("edit");
  });

  it("GET /chat/sessions lists sessions", async () => {
    const h = await adminHeaders();
    // Create one
    await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ title: "list test" }),
    });

    const res = await app.request("/chat/sessions", { headers: h });
    expect(res.status).toBe(200);
    const body = (await res.json()).sessions;
    expect(Array.isArray(body)).toBe(true);
    expect(body.some((s: any) => s.title === "list test")).toBe(true);
  });

  it("GET /chat/sessions/:id returns session with messages", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ title: "detail test" }),
    });
    const { id } = await createRes.json();

    // Add a message directly via store for testing
    await store.appendMessage({ sessionId: id, role: "user", body: "test msg" });

    const res = await app.request(`/chat/sessions/${id}`, { headers: h });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.session.id).toBe(id);
    expect(body.messages.length).toBe(1);
    expect(body.messages[0].body).toBe("test msg");
  });

  it("GET /chat/sessions/:id returns 404 for unknown session", async () => {
    const h = await adminHeaders();
    const res = await app.request("/chat/sessions/00000000-0000-0000-0000-000000000000", { headers: h });
    expect(res.status).toBe(404);
  });

  it("POST /chat/sessions/:id/messages sends a message and returns 202", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({}),
    });
    const { id } = await createRes.json();

    setChatAgent(async (params) => {
      params.onData?.("response");
      return { ok: true, text: "response" };
    });

    const res = await app.request(`/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ body: "hello from test" }),
    });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.turn).toMatch(/^[0-9a-f-]{36}$/);

    // Poll until done
    let status = "running";
    for (let i = 0; i < 30 && status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const outRes = await app.request(`/chat/sessions/${id}/output?after=0`, { headers: h });
      const out = await outRes.json();
      status = out.status;
    }
    expect(status).toBe("idle");

    // Check messages persisted
    const detailRes = await app.request(`/chat/sessions/${id}`, { headers: h });
    const detail = await detailRes.json();
    expect(detail.messages.length).toBe(2);
    expect(detail.messages[0].role).toBe("user");
    expect(detail.messages[1].role).toBe("assistant");
  });

  it("POST /chat/sessions with an unknown projectId is a 400, not a 500", async () => {
    const h = await adminHeaders();
    for (const projectId of ["does-not-exist", "00000000-0000-4000-8000-000000000000"]) {
      const res = await app.request("/chat/sessions", { method: "POST", headers: h, body: JSON.stringify({ projectId }) });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("project not found");
    }
  });

  it("POST /chat/sessions/:id/stop aborts a stuck turn, persists the partial reply and frees the session", async () => {
    const h = await adminHeaders();
    const { id } = await (await app.request("/chat/sessions", { method: "POST", headers: h, body: JSON.stringify({}) })).json();

    setChatAgent((params) => new Promise((resolve) => {
      params.onData?.("half an answer");
      params.onAbort?.(() => resolve({ ok: false, text: "half an answer" }));
    }));
    await app.request(`/chat/sessions/${id}/messages`, { method: "POST", headers: h, body: JSON.stringify({ body: "go" }) });
    await new Promise((r) => setTimeout(r, 50));

    const stop = await app.request(`/chat/sessions/${id}/stop`, { method: "POST", headers: h });
    expect(stop.status).toBe(200);
    expect((await stop.json()).stopped).toBe(true);

    let out: any = { status: "running" };
    for (let i = 0; i < 30 && out.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      out = await (await app.request(`/chat/sessions/${id}/output?after=0`, { headers: h })).json();
    }
    expect(out.status).toBe("idle");
    const detail = await (await app.request(`/chat/sessions/${id}`, { headers: h })).json();
    expect(detail.messages.at(-1).body).toBe("half an answer");
    expect(detail.messages.at(-1).meta.status).toBe("stopped");
    expect((await app.request(`/chat/sessions/${id}`, { method: "DELETE", headers: h })).status).toBe(200);
  });

  it("POST /chat/sessions/:id/stop: idle session reports stopped:false, unknown 404, member 403", async () => {
    const h = await adminHeaders();
    const { id } = await (await app.request("/chat/sessions", { method: "POST", headers: h, body: JSON.stringify({}) })).json();
    const idle = await app.request(`/chat/sessions/${id}/stop`, { method: "POST", headers: h });
    expect(await idle.json()).toEqual({ ok: true, stopped: false });
    expect((await app.request(`/chat/sessions/nope/stop`, { method: "POST", headers: h })).status).toBe(404);
    expect((await app.request(`/chat/sessions/${id}/stop`, { method: "POST", headers: await memberHeaders() })).status).toBe(403);
  });

  it("POST /chat/sessions/:id/messages returns 409 while turn is running", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({}),
    });
    const { id } = await createRes.json();

    let resolveFirst: () => void;
    const blockPromise = new Promise<void>((r) => {
      resolveFirst = r;
    });

    setChatAgent(async () => {
      await blockPromise;
      return { ok: true, text: "done" };
    });

    // Start first message
    const first = app.request(`/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ body: "first" }),
    });

    // Wait for first to start
    await new Promise((r) => setTimeout(r, 50));

    // Second should get 409
    const second = await app.request(`/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ body: "second" }),
    });
    expect(second.status).toBe(409);
    const err = await second.json();
    expect(err.error).toContain("already running");

    // Cleanup
    resolveFirst!();
    await first;
  });

  it("GET /chat/sessions/:id/output returns incremental output", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({}),
    });
    const { id } = await createRes.json();

    let chunks = ["hello", " world"];
    let chunkIndex = 0;
    setChatAgent(async (params) => {
      for (const c of chunks) {
        params.onData?.(c);
      }
      return { ok: true, text: "hello world" };
    });

    await app.request(`/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ body: "test" }),
    });

    // Poll a few times
    await new Promise((r) => setTimeout(r, 100));

    const out1 = await app.request(`/chat/sessions/${id}/output?wait=5`, { headers: h });
    const body1 = await out1.json();
    expect(body1.events[0].s).toContain("hello");
    const next = body1.next;

    // Poll after the offset
    const out2 = await app.request(`/chat/sessions/${id}/output?turn=${body1.turn}&after=${next}`, { headers: h });
    const body2 = await out2.json();
    // Should return empty or remaining
    expect(body2.next).toBeGreaterThanOrEqual(next);
  });

  it("chat routes require admin - member gets 403", async () => {
    const h = await memberHeaders();

    const res1 = await app.request("/chat/sessions", { headers: h });
    expect(res1.status).toBe(403);

    const res2 = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({}),
    });
    expect(res2.status).toBe(403);
  });

  it("browser refusal surfaces in tool calls", async () => {
    const h = await adminHeaders();
    const createRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({}),
    });
    const { id } = await createRes.json();

    // Set up agent that calls browser_snapshot which will fail
    // Since there's no browser connected, it will return "no such instance"
    setChatAgent(async (params) => {
      for (const t of params.tools) {
        if (t.name === "browser_snapshot") {
          await t.handler({ instanceId: "nonexistent" }, {});
        }
      }
      return { ok: true, text: "tried browser" };
    });

    await app.request(`/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ body: "snapshot please" }),
    });

    // Wait for completion
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const outRes = await app.request(`/chat/sessions/${id}/output?after=0`, { headers: h });
      const out = await outRes.json();
      if (out.status === "idle") break;
    }

    const detailRes = await app.request(`/chat/sessions/${id}`, { headers: h });
    const detail = await detailRes.json();

    // Should have tool call with "no such instance" in summary
    const assistantMsg = detail.messages.find((m: any) => m.role === "assistant");
    expect(assistantMsg?.toolCalls).toBeDefined();
    expect(assistantMsg.toolCalls.some((tc: any) => tc.summary.includes("no instance"))).toBe(
      true
    );
  });
});

describe("chat API: malformed session id is 404, never 500", () => {
  const BAD = "not-a-uuid";
  it("GET /chat/sessions/:id", async () => {
    const res = await app.request(`/chat/sessions/${BAD}`, { headers: await adminHeaders() });
    expect(res.status).toBe(404);
  });
  it("POST /chat/sessions/:id/messages", async () => {
    const res = await app.request(`/chat/sessions/${BAD}/messages`, {
      method: "POST", headers: await adminHeaders(), body: JSON.stringify({ body: "hi" }),
    });
    expect(res.status).toBe(404);
  });
  it("PATCH /chat/sessions/:id", async () => {
    const res = await app.request(`/chat/sessions/${BAD}`, {
      method: "PATCH", headers: await adminHeaders(), body: JSON.stringify({ title: "x" }),
    });
    expect(res.status).toBe(404);
  });
  it("DELETE /chat/sessions/:id", async () => {
    const res = await app.request(`/chat/sessions/${BAD}`, { method: "DELETE", headers: await adminHeaders() });
    expect(res.status).toBe(404);
  });
});

describe("chat API: size limits", () => {
  it("rejects an oversized message body or session title with a 400", async () => {
    const h = await adminHeaders();
    const long = await app.request("/chat/sessions", { method: "POST", headers: h, body: JSON.stringify({ title: "t".repeat(1001) }) });
    expect(long.status).toBe(400);
    expect((await long.json()).error).toBe("title must be at most 1000 characters");
    const s = await (await app.request("/chat/sessions", { method: "POST", headers: h, body: JSON.stringify({ title: "ok" }) })).json();
    const rename = await app.request(`/chat/sessions/${s.id}`, { method: "PATCH", headers: h, body: JSON.stringify({ title: "t".repeat(1001) }) });
    expect(rename.status).toBe(400);
    const msg = await app.request(`/chat/sessions/${s.id}/messages`, { method: "POST", headers: h, body: JSON.stringify({ body: "x".repeat(200_001) }) });
    expect(msg.status).toBe(400);
    expect((await msg.json()).error).toBe("message must be at most 200000 characters");
    expect(await store.getMessages(s.id)).toHaveLength(0);
  });
});
