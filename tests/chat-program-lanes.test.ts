import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import * as store from "../src/chat/store.js";
import { answerQuestion, classifyTool, decide, QUESTION_TIMEOUT_MS } from "../src/chat/gate.js";
import { registerGateTurn, runTurn, stopTurn, unregisterGateTurn } from "../src/chat/turns.js";
import { CODEX_NO_ASK_REASON, laneLevelReasons, laneLevels, laneWorks } from "../src/chat/roster.js";
import { agyFirewallHookCommand, chatCodexCmd } from "../src/relay/wall.js";
import { AGY_HOOK_NAME } from "../src/forge/agy-hook.js";
import { chatKey, sandboxPath } from "../src/forge/sandbox.js";
import { programEnv } from "../src/chat/agent.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeFakeBin(base: string, dir: string): string {
  const name = process.platform === "win32" ? `${base}.exe` : base;
  const bin = join(dir, name);
  try { linkSync(process.execPath, bin); } catch { copyFileSync(process.execPath, bin); }
  return bin;
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "chat-prog-repo-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "hello.txt"), "initial\n");
  writeFileSync(join(dir, "AGENTS.md"), "RULE_FROM_PROJECT=always-be-brief\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "init");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `P-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("prog-proj"),
    repoPath,
  }).returning();
  return p;
}

async function waitForQuestion(sessionId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length > 0) return qs[0];
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for open question on ${sessionId}`);
}

async function runHook(
  stdinPayload: unknown,
  env: Record<string, string>,
): Promise<{ decision: string; reason?: string }> {
  const cmd = agyFirewallHookCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, {
      shell: true,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", () => {
      if (!stdout.trim()) return reject(new Error(`empty hook stdout. stderr: ${stderr}`));
      try {
        resolve(JSON.parse(stdout.trim()) as { decision: string; reason?: string });
      } catch (e) {
        reject(new Error(`bad hook stdout: ${stdout} (${String(e)})`));
      }
    });
    child.stdin.end(typeof stdinPayload === "string" ? stdinPayload : JSON.stringify(stdinPayload));
  });
}

async function startGateServer(handler?: (req: { body: string; send: (status: number, body: string) => void }) => void): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (handler) {
        handler({
          body,
          send: (status, out) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(out);
          },
        });
        return;
      }
      const r = await app.request(req.url ?? "/chat/gate", {
        method: req.method ?? "POST",
        headers: { "content-type": req.headers["content-type"] ?? "application/json" },
        body,
      });
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(await r.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${addr.port}/chat/gate` };
}

describe("chat program lanes (codex and agy)", () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];
  const savedRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
  const savedPort = process.env.PORT;
  const savedServerKey = process.env.VIBEOPS_SERVER_TEST_KEY;
  const savedDbUrl = process.env.DATABASE_URL;
  const savedHome = process.env.VIBEOPS_HOME;

  const track = (d: string) => {
    tempDirs.push(d);
    return d;
  };

  beforeEach(() => {
    process.env.VIBEOPS_SERVER_TEST_KEY = "srv_" + "secret_value";
  });

  afterEach(async () => {
    while (servers.length) {
      const s = servers.pop()!;
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
    if (savedRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
    else process.env.VIBEOPS_RELAY_CONFIG = savedRelayConfig;
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    if (savedServerKey === undefined) delete process.env.VIBEOPS_SERVER_TEST_KEY;
    else process.env.VIBEOPS_SERVER_TEST_KEY = savedServerKey;
    if (savedDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDbUrl;
    if (savedHome === undefined) delete process.env.VIBEOPS_HOME;
    else process.env.VIBEOPS_HOME = savedHome;
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  function writeRelayConfig(dir: string, agents: Record<string, unknown>): string {
    const file = join(dir, "relay.json");
    const workdir = join(dir, "relay-workdir");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(file, JSON.stringify({ workdir, agents }));
    process.env.VIBEOPS_RELAY_CONFIG = file;
    return file;
  }

  function writeCodexPretendScript(dir: string, reportFile: string): string {
    const script = join(dir, "fake-codex.mjs");
    writeFileSync(script, `
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const reportFile = ${JSON.stringify(reportFile)};
const argv = process.argv.slice(2);
const cwd = process.cwd();
const hasWriteFlag = argv.includes("workspace-write");
let prompt = "";
try { prompt = readFileSync(0, "utf8"); } catch {}
writeFileSync(reportFile, JSON.stringify({
  argv,
  cwd,
  prompt: prompt || argv.join("\\n"),
  env: {
    hasServerKey: "VIBEOPS_SERVER_TEST_KEY" in process.env,
    hasDbUrl: "DATABASE_URL" in process.env,
    hasPort: "PORT" in process.env,
    home: process.env.VIBEOPS_HOME ?? null,
    laneCustom: process.env.LANE_CUSTOM_NAME ?? null,
    hasChatKey: "VIBEOPS_CHAT_KEY" in process.env,
  },
}));
if (hasWriteFlag) {
  writeFileSync(join(cwd, "from-codex.txt"), "codex wrote this\\n");
}
process.stdout.write("codex-reply-ok");
`);
    return script;
  }

  it("chatCodexCmd adds workspace-write without network and refuses own permission flags", () => {
    const cmd = ["codex", "exec", "-C", "{workdir}", "{prompt}"];
    const out = chatCodexCmd(cmd);
    expect(out).toEqual(["codex", "exec", "--sandbox", "workspace-write", "--ephemeral", "--skip-git-repo-check", "-C", "{workdir}", "{prompt}"]);
    expect(out?.join(" ")).not.toMatch(/network/i);
    expect(chatCodexCmd(["codex", "exec", "--sandbox", "read-only", "{prompt}"])).toBeNull();
    expect(chatCodexCmd(["codex", "exec", "--full-auto", "{prompt}"])).toBeNull();
    expect(chatCodexCmd(["codex", "login"])).toBeNull();
    expect(chatCodexCmd(["agy", "{prompt}"])).toBeNull();
  });

  it("codex works in the chat copy at Edit freely", async () => {
    const dir = track(mkdtempSync(join(tmpdir(), "codex-edit-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("cx"), kind: "human", role: "admin" });
    const bin = makeFakeBin("codex", dir);
    const report = join(dir, "report.json");
    const script = writeCodexPretendScript(dir, report);
    const liveHome = process.env.VIBEOPS_HOME;
    process.env.DATABASE_URL = "postgres://example.invalid/db";
    process.env.PORT = "9999";

    writeRelayConfig(dir, {
      codex: {
        cmd: [bin, script, "exec", "{prompt}"],
        roles: ["work"],
        env: { LANE_CUSTOM_NAME: "kept-by-lane" },
      },
    });

    const sess = await store.createSession("codex edit", "codex::default", proj.id, "edit");
    await runTurn(actor, sess.id, "make a file");
    const data = JSON.parse(readFileSync(report, "utf8"));
    const copy = sandboxPath(chatKey(sess.id));

    expect(data.cwd).toBe(copy);
    expect(data.argv).toContain("--sandbox");
    expect(data.argv).toContain("workspace-write");
    expect(data.argv.join(" ")).not.toMatch(/network/i);
    expect(data.prompt).toContain("RULE_FROM_PROJECT=always-be-brief");
    // Environment isolation: no server key, db url, port, or live home; lane's own vars stay.
    expect(data.env.hasServerKey).toBe(false);
    expect(data.env.hasDbUrl).toBe(false);
    expect(data.env.hasPort).toBe(false);
    expect(data.env.home).not.toBe(liveHome);
    expect(data.env.laneCustom).toBe("kept-by-lane");
    expect(data.env.hasChatKey).toBe(true);

    // Original repo untouched; copy committed as checkpoint with changed stats.
    expect(existsSync(join(repo, "from-codex.txt"))).toBe(false);
    const msgs = await store.getMessages(sess.id);
    const answer = msgs.at(-1)!;
    expect(answer.meta?.status).toBe("ok");
    expect(answer.meta?.checkpoint).toMatch(/^[0-9a-f]{40}$/);
    expect(answer.meta?.changed).toMatchObject({ files: 1, additions: 1, deletions: 0 });
  });

  it("codex at Work freely works in the chat copy; Ask first and marked chats stay read-only with notices", async () => {
    const dir = track(mkdtempSync(join(tmpdir(), "codex-levels-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("cx2"), kind: "human", role: "admin" });
    const bin = makeFakeBin("codex", dir);
    const report = join(dir, "report.json");
    const script = writeCodexPretendScript(dir, report);

    writeRelayConfig(dir, {
      codex: { cmd: [bin, script, "exec", "{prompt}"], roles: ["work"] },
    });

    // Work freely -> writes in copy
    const sFree = await store.createSession("codex free", "codex::default", proj.id, "free");
    await runTurn(actor, sFree.id, "write freely");
    const freeData = JSON.parse(readFileSync(report, "utf8"));
    expect(freeData.cwd).toBe(sandboxPath(chatKey(sFree.id)));
    expect(freeData.argv).toContain("workspace-write");
    expect((await store.getMessages(sFree.id)).at(-1)?.meta?.checkpoint).toMatch(/^[0-9a-f]{40}$/);

    // Ask first -> read-only in project folder, notice line first
    const sAsk = await store.createSession("codex ask", "codex::default", proj.id, "ask");
    await runTurn(actor, sAsk.id, "ask turn");
    const askData = JSON.parse(readFileSync(report, "utf8"));
    expect(askData.cwd).toBe(repo);
    expect(askData.argv).toContain("read-only");
    expect(askData.argv).not.toContain("workspace-write");
    const askMsg = (await store.getMessages(sAsk.id)).at(-1)!;
    expect(askMsg.body.startsWith(CODEX_NO_ASK_REASON)).toBe(true);
    expect(askMsg.meta?.checkpoint).toBeUndefined();

    // Marked chat at Edit freely and Work freely -> read-only with origins line
    for (const level of ["edit", "free"] as const) {
      const sMarked = await store.createSession(`codex marked ${level}`, "codex::default", proj.id, level);
      await store.markForeign(sMarked.id, "https://foreign.example");
      await runTurn(actor, sMarked.id, "marked turn");
      const mData = JSON.parse(readFileSync(report, "utf8"));
      expect(mData.cwd).toBe(repo);
      expect(mData.argv).toContain("read-only");
      expect(mData.argv).not.toContain("workspace-write");
      const mMsg = (await store.getMessages(sMarked.id)).at(-1)!;
      expect(mMsg.body.startsWith("This chat has read https://foreign.example. Codex only reads until you trust the chat again.")).toBe(true);
      expect(mMsg.meta?.checkpoint).toBeUndefined();
    }
  });

  it("agy hook talks to the gate server and fails closed on every error", async () => {
    const turnId = randomUUID();
    const key = "k_" + randomUUID().replace(/-/g, "");
    let mode: "allow" | "deny" | "ask" | "broken-json" | "bad-shape" = "allow";
    const { server, url } = await startGateServer(({ body, send }) => {
      const parsed = JSON.parse(body);
      if (parsed.turn !== turnId || parsed.key !== key) {
        send(403, JSON.stringify({ decision: "deny", reason: "wrong key" }));
        return;
      }
      if (mode === "allow") send(200, JSON.stringify({ decision: "allow" }));
      else if (mode === "deny") send(200, JSON.stringify({ decision: "deny", reason: "nope" }));
      else if (mode === "ask") setTimeout(() => send(200, JSON.stringify({ decision: "allow" })), 150);
      else if (mode === "broken-json") send(200, "{not valid json");
      else if (mode === "bad-shape") send(200, JSON.stringify({ ok: true }));
    });
    servers.push(server);

    const env = { VIBEOPS_CHAT_GATE_URL: url, VIBEOPS_CHAT_GATE_KEY: key, VIBEOPS_CHAT_GATE_TURN: turnId };
    const call = { toolCall: { name: "write_to_file", args: { TargetFile: "a.txt" } } };

    // allow
    mode = "allow";
    expect(await runHook(call, env)).toEqual({ decision: "allow" });
    // deny
    mode = "deny";
    expect(await runHook(call, env)).toEqual({ decision: "deny", reason: "nope" });
    // ask (delayed allow)
    mode = "ask";
    expect(await runHook(call, env)).toEqual({ decision: "allow" });
    // wrong key
    expect((await runHook(call, { ...env, VIBEOPS_CHAT_GATE_KEY: "bad_" + "key" })).decision).toBe("deny");
    // broken JSON reply
    mode = "broken-json";
    expect((await runHook(call, env)).decision).toBe("deny");
    // invalid shape reply
    mode = "bad-shape";
    expect((await runHook(call, env)).decision).toBe("deny");
    // dead key / no server
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    servers.pop();
    expect((await runHook(call, env)).decision).toBe("deny");
  });

  it("POST /chat/gate requires a live turn key and rejects invalid bodies", async () => {
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const sess = await store.createSession("gate route", "sonnet", proj.id, "read");
    const turnId = randomUUID();
    const key = "tk_" + randomUUID().replace(/-/g, "");
    registerGateTurn(turnId, sess.id, key);

    try {
      // Non-object body -> 400
      const rArr = await app.request("/chat/gate", { method: "POST", headers: { "content-type": "application/json" }, body: "[]" });
      expect(rArr.status).toBe(400);
      // Missing fields -> 400
      const rMiss = await app.request("/chat/gate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ turn: turnId }) });
      expect(rMiss.status).toBe(400);
      // Wrong key -> 403
      const rBad = await app.request("/chat/gate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ turn: turnId, key: "wrong_" + "key", tool: "view_file", args: {} }) });
      expect(rBad.status).toBe(403);
      // Valid key -> reaches decide (read allowed at read level, write denied)
      const rRead = await app.request("/chat/gate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turn: turnId, key, tool: "view_file", args: { AbsolutePath: join(repo, "src", "hello.txt") } }),
      });
      expect(rRead.status).toBe(200);
      expect(await rRead.json()).toEqual({ decision: "allow" });
      const rWrite = await app.request("/chat/gate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turn: turnId, key, tool: "write_to_file", args: { TargetFile: join(repo, "x.txt") } }),
      });
      expect(rWrite.status).toBe(200);
      expect((await rWrite.json()).decision).toBe("deny");
    } finally {
      unregisterGateTurn(turnId);
    }

    // Dead key after turn ends -> 403
    const rDead = await app.request("/chat/gate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ turn: turnId, key, tool: "view_file", args: {} }),
    });
    expect(rDead.status).toBe(403);
  });

  it("agy turn asks the gate for a write: allow lands in copy with clean checkpoint, deny leaves nothing", async () => {
    const { server } = await startGateServer();
    servers.push(server);
    const addr = server.address() as { port: number };
    process.env.PORT = String(addr.port);
    process.env.DATABASE_URL = "postgres://example.invalid/db";
    const liveHome = process.env.VIBEOPS_HOME;

    const dir = track(mkdtempSync(join(tmpdir(), "agy-turn-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("agy"), kind: "human", role: "admin" });
    const bin = makeFakeBin("agy", dir);
    const report = join(dir, "agy-report.json");
    const script = join(dir, "fake-agy.mjs");
    writeFileSync(script, `
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cwd = process.cwd();
const hookConfig = JSON.parse(readFileSync(join(cwd, ".agents", "hooks.json"), "utf8"));
const rule = hookConfig[${JSON.stringify(AGY_HOOK_NAME)}].PreToolUse[0];
const target = join(cwd, "from-agy.txt");
const hookRes = spawnSync(rule.hooks[0].command, {
  shell: true,
  input: JSON.stringify({ toolCall: { name: "write_to_file", args: { TargetFile: target } } }),
  env: process.env,
  encoding: "utf8",
});
const decision = JSON.parse(hookRes.stdout.trim());
if (decision.decision === "allow") {
  writeFileSync(target, "agy wrote this\\n");
}
writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  matcher: rule.matcher,
  timeout: rule.hooks[0].timeout,
  decision,
  env: {
    hasServerKey: "VIBEOPS_SERVER_TEST_KEY" in process.env,
    hasDbUrl: "DATABASE_URL" in process.env,
    hasPort: "PORT" in process.env,
    home: process.env.VIBEOPS_HOME ?? null,
    laneCustom: process.env.LANE_CUSTOM_NAME ?? null,
    hasGateUrl: !!process.env.VIBEOPS_CHAT_GATE_URL,
    hasGateKey: !!process.env.VIBEOPS_CHAT_GATE_KEY,
    hasGateTurn: !!process.env.VIBEOPS_CHAT_GATE_TURN,
  },
}));
process.stdout.write("agy-done:" + decision.decision);
`);

    writeRelayConfig(dir, {
      agy: {
        cmd: [bin, script, "{prompt}"],
        roles: ["work"],
        env: { LANE_CUSTOM_NAME: "agy-kept" },
      },
    });

    // 1. Allowed write
    const sAllow = await store.createSession("agy allow", "agy::default", proj.id, "ask");
    const allowTurn = runTurn(actor, sAllow.id, "create file");
    const q1 = await waitForQuestion(sAllow.id);
    expect(q1.tool).toBe("write_to_file");
    await answerQuestion(q1.id, { answer: "once" });
    await allowTurn;

    const r1 = JSON.parse(readFileSync(report, "utf8"));
    expect(r1.matcher).toBe(".*");
    expect(r1.timeout).toBeGreaterThan(QUESTION_TIMEOUT_MS / 1000);
    expect(r1.decision).toEqual({ decision: "allow" });
    expect(r1.env.hasServerKey).toBe(false);
    expect(r1.env.hasDbUrl).toBe(false);
    expect(r1.env.hasPort).toBe(false);
    expect(r1.env.home).not.toBe(liveHome);
    expect(r1.env.laneCustom).toBe("agy-kept");
    expect(r1.env.hasGateUrl).toBe(true);
    expect(r1.env.hasGateKey).toBe(true);
    expect(r1.env.hasGateTurn).toBe(true);

    const copy1 = sandboxPath(chatKey(sAllow.id));
    expect(existsSync(join(copy1, "from-agy.txt"))).toBe(true);
    expect(existsSync(join(repo, "from-agy.txt"))).toBe(false);
    // Hook removed from disk and absent from checkpoint commit.
    expect(existsSync(join(copy1, ".agents", "hooks.json"))).toBe(false);
    expect(existsSync(join(copy1, ".forge", "agy-hook-backup.json"))).toBe(false);
    const committedFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: copy1, encoding: "utf8" });
    expect(committedFiles).toContain("from-agy.txt");
    expect(committedFiles).not.toContain(".agents/hooks.json");
    expect(committedFiles).not.toContain(".forge/agy-hook-backup.json");
    const m1 = (await store.getMessages(sAllow.id)).at(-1)!;
    expect(m1.meta?.checkpoint).toMatch(/^[0-9a-f]{40}$/);
    expect(m1.meta?.changed).toMatchObject({ files: 1, additions: 1, deletions: 0 });

    // 2. Refused write
    const sDeny = await store.createSession("agy deny", "agy::default", proj.id, "ask");
    const denyTurn = runTurn(actor, sDeny.id, "try create file");
    const q2 = await waitForQuestion(sDeny.id);
    await answerQuestion(q2.id, { answer: "no", text: "not allowed" });
    await denyTurn;

    const r2 = JSON.parse(readFileSync(report, "utf8"));
    expect(r2.decision).toEqual({ decision: "deny", reason: "not allowed" });
    const copy2 = sandboxPath(chatKey(sDeny.id));
    expect(existsSync(join(copy2, "from-agy.txt"))).toBe(false);
    expect((await store.getMessages(sDeny.id)).at(-1)?.meta?.checkpoint).toBeUndefined();
  });

  it("stopping a working program turn keeps its checkpoint", async () => {
    const dir = track(mkdtempSync(join(tmpdir(), "codex-stop-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("cxstop"), kind: "human", role: "admin" });
    const bin = makeFakeBin("codex", dir);
    const marker = join(dir, "wrote.flag");
    const script = join(dir, "slow-codex.mjs");
    writeFileSync(script, `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(process.cwd(), "partial.txt"), "partial edit\\n");
writeFileSync(${JSON.stringify(marker)}, "ready");
setTimeout(() => {}, 30000);
`);

    writeRelayConfig(dir, {
      codex: { cmd: [bin, script, "exec", "{prompt}"], roles: ["work"] },
    });

    const sess = await store.createSession("codex stop", "codex::default", proj.id, "edit");
    const turn = runTurn(actor, sess.id, "start editing");
    const deadline = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(marker)).toBe(true);
    expect(stopTurn(sess.id)).toBe(true);
    await turn;

    const msg = (await store.getMessages(sess.id)).at(-1)!;
    expect(msg.meta?.status).toBe("stopped");
    expect(msg.meta?.checkpoint).toMatch(/^[0-9a-f]{40}$/);
    expect(msg.meta?.changed).toMatchObject({ files: 1, additions: 1, deletions: 0 });
  });

  it("maps agy tool names and AbsolutePath to gate kinds", async () => {
    expect(classifyTool("run_command")).toBe("command");
    for (const t of ["write_to_file", "replace_file_content", "multi_replace_file_content"]) {
      expect(classifyTool(t)).toBe("edit");
    }
    for (const t of ["view_file", "list_dir", "grep_search", "find_by_name"]) {
      expect(classifyTool(t)).toBe("read");
    }
    expect(classifyTool("unknown_custom_tool")).toBe("other");

    const repo = track(makeTempRepo());
    const outside = track(mkdtempSync(join(tmpdir(), "outside-")));
    const proj = await makeProject(repo);
    const sess = await store.createSession("abs path", "sonnet", proj.id, "read");
    const outsideFile = join(outside, "nope.txt");
    writeFileSync(outsideFile, "secret");
    expect((await decide({ sessionId: sess.id, turnId: randomUUID(), tool: "view_file", input: { AbsolutePath: outsideFile } })).kind).toBe("refuse");
    expect(await decide({ sessionId: sess.id, turnId: randomUUID(), tool: "view_file", input: { AbsolutePath: join(repo, "src", "hello.txt") } })).toEqual({ kind: "allow" });
  });

  it("roster reports allowed levels and reasons per lane", async () => {
    const dir = track(mkdtempSync(join(tmpdir(), "roster-levels-")));
    const { apiKey } = await createActor({ name: uniq("rost"), kind: "human", role: "admin" });
    writeRelayConfig(dir, {
      codex: { cmd: ["codex", "exec", "{prompt}"], roles: ["work"] },
      codexRo: { cmd: ["codex", "exec", "--sandbox", "read-only", "{prompt}"], roles: ["plan"] },
      agy: { cmd: ["agy", "{prompt}"], roles: ["work"] },
      kimi: { cmd: ["kimi", "{prompt}"], roles: ["plan"] },
      sdk: { cmd: [], type: "sdk", roles: ["work"] },
      api: { cmd: [], type: "http", roles: [], baseUrl: "https://example.invalid/v1", keySetting: "testApiKey" },
    });

    expect(laneWorks({ cmd: ["codex", "exec", "{prompt}"], roles: ["work"] })).toBe(true);
    expect(laneWorks({ cmd: ["codex", "exec", "--sandbox", "read-only", "{prompt}"], roles: ["plan"] })).toBe(false);
    expect(laneWorks({ cmd: ["agy", "{prompt}"], roles: ["work"] })).toBe(true);
    expect(laneWorks({ cmd: ["kimi", "{prompt}"], roles: ["plan"] })).toBe(false);

    expect(laneLevels({ cmd: ["codex", "exec", "{prompt}"], roles: ["work"] })).toEqual(["read", "edit", "free"]);
    expect(laneLevelReasons({ cmd: ["codex", "exec", "{prompt}"], roles: ["work"] }).ask).toBe(CODEX_NO_ASK_REASON);
    expect(laneLevels({ cmd: ["kimi", "{prompt}"], roles: ["plan"] })).toEqual(["read"]);

    const res = await app.request("/chat/models", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(200);
    const roster = (await res.json()) as { agent: string; levels: string[]; levelReasons?: Record<string, string> }[];
    const byName = new Map(roster.map((r) => [r.agent, r]));
    expect(byName.get("codex")?.levels).toEqual(["read", "edit", "free"]);
    expect(byName.get("codex")?.levelReasons?.ask).toBe(CODEX_NO_ASK_REASON);
    expect(byName.get("codexRo")?.levels).toEqual(["read"]);
    expect(byName.get("agy")?.levels).toEqual(["read", "ask", "edit", "free"]);
    expect(byName.get("sdk")?.levels).toEqual(["read", "ask", "edit", "free"]);
    expect(byName.get("api")?.levels).toEqual(["read", "ask", "edit", "free"]);
    expect(byName.get("kimi")?.levels).toEqual(["read"]);
  });

  it("programEnv strips server secrets, home, database, and port while keeping lane variables", () => {
    process.env.VIBEOPS_SERVER_TEST_KEY = "srv_" + "val";
    process.env.CUSTOM_API_TOKEN = "tok_" + "val";
    process.env.DATABASE_URL = "postgres://example.invalid/db";
    process.env.PORT = "8787";
    process.env.VIBEOPS_HOME = "/live/home";

    const env = programEnv(process.cwd(), { MY_LANE_KEY: "keep-me", VIBEOPS_CHAT_KEY: "chat-key" });
    expect(env.VIBEOPS_SERVER_TEST_KEY).toBeUndefined();
    expect(env.CUSTOM_API_TOKEN).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.PORT).toBeUndefined();
    expect(env.VIBEOPS_HOME).toContain("vibeops-worker-home-"); // a test home, never the default one of this computer
    expect(env.MY_LANE_KEY).toBe("keep-me");
    expect(env.VIBEOPS_CHAT_KEY).toBe("chat-key");
  });
});
