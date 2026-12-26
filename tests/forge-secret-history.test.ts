import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { ensureSandbox, forgeCommit, syncSandboxWithBase } from "../src/forge/sandbox.js";
import { runGate } from "../src/forge/gate.js";

const TID = "11111111-2222-3333-4444-555555555555";
const BRANCH = `forge/${TID}`;
const FOLD_LINE = "forge: a secret stood only in older commits of this branch; the commits are folded into one";
const HINT = "Put a made-up key in a test together from two parts; a real key belongs in the environment.";
const KEY = "sk-" + "a".repeat(24);
const CLEAN_EXPR = 'export const key = "sk-" + "a".repeat(24);\n';

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let workdir: string;
let sandboxRoot: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "secret-hist-base-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "secret-hist-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "t@t");
  git(workdir, "config", "user.name", "t");
  mkdirSync(join(workdir, "src"), { recursive: true });
  writeFileSync(join(workdir, "src", "x.ts"), "export const x = 1;\n");
  writeFileSync(join(workdir, ".gitignore"), "node_modules/\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function gateFor(planText: string) {
  return runGate({
    workdir,
    ticketId: TID,
    ticketTitle: "T",
    planText,
    ticketBody: "",
    maxSourceFiles: 3,
    mutationCmd: () => null,
  });
}

describe("forge secret history folding", () => {
  it("key only in an older commit: gate passes and the branch is folded into one commit", async () => {
    const base = git(workdir, "rev-parse", "HEAD").trim();
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "src", "key.ts"), `export const key = "${KEY}";\n`);
    await forgeCommit(TID, "step 1");
    writeFileSync(join(sp, "src", "key.ts"), CLEAN_EXPR);
    await forgeCommit(TID, "step 2");

    const treeBefore = git(workdir, "rev-parse", `${BRANCH}^{tree}`).trim();
    const gate = await gateFor("src/key.ts");

    expect(gate.findings.some(f => f.check === "secret" && f.severity === "block")).toBe(false);
    expect(git(workdir, "rev-list", "--count", `${base}..${BRANCH}`).trim()).toBe("1");
    expect(git(workdir, "rev-parse", `${BRANCH}^`).trim()).toBe(base);
    expect(git(workdir, "rev-parse", `${BRANCH}^{tree}`).trim()).toBe(treeBefore);
    expect(git(workdir, "log", "-1", "--format=%s", BRANCH).trim()).toBe("forge: T");
    expect(gate.report).toContain(FOLD_LINE);
    expect(gate.report).not.toContain(KEY.slice(0, 8));
    expect(git(workdir, "log", "-p", `${base}..${BRANCH}`)).not.toContain(KEY);
  });

  it("key still in the final tree: gate blocks with hint and leaves commits untouched", async () => {
    const base = git(workdir, "rev-parse", "HEAD").trim();
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "src", "key.ts"), `export const key = "${KEY}";\n`);
    await forgeCommit(TID, "step 1");
    writeFileSync(join(sp, "src", "other.ts"), "export const other = 1;\n");
    await forgeCommit(TID, "step 2");

    const headBefore = git(workdir, "rev-parse", BRANCH).trim();
    const countBefore = git(workdir, "rev-list", "--count", `${base}..${BRANCH}`).trim();
    const gate = await gateFor("src/key.ts src/other.ts");

    const block = gate.findings.find(f => f.check === "secret" && f.severity === "block");
    expect(block).toBeDefined();
    expect(block!.detail).toContain(HINT);
    expect(git(workdir, "rev-parse", BRANCH).trim()).toBe(headBefore);
    expect(git(workdir, "rev-list", "--count", `${base}..${BRANCH}`).trim()).toBe(countBefore);
    expect(gate.report).not.toContain(FOLD_LINE);
  });

  it("branch holding a merged base: diff to base unchanged and no secret in range log", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "src", "key.ts"), `export const key = "${KEY}";\n`);
    await forgeCommit(TID, "step 1");

    writeFileSync(join(workdir, "src", "base2.ts"), "export const base2 = 2;\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "base2");
    const mergedBase = git(workdir, "rev-parse", "HEAD").trim();

    const sync = await syncSandboxWithBase(workdir, TID);
    expect(sync.state).toBe("merged");

    writeFileSync(join(sp, "src", "key.ts"), CLEAN_EXPR);
    await forgeCommit(TID, "step 2");

    const diffBefore = git(workdir, "diff", "--no-color", "--no-renames", `HEAD...${BRANCH}`);
    const treeBefore = git(workdir, "rev-parse", `${BRANCH}^{tree}`).trim();
    const gate = await gateFor("src/key.ts");

    expect(gate.findings.some(f => f.check === "secret" && f.severity === "block")).toBe(false);
    expect(git(workdir, "rev-list", "--count", `${mergedBase}..${BRANCH}`).trim()).toBe("1");
    expect(git(workdir, "rev-parse", `${BRANCH}^`).trim()).toBe(mergedBase);
    expect(git(workdir, "rev-parse", `${BRANCH}^{tree}`).trim()).toBe(treeBefore);
    expect(git(workdir, "diff", "--no-color", "--no-renames", `HEAD...${BRANCH}`)).toBe(diffBefore);
    expect(git(workdir, "log", "-p", `${mergedBase}..${BRANCH}`)).not.toContain(KEY);
    expect(gate.report).toContain(FOLD_LINE);
  });

  it("fold fails on locked ref: branch unchanged and gate blocks with hint", async () => {
    const base = git(workdir, "rev-parse", "HEAD").trim();
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "src", "key.ts"), `export const key = "${KEY}";\n`);
    await forgeCommit(TID, "step 1");
    writeFileSync(join(sp, "src", "key.ts"), CLEAN_EXPR);
    await forgeCommit(TID, "step 2");

    const headBefore = git(workdir, "rev-parse", BRANCH).trim();
    const countBefore = git(workdir, "rev-list", "--count", `${base}..${BRANCH}`).trim();
    const lockPath = join(workdir, ".git", "refs", "heads", "forge", `${TID}.lock`);
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, "");

    const gate = await gateFor("src/key.ts");

    const block = gate.findings.find(f => f.check === "secret" && f.severity === "block");
    expect(block).toBeDefined();
    expect(block!.detail).toContain(HINT);
    expect(git(workdir, "rev-parse", BRANCH).trim()).toBe(headBefore);
    expect(git(workdir, "rev-list", "--count", `${base}..${BRANCH}`).trim()).toBe(countBefore);
    expect(gate.report).not.toContain(FOLD_LINE);
  });
});
