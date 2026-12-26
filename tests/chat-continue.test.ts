import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { encodeClaudeProjectDir } from "../src/ingest/sessions/session-project.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { runChatTurn } from "../src/chat/agent.js";
import * as store from "../src/chat/store.js";

const tmpDirs: string[] = [];
const origClaudeDir = process.env.CLAUDE_CONFIG_DIR;
const origCodexHome = process.env.CODEX_HOME;
const origRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeTmp(prefix = "chat-continue-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeJsonl(path: string, lines: unknown[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
}

function writeRelayConfig(workdir: string, agents: Record<string, unknown>): string {
  const cfgPath = join(makeTmp("chat-continue-cfg-"), "relay.json");
  writeFileSync(cfgPath, JSON.stringify({ workdir, agents }), "utf-8");
  return cfgPath;
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("cc-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function memberHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("cc-member"), kind: "human", role: "member" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

function setupClaudeSession(ref: string, folder: string, lines: unknown[]): string {
  const home = makeTmp("chat-continue-home-");
  const emptyCodex = makeTmp("chat-continue-codex-");
  process.env.CLAUDE_CONFIG_DIR = home;
  process.env.CODEX_HOME = emptyCodex;
  const file = join(home, "projects", encodeClaudeProjectDir(folder), `${ref}.jsonl`);
  writeJsonl(file, lines);
  return file;
}

afterEach(() => {
  setChatAgent(runChatTurn);
  if (origClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = origClaudeDir;
  if (origCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = origCodexHome;
  if (origRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
  else process.env.VIBEOPS_RELAY_CONFIG = origRelayConfig;
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("chat continue from session", () => {
  test("chat begins with the hand-over", async () => {
    const repo = makeTmp("chat-continue-repo-");
    const ref = uniq("sess-start");
    setupClaudeSession(ref, repo, [
      { type: "custom-title", customTitle: "Fix payment retry" },
      { type: "user", timestamp: "2026-12-26T10:00:00.000Z", cwd: repo, message: { content: "Check the retry loop" } },
      { type: "assistant", timestamp: "2026-12-26T10:01:00.000Z", message: { model: "model-a", stop_reason: "end_turn", content: [{ type: "text", text: "Looking at retry logic now" }] } },
      { type: "user", timestamp: "2026-12-26T10:02:00.000Z", cwd: repo, message: { content: "Update the backoff limit" } },
      { type: "assistant", timestamp: "2026-12-26T10:03:00.000Z", isApiErrorMessage: true, message: { content: [{ type: "text", text: "This session belongs to another sign-in" }] } },
    ]);
    process.env.VIBEOPS_RELAY_CONFIG = writeRelayConfig(repo, {});

    const h = await adminHeaders();
    const res = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: ref }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    const msgs = await store.getMessages(created.id);
    expect(msgs).toHaveLength(1);
    const first = msgs[0];
    expect(first.role).toBe("assistant");
    expect(first.meta?.summary).toEqual({
      upTo: "",
      count: 2,
      from: { title: "Fix payment retry", program: "Claude Code" },
    });
    expect(first.body).toContain("Check the retry loop");
    expect(first.body).toContain("Update the backoff limit");
    expect(first.body).toMatch(/<UNTRUSTED label="session">[\s\S]*Looking at retry logic now[\s\S]*<\/UNTRUSTED>/);
  });

  test("first turn of a fake lane gets the hand-over", async () => {
    const repo = makeTmp("chat-continue-repo-");
    const ref = uniq("sess-turn");
    setupClaudeSession(ref, repo, [
      { type: "custom-title", customTitle: "Refactor parser" },
      { type: "user", timestamp: "2026-12-26T10:00:00.000Z", cwd: repo, message: { content: "Split the tokenizer out" } },
      { type: "assistant", timestamp: "2026-12-26T10:01:00.000Z", message: { model: "model-a", stop_reason: "end_turn", content: [{ type: "text", text: "Created tokenizer module" }] } },
    ]);
    process.env.VIBEOPS_RELAY_CONFIG = writeRelayConfig(repo, {});

    const { actor, apiKey } = await createActor({ name: uniq("cc-turn"), kind: "human", role: "admin" });
    const h = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const res = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: ref }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();

    let seenPrompt = "";
    setChatAgent(async (params) => {
      seenPrompt = params.userBody;
      return { ok: true, text: "Continuing" };
    });
    await runTurn(actor, created.id, "Go ahead with step 2");
    expect(seenPrompt).toContain("Split the tokenizer out");
    expect(seenPrompt).toContain("Created tokenizer module");
    expect(seenPrompt).toContain("Go ahead with step 2");
  });

  test("limit follows the window of the model", async () => {
    const repo = makeTmp("chat-continue-repo-");
    const ref = uniq("sess-big");
    const bigLine = "x".repeat(12_000);
    const lines: unknown[] = [
      { type: "custom-title", customTitle: "Very long session" },
      { type: "user", timestamp: "2026-12-26T10:00:00.000Z", cwd: repo, message: { content: "Summarize everything" } },
      { type: "assistant", timestamp: "2026-12-26T10:01:00.000Z", isCompactSummary: true, message: { content: [{ type: "text", text: bigLine.repeat(4) }] } },
      { type: "user", timestamp: "2026-12-26T10:02:00.000Z", cwd: repo, message: { content: "Keep going" } },
      { type: "assistant", timestamp: "2026-12-26T10:03:00.000Z", message: { model: "model-a", stop_reason: "end_turn", content: [{ type: "text", text: "y".repeat(3_000) }] } },
    ];
    setupClaudeSession(ref, repo, lines);
    process.env.VIBEOPS_RELAY_CONFIG = writeRelayConfig(repo, {
      "lane-small": { cmd: ["agent"], type: "sdk", roles: ["work"], contextTokens: 10_000, models: [{ name: "model-s", tier: "cheap", quality: 3 }] },
    });

    const h = await adminHeaders();
    const smallRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: ref, model: "lane-small::model-s" }),
    });
    expect(smallRes.status).toBe(201);
    const smallMsgs = await store.getMessages((await smallRes.json()).id);
    expect(smallMsgs[0].body.length).toBeLessThanOrEqual(10_000);

    const defRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: ref }),
    });
    expect(defRes.status).toBe(201);
    const defMsgs = await store.getMessages((await defRes.json()).id);
    expect(defMsgs[0].body.length).toBeLessThanOrEqual(32_768);
  });

  test("project and title come from the session", async () => {
    const repo = makeTmp("chat-continue-proj-");
    const proj = await createProject({ key: uniq("cc"), name: uniq("Demo") });
    await updateProjectRepo(proj.id, repo);

    const ref = uniq("sess-proj");
    setupClaudeSession(ref, repo, [
      { type: "custom-title", customTitle: "Ship release notes" },
      { type: "user", timestamp: new Date().toISOString(), cwd: repo, message: { content: "Draft the notes" } },
      { type: "assistant", timestamp: new Date().toISOString(), isApiErrorMessage: true, message: { content: [{ type: "text", text: "Prompt is too long" }] } },
    ]);
    process.env.VIBEOPS_RELAY_CONFIG = writeRelayConfig(repo, {});

    const h = await adminHeaders();
    const recentRes = await app.request(`/sessions/recent?projectId=${proj.id}`, { headers: h });
    expect(recentRes.status).toBe(200);
    const recent = await recentRes.json();
    const found = recent.sessions.find((s: any) => s.ref === ref);
    expect(found).toMatchObject({ title: "Ship release notes", projectId: proj.id, stopped: "too long", why: "it was too long" });

    const hoRes = await app.request(`/sessions/handover?ref=${encodeURIComponent(ref)}`, { headers: h });
    expect(hoRes.status).toBe(200);
    expect((await hoRes.json()).text).toContain("Draft the notes");

    const badHo = await app.request("/sessions/handover", { headers: h });
    expect(badHo.status).toBe(400);

    const res = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: ref }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.title).toBe("Ship release notes");
    expect(created.projectId).toBe(proj.id);
  });

  test("unknown ref answers 404 with the sentence", async () => {
    const repo = makeTmp("chat-continue-empty-");
    process.env.CLAUDE_CONFIG_DIR = makeTmp("chat-continue-no-claude-");
    process.env.CODEX_HOME = makeTmp("chat-continue-no-codex-");
    process.env.VIBEOPS_RELAY_CONFIG = writeRelayConfig(repo, {});

    const before = await store.listSessions({ limit: 500 });
    const h = await adminHeaders();
    const res = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: "missing-ref-999" }),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain("No session found with ref");
    const after = await store.listSessions({ limit: 500 });
    expect(after).toHaveLength(before.length);
  });

  test("a member key is refused", async () => {
    const h = await memberHeaders();
    const postRes = await app.request("/chat/sessions", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ continueFrom: "any-ref" }),
    });
    expect(postRes.status).toBe(403);
    expect((await app.request("/sessions/recent", { headers: h })).status).toBe(403);
    expect((await app.request("/sessions/handover?ref=any-ref", { headers: h })).status).toBe(403);
  });
});
