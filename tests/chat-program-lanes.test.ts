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
import { answerQuestion, classifyTool, decide, questionWaitMs } from "../src/chat/gate.js";
import { registerGateTurn, resetCodexSandboxFallback, runTurn, stopTurn, unregisterGateTurn } from "../src/chat/turns.js";
import { CODEX_NO_ASK_REASON, laneLevelReasons, laneLevels, laneWorks } from "../src/chat/roster.js";
import { formatStepSummary } from "../src/chat/work.js";
import { agyFirewallHookCommand, chatCodexCmd, codexResumeCmd } from "../src/relay/wall.js";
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
    resetCodexSandboxFallback();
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
    expect(out).toEqual(["codex", "exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-C", "{workdir}", "{prompt}"]);
    expect(out?.join(" ")).not.toMatch(/network/i);
    expect(chatCodexCmd(["codex", "exec", "--sandbox", "read-only", "{prompt}"])).toBeNull();
    expect(chatCodexCmd(["codex", "exec", "--full-auto", "{prompt}"])).toBeNull();
    expect(chatCodexCmd(["codex", "login"])).toBeNull();
    expect(chatCodexCmd(["agy", "{prompt}"])).toBeNull();
    expect(codexResumeCmd(["codex", "exec", "-C", "{workdir}", "--model", "m", "{prompt}"], "tid-1", "workspace-write"))
      .toEqual(["codex", "exec", "resume", "--skip-git-repo-check", "-c", 'sandbox_mode="workspace-write"', "--model", "m", "tid-1", "{prompt}"]);
    expect(codexResumeCmd(["codex", "exec", "--sandbox", "read-only", "{prompt}"], "tid-1", "read-only"))
      .toEqual(["codex", "exec", "resume", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', "tid-1", "{prompt}"]);
    expect(codexResumeCmd(["codex", "exec", "--full-auto", "{prompt}"], "tid-1", "read-only")).toBeNull();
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
    expect(r1.timeout).toBeGreaterThan((await questionWaitMs()) / 1000);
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

  it("codex streams events, stores thread_id, resumes with only new message, and retries fresh on failed resume", async () => {
    const dir = track(mkdtempSync(join(tmpdir(), "codex-resume-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("cxres"), kind: "human", role: "admin" });
    const bin = makeFakeBin("codex", dir);
    const logFile = join(dir, "codex-calls.jsonl");
    const modeFile = join(dir, "mode.txt");
    writeFileSync(modeFile, "ok");
    const script = join(dir, "fake-codex-json.mjs");
    writeFileSync(script, `
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const isResume = argv.includes("resume");
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, home: process.env.VIBEOPS_HOME ?? null }) + "\\n");
if (isResume && mode === "fail-resume") {
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "session missing" } }) + "\\n");
  process.exit(1);
}
const tid = isResume ? "tid-123" : (mode === "fail-resume" ? "tid-456" : "tid-123");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: tid }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "echo ok", aggregated_output: "ok\\n", exit_code: 0, status: "completed" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: isResume ? "resumed-reply" : "fresh-reply" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: isResume ? { input_tokens: 180, cached_input_tokens: 90, cache_write_input_tokens: 0, output_tokens: 25 } : { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 10 } }) + "\\n");
`);
    writeRelayConfig(dir, {
      codex: { cmd: [bin, script, "exec", "-C", "{workdir}", "{prompt}"], roles: ["work"] },
    });

    const sess = await store.createSession("codex resume", "codex::default", proj.id, "edit");
    await runTurn(actor, sess.id, "first msg");
    let after1 = (await store.getSession(sess.id))!;
    expect(after1.sdkSessionId).toBe("tid-123");
    const m1 = (await store.getMessages(sess.id)).at(-1)!;
    expect(m1.body).toBe("fresh-reply");
    expect(m1.meta?.use).toEqual({ in: 60, cached: 40, out: 10 });
    expect(m1.meta?.steps?.[0]).toMatchObject({ name: "command_execution", state: "ok", summary: "echo ok exit 0" });

    // Second turn resumes with only new message and -c sandbox_mode="workspace-write"
    await runTurn(actor, sess.id, "second msg");
    const m2 = (await store.getMessages(sess.id)).at(-1)!;
    expect(m2.body).toBe("resumed-reply");
    expect(m2.meta?.use).toEqual({ in: 30, cached: 50, out: 15 }); // codex counts over the whole thread

    // Third turn: resume fails before text -> retries fresh with full history and same VIBEOPS_HOME
    writeFileSync(modeFile, "fail-resume");
    await runTurn(actor, sess.id, "third msg");
    after1 = (await store.getSession(sess.id))!;
    expect(after1.sdkSessionId).toBe("tid-456");
    expect((await store.getMessages(sess.id)).at(-1)!.meta?.use).toEqual({ in: 60, cached: 40, out: 10 }); // a new thread counts from nothing

    const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(4);
    expect(calls[0].argv).toContain("--json");
    expect(calls[0].argv).toContain("--sandbox");
    expect(calls[0].argv).not.toContain("--ephemeral");
    expect(calls[1].argv).toContain("resume");
    expect(calls[1].argv).toContain('sandbox_mode="workspace-write"');
    expect(calls[1].argv).not.toContain("-C");
    expect(calls[1].argv.at(-1)).toBe("second msg");
    expect(calls[2].argv).toContain("resume");
    expect(calls[3].argv).not.toContain("resume");
    expect(calls[3].argv.at(-1)).toContain("first msg");
    expect(calls[3].home).toBe(calls[2].home);
  });

  it("codex retries once with windows.sandbox=unelevated, remembers it, and shows friendly message if it still fails", async () => {
    const dir = track(mkdtempSync(join(tmpdir(), "codex-win-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("cxwin"), kind: "human", role: "admin" });
    const bin = makeFakeBin("codex", dir);
    const logFile = join(dir, "win-calls.jsonl");
    const modeFile = join(dir, "mode.txt");
    writeFileSync(modeFile, "retry-ok");
    const script = join(dir, "fake-codex-win.mjs");
    writeFileSync(script, `
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const unelev = argv.some((a) => a.includes('windows.sandbox="unelevated"'));
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ unelev, argv }) + "\\n");
if (mode === "always-fail" || !unelev) {
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "orchestrator_helper_exit_nonzero: setup helper exited" } }) + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "ok-unelevated" } }) + "\\n");
`);
    writeRelayConfig(dir, {
      codex: { cmd: [bin, script, "exec", "{prompt}"], roles: ["work"] },
    });

    const sess = await store.createSession("codex win", "codex::default", proj.id, "edit");
    await runTurn(actor, sess.id, "run it");
    expect((await store.getMessages(sess.id)).at(-1)?.body).toBe("ok-unelevated");

    // Next turn already remembers unelevated (only 1 call).
    await runTurn(actor, sess.id, "run again");
    let calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls.map((c) => c.unelev)).toEqual([false, true, true]);

    // If unelevated also fails, show exact Windows sandbox error message.
    writeFileSync(modeFile, "always-fail");
    await runTurn(actor, sess.id, "fail again");
    expect((await store.getMessages(sess.id)).at(-1)?.meta?.error)
      .toBe("Codex could not start its sandbox on Windows. Run codex once in a terminal and finish its set up.");
  });

  it("codex triggers unelevated retry from failed command_execution after item.started and from unparsed events, and skips third fresh attempt on resumed sandbox failure", async () => {
    expect(formatStepSummary("command_execution", { command: "run-check" }, {
      state: "ok",
      summary: "exit 0",
      result: "child printed exit code 2\n",
    })).toBe("run-check exit 0");

    const dir = track(mkdtempSync(join(tmpdir(), "codex-win-edge-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("cxwine"), kind: "human", role: "admin" });
    const bin = makeFakeBin("codex", dir);
    const logFile = join(dir, "win-edge-calls.jsonl");
    const modeFile = join(dir, "mode.txt");
    const script = join(dir, "fake-codex-win-edge.mjs");
    writeFileSync(script, `
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const unelev = argv.some((a) => a.includes('windows.sandbox="unelevated"'));
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ unelev, resume: argv.includes("resume") }) + "\\n");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "tid-win-1" }) + "\\n");
if (mode === "cmd-fail" && !unelev) {
  process.stdout.write(JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution", command: "echo hi", aggregated_output: "", exit_code: null, status: "in_progress" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "echo hi", aggregated_output: "orchestrator_helper_exit_nonzero", exit_code: 1, status: "failed" } }) + "\\n");
  process.exit(1);
}
if (mode === "unparsed-fail" && !unelev) {
  process.stdout.write(JSON.stringify({ type: "sandbox.notice", detail: "setup helper exited" }) + "\\n");
  process.exit(1);
}
if (mode === "both-fail") {
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "orchestrator_helper_exit_nonzero" } }) + "\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "ok-" + mode } }) + "\\n");
`);
    writeRelayConfig(dir, {
      codex: { cmd: [bin, script, "exec", "{prompt}"], roles: ["work"] },
    });

    // 1. thread.started + item.started + failed command_execution carrying orchestrator_helper
    writeFileSync(modeFile, "cmd-fail");
    const s1 = await store.createSession("codex cmd fail", "codex::default", proj.id, "edit");
    await runTurn(actor, s1.id, "run");
    expect((await store.getMessages(s1.id)).at(-1)?.body).toBe("ok-cmd-fail");
    let calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toEqual([{ unelev: false, resume: false }, { unelev: true, resume: false }]);

    // 2. thread.started + unparsed event line carrying setup helper
    resetCodexSandboxFallback();
    writeFileSync(logFile, "");
    writeFileSync(modeFile, "unparsed-fail");
    const s2 = await store.createSession("codex unparsed fail", "codex::default", proj.id, "edit");
    await runTurn(actor, s2.id, "run");
    expect((await store.getMessages(s2.id)).at(-1)?.body).toBe("ok-unparsed-fail");
    calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toEqual([{ unelev: false, resume: false }, { unelev: true, resume: false }]);

    // 3. Resumed turn failing with orchestrator_helper on both elevated and unelevated makes only 2 calls (no fresh retry)
    resetCodexSandboxFallback();
    writeFileSync(logFile, "");
    writeFileSync(modeFile, "both-fail");
    await runTurn(actor, s2.id, "resume and fail");
    expect((await store.getMessages(s2.id)).at(-1)?.meta?.error)
      .toBe("Codex could not start its sandbox on Windows. Run codex once in a terminal and finish its set up.");
    calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toEqual([{ unelev: false, resume: true }, { unelev: true, resume: true }]);
  });

  it("agy streams events, resumes conversation, uses in-folder prompt file allowed only for its turn, and deletes it afterwards", async () => {
    const { server } = await startGateServer();
    servers.push(server);
    const addr = server.address() as { port: number };
    process.env.PORT = String(addr.port);

    const dir = track(mkdtempSync(join(tmpdir(), "agy-res-")));
    const repo = track(makeTempRepo());
    const proj = await makeProject(repo);
    const { actor } = await createActor({ name: uniq("agyr"), kind: "human", role: "admin" });
    const bin = makeFakeBin("agy", dir);
    const logFile = join(dir, "agy-calls.jsonl");
    const script = join(dir, "fake-agy-stream.mjs");
    writeFileSync(script, `
import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const argv = process.argv.slice(2);
const promptFile = argv.find((a) => a.includes(".forge"));
const hookConfig = JSON.parse(readFileSync(join(process.cwd(), ".agents", "hooks.json"), "utf8"));
const rule = hookConfig[${JSON.stringify(AGY_HOOK_NAME)}].PreToolUse[0];
const check = (tool, args) => JSON.parse(spawnSync(rule.hooks[0].command, {
  shell: true,
  input: JSON.stringify({ toolCall: { name: tool, args } }),
  env: process.env,
  encoding: "utf8",
}).stdout.trim());
const readOwn = promptFile ? check("view_file", { AbsolutePath: promptFile }) : null;
const readOther = check("view_file", { AbsolutePath: ${JSON.stringify(join(dir, "outside.txt"))} });
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, promptFile, readOwn, readOther, promptText: promptFile ? readFileSync(promptFile, "utf8") : "" }) + "\\n");
const isResume = argv.includes("--conversation");
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-abc" }) + "\\n");
process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: isResume ? "agy-resumed" : "agy-first" } }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-abc", status: "SUCCESS", response: isResume ? "agy-resumed" : "agy-first", usage: { input_tokens: 100, cache_read_tokens: 20, output_tokens: 5 } } }) + "\\n");
`);
    writeFileSync(join(dir, "outside.txt"), "nope");
    writeRelayConfig(dir, {
      agy: { cmd: [bin, script, "{promptFile}"], roles: ["work"], promptDelivery: "file" },
    });

    const sess = await store.createSession("agy stream", "agy::default", proj.id, "read");
    await runTurn(actor, sess.id, "hello agy");
    expect((await store.getSession(sess.id))?.sdkSessionId).toBe("conv-abc");
    const m1 = (await store.getMessages(sess.id)).at(-1)!;
    expect(m1.body).toBe("agy-first");
    expect(m1.meta?.use).toEqual({ in: 100, cached: 20, out: 5 });

    await runTurn(actor, sess.id, "second agy");
    expect((await store.getMessages(sess.id)).at(-1)?.body).toBe("agy-resumed");

    const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(2);
    expect(calls[0].argv).toContain("--output-format");
    expect(calls[0].argv).toContain("stream-json");
    expect(calls[0].promptFile).toContain(path.join(".forge", "tmp"));
    expect(calls[0].readOwn).toEqual({ decision: "allow" });
    expect(calls[0].readOther.decision).toBe("deny");
    expect(existsSync(calls[0].promptFile)).toBe(false);
    expect(calls[1].argv).toContain("--conversation");
    expect(calls[1].argv).toContain("conv-abc");
    expect(calls[1].promptText).toBe("second agy");
    expect(existsSync(calls[1].promptFile)).toBe(false);
  });

  it("refuses reading another turn's prompt file and marks chat on allowed foreign-text agy tool", async () => {
    const repo = track(makeTempRepo());
    const outside = track(mkdtempSync(join(tmpdir(), "other-turn-")));
    const otherPrompt = join(outside, "chat-prompt-other.txt");
    writeFileSync(otherPrompt, "secret");
    const proj = await makeProject(repo);
    const sess = await store.createSession("agy gate foreign", "agy::default", proj.id, "ask");
    expect(classifyTool("read_url_content")).toBe("other");
    expect(classifyTool("search_web")).toBe("other");
    expect(classifyTool("browser_click")).toBe("other");

    // Different promptFile is refused.
    expect((await decide({
      sessionId: sess.id,
      turnId: randomUUID(),
      tool: "view_file",
      input: { AbsolutePath: otherPrompt },
      promptFile: join(outside, "mine.txt"),
    })).kind).toBe("refuse");

    // Allowed foreign-text tool marks chat with URL host, and without URL marks with tool name.
    const sCopy = await store.createSession("agy mark", "agy::default", proj.id, "ask");
    // Ensure a copy exists so decide can proceed past the no-copy check.
    const copy = sandboxPath(chatKey(sCopy.id));
    mkdirSync(copy, { recursive: true });
    const d1 = decide({ sessionId: sCopy.id, turnId: randomUUID(), tool: "read_url_content", input: { Url: "https://docs.example.test/page" } });
    const q1 = await waitForQuestion(sCopy.id);
    await answerQuestion(q1.id, { answer: "once" });
    expect(await d1).toEqual({ kind: "allow" });
    expect((await store.getSession(sCopy.id))?.foreignRead?.origins).toContain("docs.example.test");

    const d2 = decide({ sessionId: sCopy.id, turnId: randomUUID(), tool: "search_web", input: { query: "hello" } });
    const q2 = await waitForQuestion(sCopy.id);
    await answerQuestion(q2.id, { answer: "once" });
    expect(await d2).toEqual({ kind: "allow" });
    expect((await store.getSession(sCopy.id))?.foreignRead?.origins).toContain("search_web");

    // Non-address text under url key falls through to a real address in another field.
    const d2b = decide({
      sessionId: sCopy.id,
      turnId: randomUUID(),
      tool: "read_url_content",
      input: { url: "not-a-url", fallback: "see https://real-host.example.test/info" },
    });
    const q2b = await waitForQuestion(sCopy.id);
    await answerQuestion(q2b.id, { answer: "once" });
    expect(await d2b).toEqual({ kind: "allow" });
    expect((await store.getSession(sCopy.id))?.foreignRead?.origins).toContain("real-host.example.test");

    // Denied call does not mark chat.
    const sDeny = await store.createSession("agy deny mark", "agy::default", proj.id, "ask");
    mkdirSync(sandboxPath(chatKey(sDeny.id)), { recursive: true });
    const d3 = decide({ sessionId: sDeny.id, turnId: randomUUID(), tool: "read_url_content", input: { Url: "https://blocked.example.test/" } });
    const q3 = await waitForQuestion(sDeny.id);
    await answerQuestion(q3.id, { answer: "no" });
    expect((await d3).kind).toBe("refuse");
    expect((await store.getSession(sDeny.id))?.foreignRead).toBeNull();
  });
});
