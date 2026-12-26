import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { getSetting, setSetting } from "../src/services/settings.js";
import { startTimeReader } from "../src/runtime/proc-start.js";
import * as store from "../src/chat/store.js";
import { answerQuestion } from "../src/chat/gate.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import {
  endLeftOverPrograms,
  listPrograms,
  programOutput,
  runProgram,
  stopAllPrograms,
  sweepPrograms,
  touchPrograms,
} from "../src/chat/program.js";

process.env.EMBED_PROVIDER = "fake";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(ok: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ok()) return true;
    await sleep(50);
  }
  return await ok();
}

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-prog-repo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, windowsHide: true });
  writeFileSync(join(dir, "README.md"), "test repo\n");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, windowsHide: true });
  return dir;
}

async function makeWorkChat(freedom: "ask" | "free" = "free") {
  const repo = makeRepo();
  const proj = await createProject({ key: uniq("prog").toLowerCase(), name: "prog test" });
  await updateProjectRepo(proj.id, repo);
  const session = await store.createSession(uniq("prog-chat"), "sonnet", proj.id, freedom);
  const copyDir = await ensureChatCopy(session.id);
  return { session, copyDir, proj };
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("prog-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

const allowAll = async () => ({ kind: "allow" as const });

afterEach(async () => {
  await stopAllPrograms();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("chat programs", () => {
  it("start with a card at Ask first finds the address", async () => {
    const { session, copyDir } = await makeWorkChat("ask");
    writeFileSync(
      join(copyDir, "srv.js"),
      `console.log("ready at http://localhost:5173");\nsetInterval(() => {}, 1000);\n`,
    );

    const turnId = `turn-${randomUUID()}`;
    const starting = runProgram(
      { sessionId: session.id, turnId, copyDir },
      { action: "start", command: "node srv.js", name: "dev" },
    );

    let qid = "";
    expect(await until(async () => {
      const qs = await store.listQuestions(session.id);
      const open = qs.find((q) => q.status === "open");
      if (open) { qid = open.id; return true; }
      return false;
    })).toBe(true);

    await answerQuestion(qid, { answer: "once" });
    const reply = await starting;
    expect(reply).toContain("http://localhost:5173");
    expect(listPrograms(session.id)[0]).toMatchObject({
      name: "dev",
      state: "running",
      address: "http://localhost:5173",
    });

    const list = await runProgram(
      { sessionId: session.id, turnId, copyDir },
      { action: "list" },
    );
    expect(list).toContain("dev");
    expect(list).toContain("running");
    expect(list).toContain("http://localhost:5173");
  }, 30_000);

  it("output returns the last 200 lines", async () => {
    const { session, copyDir } = await makeWorkChat("free");
    writeFileSync(
      join(copyDir, "lines.js"),
      `for (let i = 1; i <= 250; i++) console.log("line-" + i);\nconsole.log("http://127.0.0.1:4321");\nsetInterval(() => {}, 1000);\n`,
    );
    const startReply = await runProgram(
      { sessionId: session.id, turnId: "t1", copyDir, ask: allowAll },
      { action: "start", command: "node lines.js", name: "lines" },
    );
    expect(startReply).toContain("http://localhost:4321");

    const out = await runProgram(
      { sessionId: session.id, turnId: "t1", copyDir },
      { action: "output", name: "lines" },
    );
    const rows = out.split(/\r?\n/);
    expect(rows).toHaveLength(200);
    expect(rows[0]).toBe("line-52");
    expect(rows[199]).toBe("http://127.0.0.1:4321");
    expect(programOutput(session.id, "lines")).toBe(out);
  }, 30_000);

  it("stop ends child processes", async () => {
    const { session, copyDir } = await makeWorkChat("free");
    writeFileSync(join(copyDir, "grandchild.js"), `setInterval(() => {}, 1000);\n`);
    writeFileSync(
      join(copyDir, "parent.js"),
      [
        `const { spawn } = require("node:child_process");`,
        `const fs = require("node:fs");`,
        `const c = spawn(process.execPath, ["grandchild.js"], { stdio: "ignore" });`,
        `fs.writeFileSync("pids.json", JSON.stringify({ parent: process.pid, child: c.pid }));`,
        `console.log("http://localhost:6100");`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );

    await runProgram(
      { sessionId: session.id, turnId: "t1", copyDir, ask: allowAll },
      { action: "start", command: "node parent.js", name: "tree" },
    );
    const pidFile = join(copyDir, "pids.json");
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const { parent, child } = JSON.parse(readFileSync(pidFile, "utf8")) as { parent: number; child: number };
    expect(alive(parent)).toBe(true);
    expect(alive(child)).toBe(true);

    const stopReply = await runProgram(
      { sessionId: session.id, turnId: "t1", copyDir },
      { action: "stop", name: "tree" },
    );
    expect(stopReply).toContain("stopped");
    expect(await until(() => !alive(parent) && !alive(child))).toBe(true);
  }, 30_000);

  it("refuses the fourth program in a chat and the ninth overall", async () => {
    const s1 = await makeWorkChat("free");
    const s2 = await makeWorkChat("free");
    const s3 = await makeWorkChat("free");
    for (const s of [s1, s2, s3]) {
      writeFileSync(join(s.copyDir, "hold.js"), `setInterval(() => {}, 1000);\n`);
    }

    for (let i = 1; i <= 3; i++) {
      const res = await runProgram(
        { sessionId: s1.session.id, turnId: "t1", copyDir: s1.copyDir, ask: allowAll },
        { action: "start", command: `node hold.js ${i}`, name: `p${i}` },
      );
      expect(res).toContain("running");
    }

    const marker = join(s1.copyDir, "fourth.txt");
    const fourth = await runProgram(
      { sessionId: s1.session.id, turnId: "t1", copyDir: s1.copyDir, ask: allowAll },
      { action: "start", command: `node -e "require('fs').writeFileSync('fourth.txt','x')"`, name: "p4" },
    );
    expect(fourth).toContain("at most 3");
    expect(existsSync(marker)).toBe(false);

    for (let i = 1; i <= 3; i++) {
      const res = await runProgram(
        { sessionId: s2.session.id, turnId: "t1", copyDir: s2.copyDir, ask: allowAll },
        { action: "start", command: `node hold.js ${i}`, name: `p${i}` },
      );
      expect(res).toContain("running");
    }
    for (let i = 1; i <= 2; i++) {
      const res = await runProgram(
        { sessionId: s3.session.id, turnId: "t1", copyDir: s3.copyDir, ask: allowAll },
        { action: "start", command: `node hold.js ${i}`, name: `p${i}` },
      );
      expect(res).toContain("running");
    }

    const ninth = await runProgram(
      { sessionId: s3.session.id, turnId: "t1", copyDir: s3.copyDir, ask: allowAll },
      { action: "start", command: "node hold.js 3", name: "p3" },
    );
    expect(ninth).toContain("at most 8");
  }, 60_000);

  it("cannot reach a program of another chat", async () => {
    const a = await makeWorkChat("free");
    const b = await makeWorkChat("free");
    writeFileSync(join(a.copyDir, "one.js"), `console.log("secret-line");\nconsole.log("http://localhost:7001");\nsetInterval(() => {}, 1000);\n`);

    await runProgram(
      { sessionId: a.session.id, turnId: "t1", copyDir: a.copyDir, ask: allowAll },
      { action: "start", command: "node one.js", name: "alpha" },
    );

    expect(await runProgram({ sessionId: b.session.id, turnId: "t2", copyDir: b.copyDir }, { action: "list" }))
      .toContain("no programs");
    expect(await runProgram({ sessionId: b.session.id, turnId: "t2", copyDir: b.copyDir }, { action: "output", name: "alpha" }))
      .toContain("no program");
    expect(await runProgram({ sessionId: b.session.id, turnId: "t2", copyDir: b.copyDir }, { action: "stop", name: "alpha" }))
      .toContain("no program");
    expect(listPrograms(a.session.id)[0]?.state).toBe("running");
  }, 30_000);

  it("deleting the chat ends its running program", async () => {
    const h = await adminHeaders();
    const { session, copyDir } = await makeWorkChat("free");
    writeFileSync(
      join(copyDir, "del.js"),
      `require("node:fs").writeFileSync("pid.txt", String(process.pid));\nconsole.log("http://localhost:7002");\nsetInterval(() => {}, 1000);\n`,
    );
    await runProgram(
      { sessionId: session.id, turnId: "t1", copyDir, ask: allowAll },
      { action: "start", command: "node del.js", name: "del" },
    );
    const pidFile = join(copyDir, "pid.txt");
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);

    const res = await app.request(`/chat/sessions/${session.id}?discardCopy=1`, { method: "DELETE", headers: h });
    expect(res.status).toBe(200);
    expect(await until(() => !alive(pid))).toBe(true);
  }, 30_000);

  it("ends a left over program at server start", async () => {
    const at = Date.now();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child.unref();
    const pid = child.pid!;
    expect(await until(() => alive(pid))).toBe(true);

    const key = `chat.program.test-${randomUUID()}`;
    await setSetting(key, JSON.stringify({ pid, at, start: startTimeReader.read(pid) }));

    await endLeftOverPrograms();
    expect(await until(() => !alive(pid))).toBe(true);
    expect(await getSetting(key)).toBeNull();
  }, 30_000);

  it("stops programs after 60 minutes without a turn", async () => {
    const { session, copyDir } = await makeWorkChat("free");
    writeFileSync(
      join(copyDir, "idle.js"),
      `require("node:fs").writeFileSync("pid.txt", String(process.pid));\nconsole.log("http://localhost:7003");\nsetInterval(() => {}, 1000);\n`,
    );
    await runProgram(
      { sessionId: session.id, turnId: "t1", copyDir, ask: allowAll },
      { action: "start", command: "node idle.js", name: "idle" },
    );
    const pidFile = join(copyDir, "pid.txt");
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);

    const now = Date.now();
    touchPrograms(session.id, now - 61 * 60_000);
    expect(await sweepPrograms(now)).toBe(1);
    expect(await until(() => !alive(pid))).toBe(true);
  }, 30_000);
});
