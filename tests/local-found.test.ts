import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/api/app.js";
import { findContextWindow } from "../src/chat/loop.js";
import { findLocalServers, resetServerContextCache, serverContext } from "../src/local-llm/found.js";
import { createActor } from "../src/services/actors.js";

// Small servers on free ports. A path not listed answers 404; a path listed as "hang" never answers.
const servers: Server[] = [];
const hits: string[] = [];
let prevHome: string | undefined;
let prevRelayConfig: string | undefined;
let prevPort: string | undefined;
let tempRoot: string;

async function serve(routes: Record<string, unknown>): Promise<number> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits.push(`${req.method} ${req.url}`);
    const body = routes[req.url ?? ""];
    if (body === "hang") return;
    if (body === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  return addr.port;
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return addr.port;
}

function ollamaRoutes(): Record<string, unknown> {
  return {
    "/v1/models": { object: "list", data: [{ id: "chat-a" }, { id: "chat-b" }, { id: "nomic-embed-text" }] },
    "/api/version": { version: "0.9.0" },
    "/api/ps": { models: [{ name: "chat-a", model: "chat-a", context_length: 4096 }] },
  };
}

function lmStudioRoutes(): Record<string, unknown> {
  return {
    "/v1/models": { data: [{ id: "lm-chat", type: "llm" }, { id: "lm-embed", type: "embedding" }] },
    "/api/v1/models": {
      models: [
        { key: "lm-chat", type: "llm", max_context_length: 32768, loaded_instances: [{ config: { context_length: 8192 } }] },
      ],
    },
  };
}

function llamaRoutes(): Record<string, unknown> {
  return {
    "/v1/models": { data: [{ id: "llama-model" }] },
    "/props": { default_generation_settings: { n_ctx: 131072 } },
  };
}

const base = (port: number) => `http://127.0.0.1:${port}/v1`;

beforeEach(() => {
  prevHome = process.env.VIBEOPS_HOME;
  prevRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  prevPort = process.env.PORT;
  tempRoot = mkdtempSync(join(tmpdir(), "vibeops-local-found-"));
  mkdirSync(join(tempRoot, "home"), { recursive: true });
  process.env.VIBEOPS_HOME = join(tempRoot, "home");
  process.env.VIBEOPS_RELAY_CONFIG = join(tempRoot, "relay.json");
  delete process.env.PORT;
  hits.length = 0;
  resetServerContextCache();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })),
  );
  if (prevHome === undefined) delete process.env.VIBEOPS_HOME;
  else process.env.VIBEOPS_HOME = prevHome;
  if (prevRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = prevRelayConfig;
  if (prevPort === undefined) delete process.env.PORT;
  else process.env.PORT = prevPort;
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("findLocalServers", () => {
  it("finds Ollama with two chat models and leaves out the embedding model", async () => {
    const ollama = await serve(ollamaRoutes());
    const found = await findLocalServers({ ports: { ollama, lmstudio: await closedPort(), llama: await closedPort() } });
    expect(found).toEqual([
      {
        program: "Ollama",
        baseUrl: base(ollama),
        models: [{ id: "chat-a", context: 4096 }, { id: "chat-b" }],
      },
    ]);
  });

  it("names LM Studio and llama-server, and reads the context each one loaded", async () => {
    const lmstudio = await serve(lmStudioRoutes());
    const llama = await serve(llamaRoutes());
    const found = await findLocalServers({ ports: { ollama: await closedPort(), lmstudio, llama } });
    expect(found).toEqual([
      { program: "LM Studio", baseUrl: base(lmstudio), models: [{ id: "lm-chat", context: 8192 }] },
      { program: "llama-server", baseUrl: base(llama), models: [{ id: "llama-model", context: 131072 }] },
    ]);
  });

  it("names any other server A model server", async () => {
    const llama = await serve({ "/v1/models": { data: [{ id: "plain" }] } });
    const found = await findLocalServers({ ports: { ollama: await closedPort(), lmstudio: await closedPort(), llama } });
    expect(found).toEqual([{ program: "A model server", baseUrl: base(llama), models: [{ id: "plain" }] }]);
  });

  it("leaves out a server that hangs and a port where nothing runs", async () => {
    const hanging = await serve({ "/v1/models": "hang" });
    const llama = await serve(llamaRoutes());
    const found = await findLocalServers({ ports: { ollama: hanging, lmstudio: await closedPort(), llama } });
    expect(found.map((s) => s.program)).toEqual(["llama-server"]);
  });

  it("marks a model in use by a lane with the lane's name", async () => {
    const ollama = await serve(ollamaRoutes());
    const lanes = [{ name: "qwen-lane", baseUrl: base(ollama), model: "chat-a" }];
    const found = await findLocalServers({ ports: { ollama, lmstudio: await closedPort(), llama: await closedPort() }, lanes });
    expect(found[0].models).toEqual([{ id: "chat-a", context: 4096, lane: "qwen-lane" }, { id: "chat-b" }]);
  });

  it("leaves out the ports of VibeOps itself", async () => {
    const llama = await serve(llamaRoutes());
    const ollama = await serve(ollamaRoutes());
    process.env.PORT = String(llama);
    const found = await findLocalServers({ ports: { ollama, lmstudio: await closedPort(), llama } });
    expect(found.map((s) => s.program)).toEqual(["Ollama"]);
  });

  it("the route needs an admin", async () => {
    const { apiKey } = await createActor({ name: "local-found-member", kind: "human", role: "member" });
    const res = await app.request("/relay/agents/local/found", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(403);
  });

  it("the route answers an admin with the list of servers", async () => {
    const { apiKey } = await createActor({ name: "local-found-admin", kind: "human", role: "admin" });
    const res = await app.request("/relay/agents/local/found", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { servers: unknown[] };
    expect(Array.isArray(body.servers)).toBe(true);
  });
});

describe("serverContext", () => {
  it("reads the loaded context of Ollama, LM Studio and llama-server", async () => {
    const ollama = await serve(ollamaRoutes());
    const lmstudio = await serve(lmStudioRoutes());
    const llama = await serve(llamaRoutes());
    expect(await serverContext(base(ollama), "chat-a")).toBe(4096);
    expect(await serverContext(base(lmstudio), "lm-chat")).toBe(8192);
    expect(await serverContext(base(llama), "llama-model")).toBe(131072);
  });

  it("is undefined for a server that does not say", async () => {
    const plain = await serve({ "/v1/models": { data: [{ id: "plain" }] } });
    expect(await serverContext(base(plain), "plain")).toBeUndefined();
  });

  it("asks once a minute per address and model", async () => {
    const ollama = await serve(ollamaRoutes());
    expect(await serverContext(base(ollama), "chat-a")).toBe(4096);
    expect(await serverContext(base(ollama), "chat-a")).toBe(4096);
    expect(hits.filter((h) => h === "GET /api/ps")).toHaveLength(1);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await serverContext(base(ollama), "chat-a")).toBe(4096);
    expect(hits.filter((h) => h === "GET /api/ps")).toHaveLength(2);
  });

  it("keeps the last size when the program unloaded the model", async () => {
    const routes = ollamaRoutes();
    const ollama = await serve(routes);
    expect(await serverContext(base(ollama), "chat-a")).toBe(4096);
    routes["/api/ps"] = { models: [] };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await serverContext(base(ollama), "chat-a")).toBe(4096);
  });
});

describe("findContextWindow", () => {
  it("takes the smaller of the lane's number and the server's for a local lane", async () => {
    const ollama = await serve(ollamaRoutes());
    expect(await findContextWindow({ local: true, contextTokens: 65536 }, base(ollama), "", "chat-a")).toBe(4096);
  });

  it("keeps the lane's number when the server does not say", async () => {
    const plain = await serve({ "/v1/models": { data: [{ id: "plain" }] } });
    expect(await findContextWindow({ local: true, contextTokens: 65536 }, base(plain), "", "plain")).toBe(65536);
  });

  it("does not ask the server for a lane that is not local", async () => {
    const ollama = await serve(ollamaRoutes());
    expect(await findContextWindow({ contextTokens: 65536 }, base(ollama), "", "chat-a")).toBe(65536);
    expect(hits).toEqual([]);
  });
});
