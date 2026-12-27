import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { desc, isNull } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { aiUsageLogs } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";
import { composeReviewPrompt } from "../src/relay/prompts.js";
import { reviewFindings, runReview } from "../src/forge/review-command.js";
import { formatReport } from "../src/forge/review-report.js";
import { viewsRoot } from "../src/forge/sandbox.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { withSetting } from "./helpers/settings.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");
const CHECK_FAIL = join(__dirname, "fixtures", "check-fail.mjs");

vi.setConfig({ testTimeout: 60_000 });

type RepoSnap = {
  status: string;
  index: string;
  branches: string;
  worktrees: string;
  files: Record<string, string>;
};

function gitRun(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

function readAllFiles(dir: string, prefix = "", acc: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const full = join(dir, e.name);
    if (e.isDirectory()) readAllFiles(full, rel, acc);
    else acc[rel] = readFileSync(full, "utf-8");
  }
  return acc;
}

function snapshotRepo(dir: string): RepoSnap {
  return {
    status: gitRun(dir, "status", "--porcelain", "--ignored"),
    index: gitRun(dir, "ls-files", "-s"),
    branches: gitRun(dir, "branch", "--list"),
    worktrees: gitRun(dir, "worktree", "list"),
    files: readAllFiles(dir),
  };
}

function makeFixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-review-repo-"));
  gitRun(dir, "init", "-b", "main");
  gitRun(dir, "config", "user.email", "t@t");
  gitRun(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
  writeFileSync(join(dir, "app.ts"), "export const base = 1;\n");
  gitRun(dir, "add", "-A");
  gitRun(dir, "commit", "-m", "initial");

  gitRun(dir, "checkout", "-b", "feature");
  writeFileSync(join(dir, "branch.ts"), "export const fromBranch = true;\n");
  gitRun(dir, "add", "-A");
  gitRun(dir, "commit", "-m", "feature commit");

  // Uncommitted edit, untracked file, and ignored file
  writeFileSync(join(dir, "app.ts"), "export const base = 2;\n");
  writeFileSync(join(dir, "untracked.ts"), "export const fresh = 3;\n");
  writeFileSync(join(dir, "ignored.log"), "secret-ignored-line\n");
  return dir;
}

function fakeConfig(workdir: string, env: Record<string, string>): RelayConfig {
  return {
    workdir,
    agents: {
      fake: {
        cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
        roles: ["review"],
        models: [{ name: "fast", tier: "cheap", quality: 3 }],
        env,
      },
      broken: {
        cmd: ["vibeops-nonexistent-binary-xyz", "{prompt}"],
        roles: ["review"],
      },
    },
  };
}

describe("review command", () => {
  let prevSandboxRoot: string | undefined;
  let sandboxDir: string;
  let tempDirs: string[];

  beforeEach(() => {
    prevSandboxRoot = process.env.VIBEOPS_SANDBOX_ROOT;
    sandboxDir = mkdtempSync(join(tmpdir(), "vibeops-review-sbx-"));
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxDir;
    tempDirs = [sandboxDir];
  });

  afterEach(() => {
    if (prevSandboxRoot === undefined) delete process.env.VIBEOPS_SANDBOX_ROOT;
    else process.env.VIBEOPS_SANDBOX_ROOT = prevSandboxRoot;
    for (const d of tempDirs) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function trackDir(dir: string): string {
    tempDirs.push(dir);
    return dir;
  }

  function expectNoViewsLeft() {
    const v = viewsRoot();
    if (existsSync(v)) {
      expect(readdirSync(v)).toEqual([]);
    }
  }

  it("sees branch commits, uncommitted edits, and new files, and skips ignored files", async () => {
    const repo = trackDir(makeFixtureRepo());
    const promptOut = join(trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-p-"))), "prompt.txt");
    const cwdOut = join(dirname(promptOut), "cwd.txt");
    const before = snapshotRepo(repo);

    const beforeUsage = await db.select().from(aiUsageLogs).where(isNull(aiUsageLogs.ticketId));
    const report = await runReview({
      path: repo,
      task: "Check the feature change",
      model: "fake::fast",
      config: fakeConfig(repo, {
        FAKE_MODE: "review-pass",
        FAKE_PROMPT_MODE: "review-pass",
        FAKE_PROMPT_OUT: promptOut,
        FAKE_CWD_OUT: cwdOut,
      }),
    });

    expect(report.exit).toBe(0);
    expect(report.verdict).toBe("PASS");
    expect(report.base).toBe("main");
    expect(existsSync(cwdOut)).toBe(true);

    const prompt = readFileSync(promptOut, "utf-8");
    expect(prompt).toContain("branch.ts");
    expect(prompt).toContain("export const fromBranch = true;");
    expect(prompt).toContain("export const base = 2;");
    expect(prompt).toContain("untracked.ts");
    expect(prompt).toContain("export const fresh = 3;");
    expect(prompt).not.toContain("ignored.log");
    expect(prompt).not.toContain("secret-ignored-line");
    expect(prompt).toContain("Check the feature change");
    expect(prompt).not.toContain("\nPlan:\n");
    expect(prompt).not.toContain("\nWorker report:\n");

    const afterUsage = await db
      .select()
      .from(aiUsageLogs)
      .where(isNull(aiUsageLogs.ticketId))
      .orderBy(desc(aiUsageLogs.createdAt));
    expect(afterUsage.length).toBeGreaterThan(beforeUsage.length);
    expect(afterUsage[0].ticketId).toBeNull();
    expect(afterUsage[0].model).toBe("review");

    expect(snapshotRepo(repo)).toEqual(before);
    expectNoViewsLeft();
  });

  it("sees what stands behind the first 150,000 characters of a change", async () => {
    const repo = trackDir(makeFixtureRepo());
    writeFileSync(join(repo, "a-long.txt"), "a line of a long file\n".repeat(12_000));
    writeFileSync(join(repo, "z-leak.ts"), `export const k = "${"sk-" + "abcdefghij0123456789KL"}";\n`);
    const report = await runReview({ path: repo, noModel: true });
    expect(report.findings.some((f) => f.check === "secret" && f.file === "z-leak.ts")).toBe(true);
  });

  it("a made-up key in an added line gives FAIL without a model call", async () => {
    const repo = trackDir(makeFixtureRepo());
    const fakeKey = "sk-" + "abcdefghij0123456789KL";
    writeFileSync(join(repo, "leak.ts"), `export const k = "${fakeKey}";\n`);
    const cwdOut = join(trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-p-"))), "cwd.txt");
    const before = snapshotRepo(repo);

    const report = await runReview({
      path: repo,
      model: "fake::fast",
      config: fakeConfig(repo, {
        FAKE_MODE: "review-pass",
        FAKE_CWD_OUT: cwdOut,
      }),
    });

    expect(report.exit).toBe(1);
    expect(report.verdict).toBe("FAIL");
    expect(existsSync(cwdOut)).toBe(false);
    expect(report.findings.some((f) => f.check === "secret" && f.file === "leak.ts" && f.line === 1)).toBe(true);
    expect(report.notes.join(" ")).toContain("skipped");

    const text = formatReport(report, false);
    expect(text).toContain("leak.ts:1");
    expect(text).toContain("VERDICT: FAIL");
    expect(text).not.toContain(fakeKey);
    expect(formatReport(report, true)).not.toContain(fakeKey);

    expect(snapshotRepo(repo)).toEqual(before);
    expectNoViewsLeft();
  });

  it("--no-model returns gate and checks verdict without calling a model", async () => {
    const repo = trackDir(makeFixtureRepo());
    const before = snapshotRepo(repo);

    const report = await runReview({ path: repo, noModel: true });
    expect(report.exit).toBe(0);
    expect(report.verdict).toBe("PASS");
    expect(report.model).toBeNull();
    expect(snapshotRepo(repo)).toEqual(before);
    expectNoViewsLeft();
  });

  it("review-fail gives exit 1 and turns bullet lines into findings", async () => {
    const repo = trackDir(makeFixtureRepo());
    const before = snapshotRepo(repo);

    const report = await runReview({
      path: repo,
      model: "fake::fast",
      config: fakeConfig(repo, { FAKE_MODE: "review-fail" }),
    });

    expect(report.exit).toBe(1);
    expect(report.verdict).toBe("FAIL");
    expect(report.review).toContain("fix y");
    expect(formatReport(report, false)).toContain("fix y");
    expect(snapshotRepo(repo)).toEqual(before);
    expectNoViewsLeft();
  });

  it("says which part of a big change is under review", async () => {
    const repo = trackDir(makeFixtureRepo());
    for (const dir of ["one", "two"]) {
      mkdirSync(join(repo, dir));
      writeFileSync(join(repo, dir, "long.txt"), "a line of a long file\n".repeat(1_400));
    }
    const phases: string[] = [];
    const report = await runReview({
      path: repo,
      model: "fake::fast",
      config: fakeConfig(repo, { FAKE_MODE: "review-pass" }),
      onPhase: (p) => phases.push(p),
    });
    expect(report.verdict).toBe("PASS");
    const parts = phases.filter((p) => p.startsWith("review, part "));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]).toMatch(new RegExp(`^review, part 1 of ${parts.length}: `));
    expect(parts.join(" ")).toContain("two");
  });

  it("names the files it leaves out before it reads", async () => {
    const repo = trackDir(makeFixtureRepo());
    for (let i = 10; i < 32; i++) writeFileSync(join(repo, `big-${i}.txt`), "a line of a long file\n".repeat(1_700));
    const said: string[] = [];
    const report = await runReview({
      path: repo,
      model: "fake::fast",
      config: fakeConfig(repo, { FAKE_MODE: "review-pass" }),
      onPhase: (p) => said.push(p),
      onNote: (n) => said.push(`note ${n}`),
    });
    const note = said.findIndex((s) => s.startsWith("note "));
    expect(said[note]).toContain("big-31.txt");
    expect(note).toBeLessThan(said.findIndex((s) => s.startsWith("review, part 1 of 20")));
    expect(report.notes.join("\n")).toContain("big-31.txt");
  });

  it("only a point that names a place or a weight is a finding", () => {
    const raw = "- **Retry** loses the plan: src/a.ts:12\n- Major: the gate reads the stored level\n- The tests cover the new path.\nVERDICT: FAIL";
    expect(reviewFindings(raw, false).map((f) => [f.file, f.line, f.severity])).toEqual([["src/a.ts", 12, "major"], ["-", 0, "major"]]);
    expect(reviewFindings("- see src/a.ts:12\nVERDICT: PASS", true)[0].severity).toBe("minor");
  });

  it("returns exit 2 for missing binary, empty output, and unknown lane", async () => {
    const repo = trackDir(makeFixtureRepo());
    const before = snapshotRepo(repo);

    const missing = await runReview({
      path: repo,
      model: "broken::x",
      config: fakeConfig(repo, { FAKE_MODE: "review-pass" }),
    });
    expect(missing.exit).toBe(2);

    const empty = await runReview({
      path: repo,
      model: "fake::fast",
      config: fakeConfig(repo, { FAKE_MODE: "empty" }),
    });
    expect(empty.exit).toBe(2);

    const unknown = await runReview({
      path: repo,
      model: "nope::fast",
      config: fakeConfig(repo, { FAKE_MODE: "review-pass" }),
    });
    expect(unknown.exit).toBe(2);

    expect(snapshotRepo(repo)).toEqual(before);
    expectNoViewsLeft();
  });

  it("aborts an in-flight review-hang cleanly with exit 2 and leaves repo and views clean", async () => {
    const repo = trackDir(makeFixtureRepo());
    const before = snapshotRepo(repo);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 500);

    try {
      const report = await runReview({
        path: repo,
        model: "fake::fast",
        signal: ac.signal,
        config: fakeConfig(repo, { FAKE_MODE: "review-hang" }),
      });
      expect(report.exit).toBe(2);
      expect(report.error).toContain("abort");
    } finally {
      clearTimeout(timer);
    }

    expect(snapshotRepo(repo)).toEqual(before);
    expectNoViewsLeft();
  });

  it("returns exit 2 and a clear sentence for a non-git folder", async () => {
    const nonGit = trackDir(mkdtempSync(join(tmpdir(), "vibeops-not-git-")));
    const report = await runReview({ path: nonGit, noModel: true });
    expect(report.exit).toBe(2);
    expect(report.error).toContain("is not a git project");
    expect(readdirSync(nonGit)).toEqual([]);
  });

  it("detects skipped tests, conflict markers, duplicate test titles, and protected paths as warning", async () => {
    const repo = trackDir(makeFixtureRepo());
    writeFileSync(
      join(repo, "sample.test.ts"),
      [
        'it.skip("skipped", () => {});',
        'it("dup", () => {});',
        'it("dup", () => {});',
      ].join("\n") + "\n",
    );
    writeFileSync(join(repo, "conflict.txt"), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n");
    writeFileSync(join(repo, "package.json"), "{}\n");

    const report = await runReview({ path: repo, noModel: true });
    expect(report.exit).toBe(1);
    expect(report.verdict).toBe("FAIL");
    expect(report.findings.some((f) => f.check === "skipped-test" && f.file === "sample.test.ts")).toBe(true);
    expect(report.findings.some((f) => f.check === "duplicate-test" && f.file === "sample.test.ts")).toBe(true);
    expect(report.findings.some((f) => f.check === "conflict" && f.file === "conflict.txt")).toBe(true);
    expect(report.findings.some((f) => f.check === "protected" && f.file === "package.json" && f.severity === "warning")).toBe(true);

    // Only a protected path warning with no critical/major finding still passes.
    const cleanRepo = trackDir(makeFixtureRepo());
    writeFileSync(join(cleanRepo, "package.json"), "{}\n");
    const warnOnly = await runReview({ path: cleanRepo, noModel: true });
    expect(warnOnly.exit).toBe(0);
    expect(warnOnly.verdict).toBe("PASS");
    expect(warnOnly.findings.some((f) => f.check === "protected" && f.severity === "warning")).toBe(true);
  });

  it("runs only project forge.checks when repo matches a project with its own setting", async () => {
    const repo = trackDir(makeFixtureRepo());
    const proj = await createProject({ key: `rev-${Date.now()}`, name: "Review Test" });
    await updateProjectRepo(proj.id, repo);

    await withSetting(`forge.checks.${proj.id}`, JSON.stringify([`${process.execPath} -e "process.exit(1)"`]), async () => {
      const report = await runReview({ path: repo, noModel: true });
      expect(report.exit).toBe(1);
      expect(report.verdict).toBe("FAIL");
      expect(report.checks.length).toBe(1);
      expect(report.checks[0].code).toBe(1);
    });
    expectNoViewsLeft();
  });

  it("parses reviewFindings bullets and preserves composeReviewPrompt compatibility", () => {
    const parsed = reviewFindings([
      "Summary line",
      "- Critical: src/foo.ts:12 null dereference",
      "1. minor style nit",
      "VERDICT: FAIL",
    ].join("\n"), false);
    expect(parsed).toEqual([
      { file: "src/foo.ts", line: 12, severity: "critical", text: "Critical: src/foo.ts:12 null dereference" },
      { file: "-", line: 0, severity: "minor", text: "minor style nit" },
    ]);

    const forgePrompt = composeReviewPrompt({ ticket: { title: "T", body: "B" }, plan: "", report: "", diff: "d" });
    expect(forgePrompt).toContain("\nPlan:\n");
    expect(forgePrompt).toContain("\nWorker report:\n");
  });

  it("runs review-cli.ts with --no-model and --json in a fresh VIBEOPS_HOME", () => {
    const repo = trackDir(makeFixtureRepo());
    const home = trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-cli-home-")));
    const env: Record<string, string | undefined> = { ...process.env, VIBEOPS_HOME: home };
    delete env.DATABASE_URL;
    delete env.VITEST;

    const res = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/forge/review-cli.ts", "--path", repo, "--no-model", "--json"],
      { cwd: ROOT, env, encoding: "utf-8", timeout: 110_000 },
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("PASS");
    expect(parsed.exit).toBe(0);
    expect(Array.isArray(parsed.findings)).toBe(true);
  }, 120_000);

  it("POST /forge/review enforces path allowlist and runs review for a registered project", async () => {
    const repo = trackDir(makeFixtureRepo());
    const other = trackDir(makeFixtureRepo());
    const proj = await createProject({ key: `rev-api-${Date.now()}`, name: "Review API" });
    await updateProjectRepo(proj.id, repo);
    const { apiKey } = await createActor({ name: `rev-admin-${Date.now()}`, kind: "human", role: "admin" });

    const denied = await app.request("/forge/review", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: other, noModel: true }),
    });
    expect(denied.status).toBe(400);

    const ok = await app.request("/forge/review", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo, noModel: true }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { verdict: string; exit: number };
    expect(body.verdict).toBe("PASS");
    expect(body.exit).toBe(0);
    expectNoViewsLeft();
  });

  it("POST /forge/review accepts a worktree of a registered project and runs its checks", async () => {
    const repo = trackDir(makeFixtureRepo());
    const wtParent = trackDir(mkdtempSync(join(tmpdir(), "vibeops-review-wt-")));
    const worktree = join(wtParent, "wt");
    gitRun(repo, "worktree", "add", "-b", "wt-branch", worktree, "main");
    writeFileSync(join(worktree, "wt.ts"), "export const wt = 1;\n");
    const proj = await createProject({ key: `rev-wt-${Date.now()}`, name: "Review Worktree" });
    await updateProjectRepo(proj.id, repo);
    const { apiKey } = await createActor({ name: `rev-wt-admin-${Date.now()}`, kind: "human", role: "admin" });

    try {
      await withSetting(`forge.checks.${proj.id}`, JSON.stringify([`${process.execPath} "${CHECK_FAIL}"`]), async () => {
        const res = await app.request("/forge/review", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ path: worktree, noModel: true }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { verdict: string; exit: number; checks: { code: number }[] };
        expect(body.verdict).toBe("FAIL");
        expect(body.exit).toBe(1);
        expect(body.checks.length).toBe(1);
        expect(body.checks[0].code).toBe(1);
      });
    } finally {
      try { gitRun(repo, "worktree", "remove", "--force", worktree); } catch { /* afterEach removes dir */ }
      try { gitRun(repo, "worktree", "prune"); } catch { /* ignore */ }
    }
    expectNoViewsLeft();
  });

  it("POST /forge/review refuses a foreign folder with registration instructions", async () => {
    const foreign = trackDir(makeFixtureRepo());
    const { apiKey } = await createActor({ name: `rev-foreign-admin-${Date.now()}`, kind: "human", role: "admin" });

    const res = await app.request("/forge/review", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: foreign, noModel: true }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(
      "path is not a registered project or a worktree of one: register it with POST /projects or PATCH /projects/:id (setting repoPath) and try again",
    );
  });

  it("POST /forge/review returns 409 when a review for the same folder is already running", async () => {
    const repo = trackDir(makeFixtureRepo());
    const checkHang = join(__dirname, "fixtures", "check-hang.mjs");
    const proj = await createProject({ key: `rev-409-${Date.now()}`, name: "Review 409" });
    await updateProjectRepo(proj.id, repo);
    const { apiKey } = await createActor({ name: `rev-409-admin-${Date.now()}`, kind: "human", role: "admin" });
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

    await withSetting(`forge.checks.${proj.id}`, JSON.stringify([`node "${checkHang}"`]), async () => {
      const first = await app.request("/forge/review?async=1", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: repo, noModel: true, task: "first" }),
      });
      expect(first.status).toBe(202);
      const { jobId } = (await first.json()) as { jobId: string };
      try {
        for (let i = 0; i < 60; i++) {
          const j = await (await app.request(`/jobs/${jobId}`, { headers })).json() as { phase: string };
          if (j.phase === "checks") break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const secondAsync = await app.request("/forge/review?async=1", {
          method: "POST",
          headers,
          body: JSON.stringify({ path: repo, noModel: true, task: "different" }),
        });
        expect(secondAsync.status).toBe(409);
        expect(await secondAsync.json()).toEqual({
          error: "A review of this folder is running already. Wait for it or cancel it.",
        });

        const secondSync = await app.request("/forge/review", {
          method: "POST",
          headers,
          body: JSON.stringify({ path: repo, noModel: true, task: "sync" }),
        });
        expect(secondSync.status).toBe(409);
        expect(await secondSync.json()).toEqual({
          error: "A review of this folder is running already. Wait for it or cancel it.",
        });
      } finally {
        await app.request(`/jobs/${jobId}/cancel`, { method: "POST", headers });
        for (let i = 0; i < 100; i++) {
          const v = viewsRoot();
          if (!existsSync(v) || readdirSync(v).length === 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        await new Promise((r) => setTimeout(r, 300));
      }
    });
  });

  it("allows files written by checks while still catching files written by the reviewer", async () => {
    const repo = trackDir(makeFixtureRepo());
    const scriptDir = trackDir(mkdtempSync(join(tmpdir(), "vibeops-rev-writer-")));
    const writer = join(scriptDir, "write.mjs");
    writeFileSync(writer, 'import { writeFileSync } from "node:fs"; writeFileSync("check-artifact.txt", "ok"); console.log("wrote-check-artifact");\n');
    const proj = await createProject({ key: `rev-chk-write-${Date.now()}`, name: "Review Check Write" });
    await updateProjectRepo(proj.id, repo);
    const checkWriter = `node "${writer}"`;

    await withSetting(`forge.checks.${proj.id}`, JSON.stringify([checkWriter]), async () => {
      const noModel = await runReview({ path: repo, noModel: true });
      expect(noModel.checks[0]?.tail).toContain("wrote-check-artifact");
      expect(noModel.exit).toBe(0);
      expect(noModel.verdict).toBe("PASS");

      const withCleanModel = await runReview({
        path: repo,
        model: "fake::fast",
        config: fakeConfig(repo, { FAKE_MODE: "review-pass" }),
      });
      expect(withCleanModel.exit).toBe(0);
      expect(withCleanModel.verdict).toBe("PASS");

      const withStrayModel = await runReview({
        path: repo,
        model: "fake::fast",
        config: fakeConfig(repo, { FAKE_MODE: "review-pass", FAKE_WRITE_REVIEW: "1" }),
      });
      expect(withStrayModel.exit).toBe(2);
      expect(withStrayModel.error).toContain("review-scribble.txt");
      expect(withStrayModel.error).not.toContain("check-artifact.txt");
    });
    expectNoViewsLeft();
  });
});
