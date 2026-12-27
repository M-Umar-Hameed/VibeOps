import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";

const runAgentMock = vi.hoisted(() => vi.fn());
const configRef = vi.hoisted(() => ({ current: undefined as any }));

vi.mock("../src/relay/invoke.js", () => ({
  runAgent: (...args: any[]) => runAgentMock(...args),
  substituteCmd: (cmd: string[]) => cmd,
  killTree: () => {},
  dropTestHome: () => {},
}));

vi.mock("../src/relay/doctor.js", async (orig) => ({
  ...(await orig<typeof import("../src/relay/doctor.js")>()),
  mcpRegistration: vi.fn().mockResolvedValue({ registered: false, addCommand: "" }),
}));

vi.mock("../src/relay/config.js", async (orig) => ({
  ...(await orig<typeof import("../src/relay/config.js")>()),
  loadRelayConfig: () => configRef.current,
  resolveCmd: (agent: any) => agent.cmd,
}));

vi.mock("../src/services/recall.js", async (orig) => ({
  ...(await orig<typeof import("../src/services/recall.js")>()),
  recallBlock: vi.fn().mockResolvedValue(""),
}));

import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import * as store from "../src/chat/store.js";
import { runTurn, CHAT_CAPABILITIES, CLI_CAPABILITIES } from "../src/chat/turns.js";
import { LOOP_INSTRUCTIONS } from "../src/chat/loop.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { setSetting } from "../src/services/settings.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function writeSse(res: any, content: string) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("chat @file mentions", () => {
  let workdir: string;
  let outsideDir: string;
  let relayWorkdir: string;
  let projectId: string;
  let actor: any;
  let server: Server | undefined;
  let capturedReqs: any[] = [];
  const fakeKey = "sk-test-" + "dummyvalue1234";

  beforeEach(async () => {
    vi.clearAllMocks();
    CATALOG_CACHE.clear();
    capturedReqs = [];
    workdir = mkdtempSync(path.join(tmpdir(), "chat-at-file-repo-"));
    outsideDir = mkdtempSync(path.join(tmpdir(), "chat-at-file-out-"));
    relayWorkdir = mkdtempSync(path.join(tmpdir(), "chat-at-file-relay-"));

    git(workdir, "init", "-b", "main");
    git(workdir, "config", "user.email", "owner@example.test");
    git(workdir, "config", "user.name", "Owner");
    git(workdir, "config", "core.autocrlf", "false");

    mkdirSync(path.join(workdir, "docs"), { recursive: true });
    writeFileSync(path.join(workdir, "f1.txt"), "CONTENT_ONE\n");
    writeFileSync(path.join(workdir, "f2.txt"), "CONTENT_TWO\n");
    writeFileSync(path.join(workdir, "f3.txt"), "CONTENT_THREE\n");
    writeFileSync(path.join(workdir, "f4.txt"), "CONTENT_FOUR\n");
    writeFileSync(path.join(workdir, "f5.txt"), "CONTENT_FIVE\n");
    writeFileSync(path.join(workdir, "f6.txt"), "CONTENT_SIX\n");
    writeFileSync(path.join(workdir, "big.txt"), "A".repeat(25_000) + "TAIL_MARKER");
    writeFileSync(path.join(workdir, "docs", "my notes.md"), "SPACE_NOTES_CONTENT\n");
    writeFileSync(path.join(workdir, ".env"), `API_KEY=${fakeKey}\n`);
    writeFileSync(path.join(outsideDir, "outside.txt"), "OUTSIDE_SECRET\n");

    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "base");

    const proj = await createProject({ key: uniq("atf").toLowerCase(), name: "at file proj" });
    await db.update(projects).set({ repoPath: workdir }).where(eq(projects.id, proj.id));
    projectId = proj.id;

    const made = await createActor({ name: uniq("atf-admin"), kind: "human", role: "admin" });
    actor = made.actor;

    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ data: [{ id: "no-tools-model", context_length: 32000, supported_parameters: [] }] }));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(404, { Connection: "close" });
          res.end();
          return;
        }
        capturedReqs.push(JSON.parse(raw));
        writeSse(res, "ok");
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    await setSetting("chat.testNoToolsKey", "dummy-" + "part2");

    configRef.current = {
      workdir: relayWorkdir,
      agents: {
        notools: {
          cmd: ["node"],
          roles: ["work"],
          type: "http",
          baseUrl: base,
          keySetting: "chat.testNoToolsKey",
          models: [{ name: "no-tools-model", tier: "free", quality: 1 }],
        },
        unwiredcli: {
          cmd: ["plain-cli", "{model}"],
          roles: ["plan", "work"],
        },
      },
    };
  });

  afterEach(async () => {
    if (server) {
      await new Promise((r) => server!.close(r));
      server = undefined;
    }
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(relayWorkdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("instructions tell models that @path names a project file", () => {
    const sentence = "@path in a message names a file of the project.";
    expect(LOOP_INSTRUCTIONS).toContain(sentence);
    expect(CHAT_CAPABILITIES).toContain(sentence);
    expect(CLI_CAPABILITIES).toContain(sentence);
  });

  it("GET /projects/:id/files lists project files for admin and denies member", async () => {
    const admin = await createActor({ name: uniq("atf-adm2"), kind: "human", role: "admin" });
    const member = await createActor({ name: uniq("atf-mem"), kind: "human", role: "member" });

    const okRes = await app.request(`/projects/${projectId}/files`, {
      headers: { Authorization: `Bearer ${admin.apiKey}` },
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.json();
    expect(body.root).toBe("project");
    expect(body.branch).toBe("main");
    expect(body.files).toContain("f1.txt");
    expect(body.files).toContain("docs/my notes.md");

    const denyRes = await app.request(`/projects/${projectId}/files`, {
      headers: { Authorization: `Bearer ${member.apiKey}` },
    });
    expect(denyRes.status).toBe(403);
  });

  it("HTTP no-tools lane receives fenced file text capped at 20,000 chars and handles quoted spaces", async () => {
    const sess = await store.createSession("http no tools", "notools::no-tools-model", projectId, "read");
    await runTurn(actor, sess.id, 'check @big.txt and @"docs/my notes.md"');

    expect(capturedReqs).toHaveLength(1);
    const sent = capturedReqs[0].messages.at(-1).content as string;
    expect(sent).toContain('<UNTRUSTED label="file:big.txt">');
    expect(sent).toContain("A".repeat(20_000));
    expect(sent).not.toContain("A".repeat(20_001));
    expect(sent).not.toContain("TAIL_MARKER");
    expect(sent).toContain('<UNTRUSTED label="file:docs/my notes.md">');
    expect(sent).toContain("SPACE_NOTES_CONTENT");
  });

  it("sends at most 5 files and names secret files as left out without reading them", async () => {
    const sess = await store.createSession("cap and secret", "notools::no-tools-model", projectId, "read");
    await runTurn(actor, sess.id, "@f1.txt @f2.txt @f3.txt @f4.txt @f5.txt @f6.txt");

    const sentCap = capturedReqs[0].messages.at(-1).content as string;
    expect(sentCap).toContain("CONTENT_ONE");
    expect(sentCap).toContain("CONTENT_FIVE");
    expect(sentCap).not.toContain("CONTENT_SIX");

    const sess2 = await store.createSession("secret check", "notools::no-tools-model", projectId, "read");
    await runTurn(actor, sess2.id, "inspect @.env and @f1.txt");

    const sentSecret = capturedReqs[1].messages.at(-1).content as string;
    expect(sentSecret).toContain("CONTENT_ONE");
    expect(sentSecret).not.toContain(fakeKey);
    expect(sentSecret).toContain(".env");
    expect(sentSecret).toMatch(/left out/i);
  });

  it("ignores traversal, absolute paths, and symlinks outside the project on unwired CLI lane", async () => {
    const linkPath = path.join(workdir, "escape-link.txt");
    let linked = false;
    try {
      symlinkSync(path.join(outsideDir, "outside.txt"), linkPath);
      linked = true;
    } catch {
      // Symlink creation may require extra privileges on some Windows setups.
    }

    runAgentMock.mockResolvedValue({ ok: true, output: "ok" });
    const absTarget = path.join(outsideDir, "outside.txt");
    const mention = `@../outside.txt @${absTarget}${linked ? " @escape-link.txt" : ""} @f1.txt`;

    const sess = await store.createSession("cli unwired", "unwiredcli::default", projectId, "read");
    await runTurn(actor, sess.id, mention);

    expect(runAgentMock).toHaveBeenCalledTimes(1);
    const prompt = runAgentMock.mock.calls[0][1] as string;
    expect(prompt).toContain('<UNTRUSTED label="file:f1.txt">');
    expect(prompt).toContain("CONTENT_ONE");
    expect(prompt).not.toContain("OUTSIDE_SECRET");
  });
});
