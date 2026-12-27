import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { findServer, reviewViaServer } from "../src/forge/review-cli.js";
import type { ReviewReport } from "../src/forge/review-command.js";
import { formatReport } from "../src/forge/review-report.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const FAKE_KEY = "test-rev-" + "fake-admin-key-99";

vi.setConfig({ testTimeout: 60_000 });

type MockServer = {
  baseUrl: string;
  server: Server;
  close: () => Promise<void>;
};

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<MockServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf-8")));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    server,
    close: () =>
      new Promise<void>((ok, err) => {
        server.closeAllConnections?.();
        server.close((e) => (e ? err(e) : ok()));
      }),
  };
}

function writeJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function makeSimpleRepo(dir: string): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf-8" });
  git("init", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-m", "init");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  return dir;
}

describe("review-cli", () => {
  let prevCreds: string | undefined;
  let prevHome: string | undefined;
  let tempDirs: string[];
  let servers: MockServer[];

  beforeEach(() => {
    prevCreds = process.env.VIBEOPS_CREDENTIALS;
    prevHome = process.env.VIBEOPS_HOME;
    tempDirs = [];
    servers = [];
  });

  afterEach(async () => {
    if (prevCreds === undefined) delete process.env.VIBEOPS_CREDENTIALS;
    else process.env.VIBEOPS_CREDENTIALS = prevCreds;
    if (prevHome === undefined) delete process.env.VIBEOPS_HOME;
    else process.env.VIBEOPS_HOME = prevHome;
    for (const s of servers) await s.close();
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  });

  function trackDir(dir: string): string {
    tempDirs.push(dir);
    return dir;
  }

  function makeCredsFile(baseUrl: string, apiKey = FAKE_KEY): string {
    const dir = trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-creds-")));
    const file = join(dir, "credentials.json");
    writeFileSync(file, JSON.stringify({ baseUrl, apiKey }));
    return file;
  }

  it("asks the running server and prints the verdict of the job", async () => {
    const taskDir = trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-task-")));
    const taskFile = join(taskDir, "task.md");
    writeFileSync(taskFile, "Review the widget change");

    const passReport: ReviewReport = {
      verdict: "PASS",
      exit: 0,
      base: "main",
      head: "abc123",
      findings: [],
      checks: [],
      model: null,
      notes: [],
    };

    const posted: { url?: string; auth?: string; body?: Record<string, unknown> } = {};
    let polls = 0;

    const mock = await startMockServer((req, res, raw) => {
      if (req.url === "/system/status") return writeJson(res, 200, { ok: true });
      if (req.method === "POST" && req.url === "/forge/review?async=1") {
        posted.url = req.url;
        posted.auth = req.headers.authorization;
        posted.body = JSON.parse(raw) as Record<string, unknown>;
        return writeJson(res, 202, { jobId: "job-1", existing: false });
      }
      if (req.method === "GET" && req.url === "/jobs/job-1") {
        polls += 1;
        if (polls === 1) return writeJson(res, 200, { state: "running", phase: "snapshot", result: null, error: null });
        if (polls === 2) return writeJson(res, 200, { state: "running", phase: "snapshot", result: null, error: null });
        if (polls === 3) return writeJson(res, 200, { state: "running", phase: "gate", result: null, error: null });
        return writeJson(res, 200, { state: "done", phase: "gate", result: passReport, error: null });
      }
      writeJson(res, 404, { error: "not found" });
    });
    servers.push(mock);

    const out: string[] = [];
    const err: string[] = [];
    const exit = await reviewViaServer(
      { path: "some/relative/dir", base: "main", task: taskFile, noModel: true },
      { server: { baseUrl: mock.baseUrl, apiKey: FAKE_KEY }, stdout: (l) => out.push(l), stderr: (l) => err.push(l), pollMs: 10 },
    );

    expect(exit).toBe(0);
    expect(posted.auth).toBe(`Bearer ${FAKE_KEY}`);
    expect(posted.body).toEqual({
      path: resolve("some/relative/dir"),
      base: "main",
      task: "Review the widget change",
      noModel: true,
    });
    expect(polls).toBe(4);
    expect(out.join("\n")).toBe(formatReport(passReport, false));
    expect(err).toEqual(["phase: snapshot", "phase: gate"]);
    expect(out.join("\n") + err.join("\n")).not.toContain(FAKE_KEY);
  });

  it("asks again after a lost request, and names the job when the server stays silent", async () => {
    const report: ReviewReport = { verdict: "PASS", exit: 0, base: "main", head: "abc123", findings: [], checks: [], model: null, notes: [] };
    let polls = 0;
    let silent = false;
    const mock = await startMockServer((req, res) => {
      if (req.method === "POST") return writeJson(res, 202, { jobId: "job-7", existing: false });
      polls += 1;
      if (silent || polls === 2 || polls === 3) return void req.socket.destroy();
      const notes = ["not read: z.ts"];
      writeJson(res, 200, polls === 1 ? { state: "running", phase: "review", result: null, error: null, notes } : { state: "done", phase: "review", result: report, error: null, notes });
    });
    servers.push(mock);
    const err: string[] = [];
    const ask = () => reviewViaServer(
      { path: "some/dir" },
      { server: { baseUrl: mock.baseUrl, apiKey: FAKE_KEY }, stdout: () => {}, stderr: (l) => err.push(l), pollMs: 10, giveUpMs: 300 },
    );

    expect(await ask()).toBe(0);
    expect(err).toEqual(["phase: review", "not read: z.ts"]);

    silent = true;
    expect(await ask()).toBe(2);
    expect(err.at(-1)).toMatch(/^ERROR: .*; the review may still run in VibeOps as job job-7$/);
  });

  it("returns exit 1 for FAIL and exit 2 for error report, 400 response, and failed job in text and json", async () => {
    const failReport: ReviewReport = {
      verdict: "FAIL",
      exit: 1,
      base: "main",
      head: "def456",
      findings: [{ file: "src/x.ts", line: 3, severity: "major", text: `bad token ${FAKE_KEY}` }],
      checks: [],
      model: null,
      notes: [],
    };
    const errorReport: ReviewReport = {
      verdict: null,
      exit: 2,
      base: "main",
      head: "def456",
      findings: [],
      checks: [],
      model: null,
      notes: ["note line"],
      error: `boom ${FAKE_KEY}`,
    };

    let mode: "fail" | "err-report" | "bad-req" | "failed-job" = "fail";
    const mock = await startMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/forge/review?async=1") {
        if (mode === "bad-req") return writeJson(res, 400, { error: `register it first (${FAKE_KEY})` });
        return writeJson(res, 202, { jobId: mode, existing: false });
      }
      if (req.method === "GET" && req.url === "/jobs/fail") {
        return writeJson(res, 200, { state: "done", phase: "gate", result: failReport, error: null });
      }
      if (req.method === "GET" && req.url === "/jobs/err-report") {
        return writeJson(res, 200, { state: "done", phase: "gate", result: errorReport, error: null });
      }
      if (req.method === "GET" && req.url === "/jobs/failed-job") {
        return writeJson(res, 200, { state: "failed", phase: "review", result: null, error: `crashed ${FAKE_KEY}` });
      }
      writeJson(res, 404, { error: "not found" });
    });
    servers.push(mock);

    const runCase = async (m: typeof mode, json: boolean) => {
      mode = m;
      const out: string[] = [];
      const err: string[] = [];
      const exit = await reviewViaServer(
        { path: ".", json, noModel: true },
        { server: { baseUrl: mock.baseUrl, apiKey: FAKE_KEY }, stdout: (l) => out.push(l), stderr: (l) => err.push(l), pollMs: 10 },
      );
      const combined = out.join("\n") + "\n" + err.join("\n");
      expect(combined).not.toContain(FAKE_KEY);
      return { exit, out: out.join("\n"), err: err.join("\n") };
    };

    const failText = await runCase("fail", false);
    expect(failText.exit).toBe(1);
    expect(failText.out).toContain("VERDICT: FAIL");
    expect(failText.out).toContain("[redacted]");

    const failJson = await runCase("fail", true);
    expect(failJson.exit).toBe(1);
    expect(JSON.parse(failJson.out).verdict).toBe("FAIL");

    const errText = await runCase("err-report", false);
    expect(errText.exit).toBe(2);
    expect(errText.out).toContain("note line");
    expect(errText.err).toContain("ERROR: boom [redacted]");

    const errJson = await runCase("err-report", true);
    expect(errJson.exit).toBe(2);
    expect(JSON.parse(errJson.out).error).toBe("boom [redacted]");

    const badReq = await runCase("bad-req", false);
    expect(badReq.exit).toBe(2);
    expect(badReq.err).toContain("ERROR: register it first ([redacted])");

    const failedJob = await runCase("failed-job", false);
    expect(failedJob.exit).toBe(2);
    expect(failedJob.err).toContain("ERROR: crashed [redacted]");
  });

  it("sends cancel when aborted and returns exit 2", async () => {
    let cancelled = false;
    let polls = 0;
    const ac = new AbortController();

    const mock = await startMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/forge/review?async=1") {
        return writeJson(res, 202, { jobId: "job-cancel", existing: false });
      }
      if (req.method === "POST" && req.url === "/jobs/job-cancel/cancel") {
        cancelled = true;
        return writeJson(res, 200, { state: "cancelled" });
      }
      if (req.method === "GET" && req.url === "/jobs/job-cancel") {
        polls += 1;
        if (polls === 1) setTimeout(() => ac.abort(), 10);
        if (cancelled) return writeJson(res, 200, { state: "cancelled", phase: "review", result: null, error: null });
        return writeJson(res, 200, { state: "running", phase: "review", result: null, error: null });
      }
      writeJson(res, 404, { error: "not found" });
    });
    servers.push(mock);

    const out: string[] = [];
    const err: string[] = [];
    const exit = await reviewViaServer(
      { path: ".", noModel: true },
      { server: { baseUrl: mock.baseUrl, apiKey: FAKE_KEY }, signal: ac.signal, stdout: (l) => out.push(l), stderr: (l) => err.push(l), pollMs: 500 },
    );

    expect(cancelled).toBe(true);
    expect(exit).toBe(2);
    expect(err.join("\n")).toContain("review cancelled");
    expect(out.join("\n") + err.join("\n")).not.toContain(FAKE_KEY);
  });

  it("finds the real server: the address it asks is one that VibeOps has", async () => {
    const { apiKey } = await createActor({ name: `review-cli-${Date.now()}`, kind: "human", role: "admin" });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((ok) => { if (server.listening) ok(); else server.once("listening", () => ok()); });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const file = join(trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-creds-"))), "credentials.json");
    writeFileSync(file, JSON.stringify({ baseUrl, apiKey }));
    process.env.VIBEOPS_CREDENTIALS = file;
    try {
      expect(await findServer()).toEqual({ baseUrl, apiKey });
    } finally {
      await new Promise((ok) => server.close(ok));
    }
  });

  it("returns null within about two seconds when the server hangs", async () => {
    const mock = await startMockServer((req) => {
      if (req.url === "/system/status") return; // hang intentionally
    });
    servers.push(mock);
    process.env.VIBEOPS_CREDENTIALS = makeCredsFile(mock.baseUrl);

    const start = Date.now();
    const server = await findServer();
    const elapsed = Date.now() - start;

    expect(server).toBeNull();
    expect(elapsed).toBeLessThan(3000);
  });

  it("runs locally without a server and skips the server when --local is passed", async () => {
    const repo = makeSimpleRepo(trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-local-"))));
    const home = trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-home-")));

    // 1. No server configured -> local path runs.
    const noServerEnv: Record<string, string | undefined> = {
      ...process.env,
      VIBEOPS_HOME: home,
      HOME: home,
      USERPROFILE: home,
    };
    delete noServerEnv.VIBEOPS_CREDENTIALS;
    delete noServerEnv.DATABASE_URL;
    delete noServerEnv.VITEST;

    const localRun = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/forge/review-cli.ts", "--path", repo, "--no-model", "--json"],
      { cwd: ROOT, env: noServerEnv, encoding: "utf-8", timeout: 110_000 },
    );
    expect(localRun.status).toBe(0);
    expect(JSON.parse(localRun.stdout).verdict).toBe("PASS");

    // 2. Server answers, but --local skips it completely.
    let reviewPosted = false;
    const mock = await startMockServer((req, res) => {
      if (req.url === "/system/status") return writeJson(res, 200, { ok: true });
      if (req.method === "POST" && req.url?.startsWith("/forge/review")) {
        reviewPosted = true;
        return writeJson(res, 500, { error: "should not be called" });
      }
      writeJson(res, 404, { error: "not found" });
    });
    servers.push(mock);

    const creds = makeCredsFile(mock.baseUrl);
    const forceLocalEnv: Record<string, string | undefined> = {
      ...noServerEnv,
      VIBEOPS_CREDENTIALS: creds,
    };
    const forced = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/forge/review-cli.ts", "--local", "--path", repo, "--no-model", "--json"],
      { cwd: ROOT, env: forceLocalEnv, encoding: "utf-8", timeout: 110_000 },
    );
    expect(reviewPosted).toBe(false);
    expect(forced.status).toBe(0);
    expect(JSON.parse(forced.stdout).verdict).toBe("PASS");
  }, 180_000);

  it("prints the 409 message and returns exit 2 when a review is already running", async () => {
    const msg = "A review of this folder is running already. Wait for it or cancel it.";
    const mock = await startMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/forge/review?async=1") {
        return writeJson(res, 409, { error: msg });
      }
      writeJson(res, 404, { error: "not found" });
    });
    servers.push(mock);

    const out: string[] = [];
    const err: string[] = [];
    const exit = await reviewViaServer(
      { path: ".", noModel: true },
      { server: { baseUrl: mock.baseUrl, apiKey: FAKE_KEY }, stdout: (l) => out.push(l), stderr: (l) => err.push(l), pollMs: 10 },
    );

    expect(exit).toBe(2);
    expect(err.join("\n")).toContain(msg);
  });
});
