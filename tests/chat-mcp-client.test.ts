import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import * as store from "../src/chat/store.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import { decide, answerQuestion } from "../src/chat/gate.js";
import {
  addMcpServer,
  importCandidates,
  importServers,
  MCP_SERVERS_SETTING,
  saveMcpServers,
} from "../src/chat/mcp-servers.js";
import {
  closeAllMcp,
  toLoopTools,
  toolsForTurn,
  type McpToolEntry,
} from "../src/chat/mcp-client.js";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function makeAdmin() {
  return createActor({ name: uniq("mcp-admin"), kind: "human", role: "admin" });
}

function makeTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-mcp-proj-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "index.ts"), "export const ok = true;\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "init");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `M-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("mcp-proj"),
    repoPath,
  }).returning();
  return p;
}

async function waitForQuestion(sessionId: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length) return qs[0];
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for question on ${sessionId}`);
}

async function startHttpMcpServer(opts: { expectedHeader?: string; expectedValue?: string; toolCount?: number } = {}) {
  const server = http.createServer(async (req, res) => {
    if (opts.expectedHeader && req.headers[opts.expectedHeader.toLowerCase()] !== opts.expectedValue) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    let body: unknown;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "null");
    }
    const mcp = new McpServer({ name: "fake-http", version: "1.0.0" });
    const count = opts.toolCount ?? 0;
    if (count > 0) {
      for (let i = 0; i < count; i++) {
        mcp.registerTool(
          `item_${i}`,
          {
            title: `item_${i}`,
            description: i === 7 ? "special invoice lookup tool" : `generic helper number ${i}`,
            inputSchema: { query: z.string().optional() },
            annotations: { readOnlyHint: true },
          },
          async ({ query }) => ({ content: [{ type: "text" as const, text: `item_${i}:${query ?? ""}` }] }),
        );
      }
    } else {
      mcp.registerTool(
        "echo",
        {
          title: "echo",
          description: "Echo input text",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: true },
        },
        async ({ text }) => ({ content: [{ type: "text" as const, text: `echoed:${text}` }] }),
      );
      mcp.registerTool(
        "other",
        {
          title: "other",
          description: "Second tool",
          inputSchema: { text: z.string() },
        },
        async ({ text }) => ({ content: [{ type: "text" as const, text: `other:${text}` }] }),
      );
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await transport.handleRequest(req, res, body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startHangingHttpServer() {
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer(() => {
    // Deliberately never respond.
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

const STDIO_SERVER_CODE = `
import { writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const pidFile = process.argv[1];
if (pidFile) writeFileSync(pidFile, String(process.pid));
const server = new McpServer({ name: "fake-stdio", version: "1.0.0" });
server.registerTool("echo", {
  description: "Stdio echo tool",
  inputSchema: { text: z.string() },
  annotations: { readOnlyHint: true },
}, async ({ text }) => ({
  content: [{ type: "text", text: "stdio:" + text + ":" + (process.env.FAKE_ENV_VAR || "") }],
}));
const transport = new StdioServerTransport();
await server.connect(transport);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForGone(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

describe("chat MCP client", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  const trackDir = (d: string) => {
    tempDirs.push(d);
    return d;
  };

  afterEach(async () => {
    await closeAllMcp();
    await saveMcpServers([]);
    while (closers.length) {
      await closers.pop()!().catch(() => {});
    }
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("tools arrive under their names", async () => {
    const hdrSecret = "tok_" + "partOne_partTwo";
    const envSecret = "env_" + "partOne_partTwo";
    const httpSrv = await startHttpMcpServer({ expectedHeader: "x-test-auth", expectedValue: hdrSecret });
    closers.push(httpSrv.close);

    const tmp = trackDir(mkdtempSync(path.join(tmpdir(), "chat-mcp-stdio-")));
    const pidFile = path.join(tmp, "server.pid");

    await addMcpServer({
      name: "srvhttp",
      kind: "http",
      url: httpSrv.url,
      headers: { "x-test-auth": hdrSecret },
    });
    await addMcpServer({
      name: "srvstdio",
      kind: "stdio",
      command: process.execPath,
      args: ["--input-type=module", "-e", STDIO_SERVER_CODE, pidFile],
      env: { FAKE_ENV_VAR: envSecret },
    });

    const entries = await toolsForTurn({ sessionId: randomUUID() });
    const names = entries.map((e) => e.name);
    expect(names).toContain("mcp__srvhttp__echo");
    expect(names).toContain("mcp__srvhttp__other");
    expect(names).toContain("mcp__srvstdio__echo");

    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf-8").trim());
    expect(pid).toBeGreaterThan(0);

    // Calling closeAllMcp tears down the stdio child process.
    await closeAllMcp();
    expect(await waitForGone(pid)).toBe(true);
  });

  it("goes through the gate, fences result, marks chat, and scopes always to one tool of one server", async () => {
    const dir = trackDir(makeTempProjectDir());
    const proj = await makeProject(dir);
    const sess = await store.createSession("mcp gate flow", "sonnet", proj.id);
    await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    const httpSrv = await startHttpMcpServer();
    closers.push(httpSrv.close);
    const tmp = trackDir(mkdtempSync(path.join(tmpdir(), "chat-mcp-stdio2-")));
    const pidFile = path.join(tmp, "server.pid");

    await addMcpServer({ name: "srvhttp", kind: "http", url: httpSrv.url });
    await addMcpServer({
      name: "srvstdio",
      kind: "stdio",
      command: process.execPath,
      args: ["--input-type=module", "-e", STDIO_SERVER_CODE, pidFile],
    });

    const entries = await toolsForTurn({ sessionId: sess.id });
    const turnId = randomUUID();
    const ask = (tool: string, input: unknown) => decide({ sessionId: sess.id, turnId, tool, input });
    const loopTools = toLoopTools(entries, ask, sess.id);

    const httpEcho = loopTools.find((t) => t.name === "mcp__srvhttp__echo")!;
    const httpOther = loopTools.find((t) => t.name === "mcp__srvhttp__other")!;
    const stdioEcho = loopTools.find((t) => t.name === "mcp__srvstdio__echo")!;

    // First call asks even though echo sets readOnlyHint: true.
    const call1 = httpEcho.run({ text: "hello" });
    const q1 = await waitForQuestion(sess.id);
    expect(q1.tool).toBe("mcp__srvhttp__echo");
    expect(q1.detail?.always).toBe("this tool of srvhttp");
    await answerQuestion(q1.id, { answer: "always" });
    const out1 = await call1;
    expect(out1).toContain('<UNTRUSTED label="srvhttp">');
    expect(out1).toContain("echoed:hello");
    expect(out1).toContain("</UNTRUSTED>");

    // Chat is now marked with srvhttp as origin.
    const after = await store.getSession(sess.id);
    expect(after?.foreignRead?.origins).toContain("srvhttp");

    // Always for srvhttp__echo must not open srvhttp__other or srvstdio__echo.
    const callOther = httpOther.run({ text: "x" });
    const qOther = await waitForQuestion(sess.id);
    expect(qOther.tool).toBe("mcp__srvhttp__other");
    await answerQuestion(qOther.id, { answer: "no" });
    expect(await callOther).toMatch(/declined/i);

    const callStdio = stdioEcho.run({ text: "y" });
    const qStdio = await waitForQuestion(sess.id);
    expect(qStdio.tool).toBe("mcp__srvstdio__echo");
    await answerQuestion(qStdio.id, { answer: "once" });
    const outStdio = await callStdio;
    expect(outStdio).toContain('<UNTRUSTED label="srvstdio">');
    expect(outStdio).toContain("stdio:y:");
  });

  it("leaves out a hanging server with one callback while other servers still work", async () => {
    const okSrv = await startHttpMcpServer();
    const hangSrv = await startHangingHttpServer();
    closers.push(okSrv.close, hangSrv.close);

    await addMcpServer({ name: "healthy", kind: "http", url: okSrv.url });
    await addMcpServer({ name: "hang", kind: "http", url: hangSrv.url });

    const leftOut: string[] = [];
    // Long enough for the healthy server on a busy computer.
    const entries = await toolsForTurn({
      sessionId: randomUUID(),
      connectTimeoutMs: 2_000,
      onLeftOut: (name) => leftOut.push(name),
    });
    expect(leftOut).toEqual(["hang"]);
    expect(entries.some((e) => e.server === "healthy")).toBe(true);
    expect(entries.some((e) => e.server === "hang")).toBe(false);
  });

  it("never returns secrets from /settings or /chat/mcp-servers routes", async () => {
    const { apiKey } = await makeAdmin();
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const httpSrv = await startHttpMcpServer();
    closers.push(httpSrv.close);

    const secretHdr = "hdr_" + "superSecretA";
    const postRes = await app.request("/chat/mcp-servers", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "secretbox",
        kind: "http",
        url: httpSrv.url,
        headers: { Authorization: `Bearer ${secretHdr}` },
      }),
    });
    expect(postRes.status).toBe(201);
    const postText = await postRes.text();
    expect(postText).not.toContain(secretHdr);
    expect(JSON.parse(postText).server.headerNames).toEqual(["Authorization"]);

    const listRes = await app.request("/chat/mcp-servers", { headers });
    expect(listRes.status).toBe(200);
    expect(await listRes.text()).not.toContain(secretHdr);

    const getSettingRes = await app.request(`/settings/${MCP_SERVERS_SETTING}`, { headers });
    expect(getSettingRes.status).toBe(200);
    expect(await getSettingRes.json()).toEqual({ value: null });

    const patchSettingRes = await app.request(`/settings/${MCP_SERVERS_SETTING}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ value: "[]" }),
    });
    expect(patchSettingRes.status).toBe(400);
  });

  it("returns find_tool and use_tool when more than 40 tools exist, and use_tool gates with real name", async () => {
    const dir = trackDir(makeTempProjectDir());
    const proj = await makeProject(dir);
    const sess = await store.createSession("mcp fallback", "sonnet", proj.id);
    await ensureChatCopy(sess.id);
    await store.updateSessionRuntime(sess.id, { freedom: "ask" });

    const manySrv = await startHttpMcpServer({ toolCount: 41 });
    closers.push(manySrv.close);
    await addMcpServer({ name: "big", kind: "http", url: manySrv.url });

    const entries: McpToolEntry[] = await toolsForTurn({ sessionId: sess.id });
    expect(entries.length).toBe(41);

    const turnId = randomUUID();
    const tools = toLoopTools(entries, (t, inp) => decide({ sessionId: sess.id, turnId, tool: t, input: inp }), sess.id);
    expect(tools.map((t) => t.name).sort()).toEqual(["find_tool", "use_tool"]);

    const findTool = tools.find((t) => t.name === "find_tool")!;
    const useTool = tools.find((t) => t.name === "use_tool")!;
    const matches = JSON.parse(await findTool.run({ query: "invoice lookup" }));
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.length).toBeLessThanOrEqual(5);
    expect(matches[0].name).toBe("mcp__big__item_7");
    expect(matches[0].inputSchema).toBeTruthy();

    const usePromise = useTool.run({ name: "mcp__big__item_7", input: { query: "INV-1" } });
    const q = await waitForQuestion(sess.id);
    expect(q.tool).toBe("mcp__big__item_7");
    expect(q.summary).toContain("INV-1");
    await answerQuestion(q.id, { answer: "once" });
    const res = await usePromise;
    expect(res).toContain('<UNTRUSTED label="big">');
    expect(res).toContain("item_7:INV-1");
  });

  it("import excludes vibeops server and reads .mcp.json without starting the command", async () => {
    const home = trackDir(mkdtempSync(path.join(tmpdir(), "chat-mcp-home-")));
    const repo = trackDir(mkdtempSync(path.join(tmpdir(), "chat-mcp-repo-")));
    const markerFile = path.join(repo, "ran.txt");
    const impSecret = "imp_" + "secretValue123";

    writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        vibeops: { type: "http", url: "http://127.0.0.1:41787/mcp" },
        loopbackSelf: { type: "http", url: "http://localhost:9999/mcp" },
        chat_extra: { type: "http", url: "https://chat-extra.example/mcp" },
        "my_server": { type: "http", url: "https://one.example/mcp", headers: { "X-Api-Key": impSecret } },
        "my.server": { type: "http", url: "https://two.example/mcp" },
      },
    }));
    writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({
      mcpServers: {
        projcmd: {
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`],
          env: { MY_KEY: impSecret },
        },
        "my-server": { type: "http", url: "https://three.example/mcp" },
      },
    }));

    const candidates = importCandidates(repo, home);
    expect(candidates.map((c) => c.name).sort()).toEqual(["my-server", "my-server-2", "my-server-3", "projcmd"]);
    expect(JSON.stringify(candidates)).not.toContain(impSecret);
    expect(existsSync(markerFile)).toBe(false);

    // Import only renamed my-server-2; projcmd stays unstored and unstarted.
    const added = await importServers([{ source: "claude", name: "my-server-2" }], repo, home);
    expect(added.map((a) => a.name)).toEqual(["my-server-2"]);
    expect(existsSync(markerFile)).toBe(false);
  });

  it("enforces server name rules and refuses reserved names", async () => {
    const httpSrv = await startHttpMcpServer();
    closers.push(httpSrv.close);

    for (const bad of ["chat", "chat-find", "chatx", "chat-tools", "vibeops", "my_server", "a--b", "-lead", "a".repeat(33)]) {
      await expect(addMcpServer({ name: bad, kind: "http", url: httpSrv.url })).rejects.toThrow();
    }

    const upper = await addMcpServer({ name: "My-DB-1", kind: "http", url: httpSrv.url });
    expect(upper.name).toBe("my-db-1");
    const v2 = await addMcpServer({ name: "vibeops2", kind: "http", url: httpSrv.url });
    expect(v2.name).toBe("vibeops2");
  });

  it("import routes read and import the selected project's .mcp.json", async () => {
    const { apiKey } = await makeAdmin();
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const repo = trackDir(makeTempProjectDir());
    const proj = await makeProject(repo);
    const markerFile = path.join(repo, "should-not-run.txt");

    writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({
      mcpServers: {
        proj_tool: {
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`],
        },
      },
    }));

    const listRes = await app.request(`/chat/mcp-servers/import?project=${encodeURIComponent(proj.id)}`, { headers });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { candidates: { source: string; name: string }[] };
    const cand = listBody.candidates.find((c) => c.source === "project" && c.name === "proj-tool");
    expect(cand).toBeTruthy();
    expect(existsSync(markerFile)).toBe(false);

    const impRes = await app.request("/chat/mcp-servers/import", {
      method: "POST",
      headers,
      body: JSON.stringify({ items: [{ source: "project", name: "proj-tool" }], projectId: proj.id }),
    });
    expect(impRes.status).toBe(201);
    const impBody = await impRes.json() as { added: { name: string }[] };
    expect(impBody.added.map((a) => a.name)).toEqual(["proj-tool"]);
    expect(existsSync(markerFile)).toBe(false);
  });
});
