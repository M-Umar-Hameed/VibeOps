import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync, rmdirSync, readFileSync, readlinkSync, readdirSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import {
  assertTicketId, sandboxPath, sandboxExists, ensureSandbox, branchName,
  forgeCommit, sandboxDiff, sandboxDiffSummary, promoteSandbox, discardSandbox,
  unlinkDeps, hasCommitsToPromote, sandboxActivity, sandboxWorkingDiff,
  snapshotDeps, emptyDepsDirs, detectDepsLeak, listSandboxTicketIds, sandboxSizeBytes, sandboxUsage, resetSandboxUsageCache, viewDepsDirs, withReadOnlyView,
  validateExportPath, exportOutputs, copyEvidence, EVIDENCE_MAX_BYTES,
  DEPS_DIRS, resolveDepsDirs, resolveFrontendDeps,
  stageOperatorEvidence, mirrorOperatorEvidence, OPERATOR_EVIDENCE_MAX_FILES, OPERATOR_EVIDENCE_MAX_TOTAL, OPERATOR_EVIDENCE_DIR,
  diskSpaceReader, DiskFullError, syncSandboxWithBase, conflictMarkerFiles, duplicateAddedTestTitles,
  gitRaw, dirtyCommit, dirtyTree
} from "../src/forge/sandbox.js";
import { vibeopsHome } from "../src/runtime/home.js";
import { ConflictError } from "../src/services/errors.js";
import { setSetting } from "../src/services/settings.js";

const TID = "11111111-2222-3333-4444-555555555555";
const TID2 = "22222222-3333-4444-5555-666666666666";

function seedDeps(dir: string, n: number): void {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) {
    mkdirSync(join(dir, `pkg-${i}`), { recursive: true });
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

let workdir: string;
let sandboxRoot: string;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "forge-base-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "t@t");
  git(workdir, "config", "user.name", "t");
  git(workdir, "config", "core.autocrlf", "false");
  writeFileSync(join(workdir, "a.txt"), "hello\n");
  writeFileSync(join(workdir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(workdir, "node_modules"));
  writeFileSync(join(workdir, "node_modules", "marker.txt"), "base-marker\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("forge sandbox", () => {
  it("rejects non-uuid ticket ids", () => {
    expect(() => assertTicketId("../../etc")).toThrow();
    expect(() => assertTicketId(TID)).not.toThrow();
  });

  it("create -> edit -> commit -> diff -> promote merges and cleans up", async () => {
    const sp = await ensureSandbox(workdir, TID);
    expect(sp).toBe(sandboxPath(TID));
    writeFileSync(join(sp, "b.txt"), "new file\n");
    expect(await forgeCommit(TID, "add b")).toBe(true);
    const diff = await sandboxDiff(workdir, TID);
    expect(diff).toContain("b.txt");
    expect(diff).toContain("+new file");
    await promoteSandbox(workdir, TID, "add b file");
    expect(existsSync(join(workdir, "b.txt"))).toBe(true);
    expect(sandboxExists(TID)).toBe(false);
    expect(git(workdir, "branch", "--list", `forge/${TID}`).trim()).toBe("");
  });

  it("sandboxDiff gives the whole change, also behind 150,000 characters", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "a-long.txt"), "a line of a long file\n".repeat(12_000));
    writeFileSync(join(sp, "z-last.txt"), "the last file\n");
    expect(await forgeCommit(TID, "long change")).toBe(true);
    const diff = await sandboxDiff(workdir, TID);
    expect(diff.length).toBeGreaterThan(200_000);
    expect(diff).toContain("+the last file");
  });

  it("sandboxDiffSummary returns a --stat style line for a changed file", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "new file\n");
    await forgeCommit(TID, "add b");
    const stat = await sandboxDiffSummary(workdir, TID);
    expect(stat).toContain("b.txt");
    expect(stat).toMatch(/\d+ files? changed/);
  });

  it("forgeCommit returns false when nothing changed", async () => {
    await ensureSandbox(workdir, TID);
    expect(await forgeCommit(TID, "noop")).toBe(false);
  });

  it("ensureSandbox reuses an existing tree (rework keeps state)", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "wip.txt"), "wip\n");
    const again = await ensureSandbox(workdir, TID);
    expect(again).toBe(sp);
    expect(existsSync(join(sp, "wip.txt"))).toBe(true);
  });

  it("promote refuses a dirty workdir", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    writeFileSync(join(workdir, "a.txt"), "dirty\n");
    await expect(promoteSandbox(workdir, TID, "dirty workdir")).rejects.toThrow(ConflictError);
    expect(sandboxExists(TID)).toBe(true); // sandbox survives refusal
  });

  it("promote aborts cleanly on merge conflict, sandbox kept", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "a.txt"), "sandbox version\n");
    await forgeCommit(TID, "conflict");
    writeFileSync(join(workdir, "a.txt"), "base version\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "diverge");
    await expect(promoteSandbox(workdir, TID, "conflict ticket")).rejects.toThrow(ConflictError);
    expect(git(workdir, "status", "--porcelain").trim()).toBe(""); // merge aborted
    expect(sandboxExists(TID)).toBe(true);
  });

  it("promote conflict message names the conflicting file, sandbox and branch intact", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "a.txt"), "sandbox version\n");
    await forgeCommit(TID, "conflict");
    writeFileSync(join(workdir, "a.txt"), "base version\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "diverge");

    let err: any;
    try { await promoteSandbox(workdir, TID, "conflict ticket"); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.message).toContain("a.txt");
    expect(err.message).toContain("conflicts with the base");
    // Sandbox still exists after the failed promote
    expect(sandboxExists(TID)).toBe(true);
    // Branch still exists and has commits
    expect(git(workdir, "rev-parse", `forge/${TID}`).trim()).toBeTruthy();
    expect(await hasCommitsToPromote(workdir, TID)).toBe(true);
  });

  it("promote ignores an untracked file in the base", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    writeFileSync(join(workdir, "untracked.txt"), "u\n");
    await promoteSandbox(workdir, TID, "untracked ok");
    expect(existsSync(join(workdir, "b.txt"))).toBe(true);
  });

  it("conflictMarkerFiles names a file whose added lines open and close a conflict block", () => {
    const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,5 @@\n+<<<<<<< HEAD\n+x\n+=======\n+y\n+>>>>>>> abc\n";
    expect(conflictMarkerFiles(diff)).toEqual(["src/a.ts"]);
  });

  it("conflictMarkerFiles ignores removed marker lines", () => {
    const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1 @@\n-<<<<<<< HEAD\n-x\n->>>>>>> abc\n";
    expect(conflictMarkerFiles(diff)).toEqual([]);
  });

  it("conflictMarkerFiles ignores a marker not at line start", () => {
    const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+x <<<<<<< y\n";
    expect(conflictMarkerFiles(diff)).toEqual([]);
  });

  it("conflictMarkerFiles detects a CRLF marker triple", () => {
    const L = "<".repeat(7), M = "=".repeat(7), R = ">".repeat(7);
    const diff = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -0,0 +1,3 @@", `+${L} HEAD`, `+${M}`, `+${R} abc`, ""].join("\r\n");
    expect(conflictMarkerFiles(diff)).toEqual(["src/a.ts"]);
  });

  it("conflictMarkerFiles ignores lone, partial, and out-of-order markers", () => {
    const L = "<".repeat(7), M = "=".repeat(7), R = ">".repeat(7);
    const mk = (body: string[]) => ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -0,0 +1,3 @@", ...body, ""].join("\n");
    expect(conflictMarkerFiles(mk([`+${L} HEAD`]))).toEqual([]);
    expect(conflictMarkerFiles(mk([`+${R} abc`]))).toEqual([]);
    expect(conflictMarkerFiles(mk([`+${M}`, `+${R} abc`]))).toEqual([]);
    expect(conflictMarkerFiles(mk([`+${R} abc`, `+${M}`, `+${L} HEAD`]))).toEqual([]);
  });

  it("conflictMarkerFiles still flags a half-resolved block whose ======= line was deleted", () => {
    const L = "<".repeat(7), R = ">".repeat(7);
    const diff = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -0,0 +1,3 @@", `+${L} HEAD`, "+const x = 1;", `+${R} abc`, ""].join("\n");
    expect(conflictMarkerFiles(diff)).toEqual(["src/a.ts"]);
  });

  it("conflictMarkerFiles flags a full triple in a source file and ignores one split across hunks", () => {
    const L = "<".repeat(7), M = "=".repeat(7), R = ">".repeat(7);
    const full = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -0,0 +1,3 @@", `+${L} HEAD`, `+${M}`, `+${R} abc`, ""].join("\n");
    expect(conflictMarkerFiles(full)).toEqual(["src/a.ts"]);
    const split = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,0 +1,2 @@", `+${L} HEAD`, `+${M}`, "@@ -10,0 +12,1 @@", `+${R} abc`, ""].join("\n");
    expect(conflictMarkerFiles(split)).toEqual([]);
  });

  it("conflictMarkerFiles skips backtick template literals in test files only", () => {
    const L = "<".repeat(7), M = "=".repeat(7), R = ">".repeat(7);
    const tplBody = ["+const s = `", `+${L} HEAD`, `+${M}`, `+${R} abc`, "+`;"];
    const inTest = ["--- a/tests/a.test.ts", "+++ b/tests/a.test.ts", "@@ -0,0 +1,5 @@", ...tplBody, ""].join("\n");
    expect(conflictMarkerFiles(inTest)).toEqual([]);
    const inSrc = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -0,0 +1,5 @@", ...tplBody, ""].join("\n");
    expect(conflictMarkerFiles(inSrc)).toEqual(["src/a.ts"]);
    const realInTest = ["--- a/tests/a.test.ts", "+++ b/tests/a.test.ts", "@@ -0,0 +1,3 @@", `+${L} HEAD`, `+${M}`, `+${R} abc`, ""].join("\n");
    expect(conflictMarkerFiles(realInTest)).toEqual(["tests/a.test.ts"]);
  });

  it("conflictMarkerFiles flags multiple source files in one diff", () => {
    const L = "<".repeat(7), M = "=".repeat(7), R = ">".repeat(7);
    const diff = [
      "--- a/src/relay/config.ts", "+++ b/src/relay/config.ts", "@@ -0,0 +1,3 @@", `+${L} HEAD`, `+${M}`, `+${R} main`,
      "--- a/src/relay/invoke-sdk.ts", "+++ b/src/relay/invoke-sdk.ts", "@@ -0,0 +1,3 @@", `+${L} HEAD`, `+${M}`, `+${R} main`,
      ""
    ].join("\n");
    expect(conflictMarkerFiles(diff)).toEqual(["src/relay/config.ts", "src/relay/invoke-sdk.ts"]);
  });

  it("duplicateAddedTestTitles reports a title added twice in one file", () => {
    const diff = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -0,0 +1,2 @@\n+  it(\"x\", () => {\n+  it(\"x\", () => {\n";
    expect(duplicateAddedTestTitles(diff)).toEqual(['tests/a.test.ts: "x"']);
  });

  it("duplicateAddedTestTitles ignores the same title in two different files", () => {
    const diff = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -0,0 +1 @@\n+  it(\"x\", () => {\n" +
      "--- a/tests/b.test.ts\n+++ b/tests/b.test.ts\n@@ -0,0 +1 @@\n+  it(\"x\", () => {\n";
    expect(duplicateAddedTestTitles(diff)).toEqual([]);
  });

  it("duplicateAddedTestTitles ignores a removed copy of an added title", () => {
    const diff = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -1 +1 @@\n-  it(\"x\", () => {\n+  it(\"x\", () => {\n";
    expect(duplicateAddedTestTitles(diff)).toEqual([]);
  });

  it("duplicateAddedTestTitles reports it.skip with single quotes and test with backticks", () => {
    const diff = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -0,0 +1,4 @@\n" +
      "+  it.skip('y', () => {});\n+  it.skip('y', () => {});\n+  test(`z`, () => {});\n+  test(`z`, () => {});\n";
    expect(duplicateAddedTestTitles(diff)).toEqual(['tests/a.test.ts: "y"', 'tests/a.test.ts: "z"']);
  });

  const hdr = "--- a/tests/a.test.ts\n+++ b/tests/a.test.ts\n@@ -0,0 +1,9 @@\n";
  const added = (...ls: string[]) => hdr + ls.map((l) => `+${l}\n`).join("");

  it("duplicateAddedTestTitles ignores titles inside single- and double-quoted sample text", () => {
    const diff = added(
      `writeFileSync(f, 'test("old one", () => {})');`,
      `writeFileSync(g, 'test("old one", () => {})');`,
      `writeFileSync(h, "it('old two', () => {})");`,
      `writeFileSync(k, "it('old two', () => {})");`,
    );
    expect(duplicateAddedTestTitles(diff)).toEqual([]);
  });

  it("duplicateAddedTestTitles ignores titles inside a template literal over several lines", () => {
    const diff = added(
      "writeFileSync(f, `",
      "test(\"old one\", () => {});",
      "test(\"old one\", () => {});",
      "`);",
      "writeFileSync(g, `it('old one', () => {})`);",
    );
    expect(duplicateAddedTestTitles(diff)).toEqual([]);
  });

  it("duplicateAddedTestTitles still reports a real duplicate beside sample text", () => {
    const diff = added(
      `writeFileSync(f, 'test("old one", () => {})');`,
      `writeFileSync(g, 'test("old one", () => {})');`,
      "it(\"real\", () => {});",
      "it(\"real\", () => {});",
    );
    expect(duplicateAddedTestTitles(diff)).toEqual(['tests/a.test.ts: "real"']);
  });

  it("duplicateAddedTestTitles uses a template opened on a context line", () => {
    const diff = hdr + "+x\n const s = `\n+it(\"in tpl\", () => {});\n+it(\"in tpl\", () => {});\n `;\n";
    expect(duplicateAddedTestTitles(diff)).toEqual([]);
  });

  it("promote refuses a branch that adds conflict markers, sandbox kept", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "a.txt"), "<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\n");
    await forgeCommit(TID, "markers");
    let err: any;
    try { await promoteSandbox(workdir, TID, "markers ticket"); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.message).toContain("conflict markers");
    expect(err.message).toContain("a.txt");
    expect(sandboxExists(TID)).toBe(true);
    expect(git(workdir, "status", "--porcelain").trim()).toBe("");
    expect(readFileSync(join(workdir, "a.txt"), "utf-8")).toBe("hello\n"); // nothing merged
  });

  it("promote reports a held index.lock as busy, not a 0-file conflict", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    writeFileSync(join(workdir, ".git", "index.lock"), "");
    let err: any;
    try { await promoteSandbox(workdir, TID, "busy", true, 0); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ConflictError);
    expect(err.message).toContain("repository busy: .git/index.lock held");
    expect(err.message).not.toContain("0 file(s)");
    expect(existsSync(join(workdir, ".git", "index.lock"))).toBe(true);
    expect(sandboxExists(TID)).toBe(true);
    rmSync(join(workdir, ".git", "index.lock"));
  });

  it("discard removes tree and branch, base repo untouched", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    await discardSandbox(workdir, TID);
    expect(sandboxExists(TID)).toBe(false);
    expect(git(workdir, "branch", "--list", `forge/${TID}`).trim()).toBe("");
    expect(existsSync(join(workdir, "b.txt"))).toBe(false);
  });

  it("ensureSandbox links base node_modules into the sandbox", async () => {
    const sp = await ensureSandbox(workdir, TID);
    const marker = join(sp, "node_modules", "marker.txt");
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf-8")).toBe(
      readFileSync(join(workdir, "node_modules", "marker.txt"), "utf-8")
    );
  });

  it("SAFETY: cleanup unlinks deps before removing the worktree, base node_modules survives", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    await discardSandbox(workdir, TID);
    expect(sandboxExists(TID)).toBe(false);
    expect(existsSync(join(workdir, "node_modules", "marker.txt"))).toBe(true);

    // same guarantee via promoteSandbox on a second ticket
    const sp2 = await ensureSandbox(workdir, TID2);
    writeFileSync(join(sp2, "c.txt"), "y\n");
    await forgeCommit(TID2, "c");
    await promoteSandbox(workdir, TID2, "add c file");
    expect(sandboxExists(TID2)).toBe(false);
    expect(existsSync(join(workdir, "node_modules", "marker.txt"))).toBe(true);
  });

  it("SAFETY: cleanup throws if a junction survives unlinkDeps, base node_modules intact", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");

    // Break the worktree so `git worktree remove` fails and leaves the directory,
    // which is required to trigger the `existsSync(path)` guard in cleanup.
    rmSync(join(sp, ".git"), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

    // Start discardSandbox. It synchronously calls unlinkDeps, which removes the junction,
    // then it yields the event loop at `await git(...)`.
    const promise = discardSandbox(workdir, TID);

    // While discardSandbox is awaiting git, recreate the junction.
    // This simulates unlinkDeps failing or missing the junction.
    symlinkSync(join(workdir, "node_modules"), join(sp, "node_modules"), process.platform === "win32" ? "junction" : "dir");

    // discardSandbox resumes, checks existsSync(path) (true, since git failed),
    // finds the junction, and throws.
    await expect(promise).rejects.toThrow(/refusing recursive cleanup/);

    // Most importantly, the base node_modules must survive.
    expect(existsSync(join(workdir, "node_modules", "marker.txt"))).toBe(true);
  });

  it("forgeCommit does not stage the linked node_modules (gitignored)", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    expect(await forgeCommit(TID, "b")).toBe(true);
    const tree = git(sp, "ls-tree", "-r", "--name-only", branchName(TID));
    expect(tree).not.toContain("node_modules");
  });

  it("unlinkDeps on a real node_modules directory leaves it untouched; cleanup still works", async () => {
    const sp = await ensureSandbox(workdir, TID);
    // simulate a sandbox where node_modules is a REAL directory, not a link
    // Drop the link the same way production does. rmdir removes a Windows junction
    // but throws ENOTDIR on a POSIX symlink, so this setup step is itself platform-
    // dependent — the same defect the code under test had.
    unlinkDeps(TID);
    mkdirSync(join(sp, "node_modules"));
    writeFileSync(join(sp, "node_modules", "real.txt"), "real\n");

    unlinkDeps(TID);
    expect(existsSync(join(sp, "node_modules", "real.txt"))).toBe(true);

    await discardSandbox(workdir, TID);
    expect(sandboxExists(TID)).toBe(false);
    expect(existsSync(join(workdir, "node_modules", "marker.txt"))).toBe(true);
  });

  it("hasCommitsToPromote is false for a fresh sandbox with no work commit, true after one", async () => {
    await ensureSandbox(workdir, TID);
    expect(await hasCommitsToPromote(workdir, TID)).toBe(false);
    const sp = sandboxPath(TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    expect(await hasCommitsToPromote(workdir, TID)).toBe(true);
  });

  it("sandboxActivity reports committed and uncommitted changes vs the base branch", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "line1\nline2\n"); // new file
    await forgeCommit(TID, "add b"); // committed
    writeFileSync(join(sp, "a.txt"), "goodbye\n"); // uncommitted edit (was "hello\n")

    const activity = await sandboxActivity(workdir, TID);
    const byPath = Object.fromEntries(activity.files.map(f => [f.path, f]));
    expect(byPath["b.txt"]).toEqual({ path: "b.txt", status: "A", additions: 2, deletions: 0 });
    expect(byPath["a.txt"]).toEqual({ path: "a.txt", status: "M", additions: 1, deletions: 1 });
    expect(activity.totalAdditions).toBe(3);
    expect(activity.totalDeletions).toBe(1);
  });

  it("sandboxActivity caches for ~2s: a file written after the first call is invisible to the second", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "x\n");
    const first = await sandboxActivity(workdir, TID);
    writeFileSync(join(sp, "c.txt"), "y\n");
    const second = await sandboxActivity(workdir, TID);
    expect(second).toEqual(first);
  });

  it("sandboxWorkingDiff includes uncommitted changes, unlike sandboxDiff", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "a.txt"), "uncommitted edit\n");
    expect(await sandboxDiff(workdir, TID)).not.toContain("uncommitted edit");
    expect(await sandboxWorkingDiff(workdir, TID)).toContain("uncommitted edit");
  });

  it("diff is computed against the sandbox base, not a moving master (BUG2)", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "sandbox line\n"); // the agent's only change
    await forgeCommit(TID, "add b");

    // master advances DURING the run: a new commit touching an unrelated file.
    writeFileSync(join(workdir, "master-added.txt"), "supervisor fix\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "supervisor commit while run in progress");

    const activity = await sandboxActivity(workdir, TID);
    const paths = activity.files.map((f) => f.path);
    expect(paths).toContain("b.txt");
    expect(paths).not.toContain("master-added.txt"); // must NOT appear as a deletion
    expect(activity.totalDeletions).toBe(0);

    const diff = await sandboxWorkingDiff(workdir, TID);
    expect(diff).toContain("b.txt");
    expect(diff).not.toContain("master-added.txt");
  });

  async function promoteAndReadMsg(tid: string, title: string): Promise<{ subject: string; body: string }> {
    const sp = await ensureSandbox(workdir, tid);
    writeFileSync(join(sp, `${tid}.txt`), "x\n");
    await forgeCommit(tid, "work");
    await promoteSandbox(workdir, tid, title);
    const subject = git(workdir, "log", "-1", "--format=%s").trim();
    const body = git(workdir, "log", "-1", "--format=%b").trim();
    return { subject, body };
  }

  it("promote subject carries the ticket title, id stays findable in the body", async () => {
    const { subject, body } = await promoteAndReadMsg(TID, "Fix the flaky auth test");
    expect(subject).toContain("Fix the flaky auth test");
    expect(subject).not.toBe(`forge: promote ${TID}`);
    expect(body).toContain(TID);
  });

  it("very long title yields a sane subject with the full title in the body", async () => {
    const long = "A".repeat(200);
    const { subject, body } = await promoteAndReadMsg(TID, long);
    expect(subject.length).toBeLessThanOrEqual(72);
    expect(subject.endsWith("...")).toBe(true);
    expect(body).toContain(long); // full, untruncated
    expect(body).toContain(TID);
  });

  it("redacts a secret-shaped string in the promote message", async () => {
    const secret = "sk-abcdef0123456789ABCDEF";
    const { subject, body } = await promoteAndReadMsg(TID, `leak ${secret}`);
    expect(subject).not.toContain(secret);
    expect(body).not.toContain(secret);
    expect(`${subject}\n${body}`).toContain("[redacted]");
  });

  it("promote with discardAfter=false merges but KEEPS the sandbox and branch", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "new file\n");
    await forgeCommit(TID, "add b");
    await promoteSandbox(workdir, TID, "add b file", false);
    expect(existsSync(join(workdir, "b.txt"))).toBe(true);      // merge still landed
    expect(sandboxExists(TID)).toBe(true);                       // sandbox kept
    expect(git(workdir, "rev-parse", `forge/${TID}`).trim()).toBeTruthy(); // branch kept
  });

  it("cleanup deletes a real (non-link) app/node_modules copy, base app/node_modules survives", async () => {
    mkdirSync(join(workdir, "app", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "app", "node_modules", "app-marker.txt"), "app-base\n");
    const sp = await ensureSandbox(workdir, TID, true); // frontendDeps: real copy
    expect(() => readlinkSync(join(sp, "app", "node_modules"))).toThrow(); // real dir, not link
    writeFileSync(join(sp, "b.txt"), "x\n");
    await forgeCommit(TID, "b");
    await discardSandbox(workdir, TID);
    expect(sandboxExists(TID)).toBe(false);                                    // real copy gone
    expect(existsSync(join(workdir, "app", "node_modules", "app-marker.txt"))).toBe(true); // base intact
    expect(existsSync(join(workdir, "node_modules", "marker.txt"))).toBe(true);            // base root intact
  });

  it("listSandboxTicketIds returns created sandboxes and ignores non-uuid dirs", async () => {
    await ensureSandbox(workdir, TID);
    mkdirSync(join(sandboxRoot, "not-a-uuid"));
    const ids = listSandboxTicketIds();
    expect(ids).toContain(TID);
    expect(ids).not.toContain("not-a-uuid");
  });

  it("a discarded sandbox leaves the cached usage list at once", async () => {
    resetSandboxUsageCache();
    await ensureSandbox(workdir, TID);
    expect((await sandboxUsage()).map((s) => s.ticketId)).toContain(TID);
    await discardSandbox(workdir, TID);
    expect((await sandboxUsage()).map((s) => s.ticketId)).not.toContain(TID);
  });

  it("sandboxSizeBytes counts sandbox files but not the base node_modules junction", async () => {
    const sp = await ensureSandbox(workdir, TID);            // node_modules is a junction here
    writeFileSync(join(sp, "big.txt"), "y".repeat(5000));
    const size = await sandboxSizeBytes(TID);
    expect(size).toBeGreaterThanOrEqual(5000);
    // base node_modules marker (via junction) must NOT be counted
    expect(size).toBeLessThan(50_000);
  });
});

describe("deps leak guard", () => {
  beforeEach(() => {
    seedDeps(join(workdir, "node_modules"), 5);
  });

  it("clean case: snapshotDeps then no changes returns empty detectDepsLeak", () => {
    const baseline = snapshotDeps(workdir);
    const leaked = detectDepsLeak(baseline);
    expect(leaked).toEqual([]);
  });

  it("addition case: new file in node_modules is reverted and reported", () => {
    const baseline = snapshotDeps(workdir);
    const evilPath = join(workdir, "node_modules", "EVIL.txt");
    writeFileSync(evilPath, "bad\n");
    const leaked = detectDepsLeak(baseline);
    expect(leaked.length).toBe(1);
    expect(leaked[0]).toContain("EVIL.txt");
    expect(leaked[0]).toContain("added; reverted");
    expect(existsSync(evilPath)).toBe(false);
  });

  it("modification case: touching existing file reports modified, file still exists", () => {
    const baseline = snapshotDeps(workdir);
    const markerPath = join(workdir, "node_modules", "marker.txt");
    // Bump mtime by writing new content
    writeFileSync(markerPath, "modified content\n");
    const leaked = detectDepsLeak(baseline);
    expect(leaked.length).toBe(1);
    expect(leaked[0]).toContain("marker.txt");
    expect(leaked[0]).toContain("(modified)");
    expect(existsSync(markerPath)).toBe(true);
  });

  it("vite .vite-temp added into node_modules is not reported as a leak", () => {
    const baseline = snapshotDeps(workdir);
    const viteTemp = join(workdir, "node_modules", ".vite-temp");
    mkdirSync(viteTemp, { recursive: true });
    writeFileSync(join(viteTemp, "cfg.mjs"), "x\n");
    expect(detectDepsLeak(baseline)).toEqual([]);
  });

  it("vite .vite-temp already present then mtime-bumped is not reported as a leak", () => {
    const viteTemp = join(workdir, "node_modules", ".vite-temp");
    mkdirSync(viteTemp, { recursive: true });
    const baseline = snapshotDeps(workdir);
    // move the dir mtime forward deterministically -> would hit the modified branch
    const later = new Date(Date.now() + 10_000);
    utimesSync(viteTemp, later, later);
    expect(detectDepsLeak(baseline)).toEqual([]);
  });

  it("a real added package alongside a changed .vite-temp is still reported; sentinel not blind", () => {
    const viteTemp = join(workdir, "node_modules", ".vite-temp");
    mkdirSync(viteTemp, { recursive: true });
    const baseline = snapshotDeps(workdir);
    const later = new Date(Date.now() + 10_000);
    utimesSync(viteTemp, later, later);
    const evilPkg = join(workdir, "node_modules", "evil-pkg");
    mkdirSync(evilPkg, { recursive: true });
    writeFileSync(join(evilPkg, "index.js"), "bad\n");
    const leaked = detectDepsLeak(baseline);
    expect(leaked.length).toBe(1);
    expect(leaked[0]).toContain("evil-pkg");
    expect(leaked[0]).toContain("added; reverted");
    expect(leaked.some((l) => l.includes(".vite-temp"))).toBe(false);
    expect(existsSync(evilPkg)).toBe(false);
  });

  it.each([".vite", ".vitest", ".cache"])("cache dir %s added into node_modules is not reported", (name) => {
    const baseline = snapshotDeps(workdir);
    const dir = join(workdir, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.json"), "{}\n");
    expect(detectDepsLeak(baseline)).toEqual([]);
    expect(existsSync(dir)).toBe(true); // a cache is not reverted
  });

  it("existing node_modules/.vite mtime-bumped is not reported", () => {
    const dir = join(workdir, "node_modules", ".vite");
    mkdirSync(dir, { recursive: true });
    const baseline = snapshotDeps(workdir);
    const later = new Date(Date.now() + 10_000);
    utimesSync(dir, later, later);
    expect(detectDepsLeak(baseline)).toEqual([]);
  });

  it("new package node_modules/<pkg>/index.js next to a .vite write is still reported and reverted", () => {
    const baseline = snapshotDeps(workdir);
    mkdirSync(join(workdir, "node_modules", ".vite"), { recursive: true });
    const pkg = join(workdir, "node_modules", "evil-pkg");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "index.js"), "bad\n");
    const leaked = detectDepsLeak(baseline);
    expect(leaked.length).toBe(1);
    expect(leaked[0]).toContain("evil-pkg");
    expect(leaked[0]).toContain("added; reverted");
    expect(existsSync(pkg)).toBe(false);
  });

  it("empty baseline plus 200 added: nothing deleted, all reported", () => {
    const nm = join(workdir, "node_modules");
    rmSync(nm, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(nm, { recursive: true });
    const baseline = snapshotDeps(workdir);
    seedDeps(nm, 200);
    const leaked = detectDepsLeak(baseline);
    expect(leaked).toHaveLength(200);
    for (const entry of leaked) {
      expect(entry).not.toContain("added; reverted");
      expect(entry).toContain("NOT reverted");
    }
    for (let i = 0; i < 200; i++) {
      expect(existsSync(join(nm, `pkg-${i}`))).toBe(true);
    }
  });

  it("baseline of 50 plus 1 added: that one is reverted", () => {
    const nm = join(workdir, "node_modules");
    seedDeps(nm, 50);
    const baseline = snapshotDeps(workdir);
    const evil = join(nm, "evil-one");
    mkdirSync(evil, { recursive: true });
    const leaked = detectDepsLeak(baseline);
    expect(leaked).toHaveLength(1);
    expect(leaked[0]).toContain("added; reverted");
    expect(existsSync(evil)).toBe(false);
    for (let i = 0; i < 50; i++) {
      expect(existsSync(join(nm, `pkg-${i}`))).toBe(true);
    }
  });

  it("baseline of 4 plus 1 added: nothing deleted, entry reported", () => {
    const nm = join(workdir, "node_modules");
    rmSync(nm, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    seedDeps(nm, 4);
    const baseline = snapshotDeps(workdir);
    const extra = join(nm, "extra-one");
    mkdirSync(extra, { recursive: true });
    const leaked = detectDepsLeak(baseline);
    expect(leaked).toHaveLength(1);
    expect(leaked[0]).toContain("NOT reverted");
    expect(existsSync(extra)).toBe(true);
  });

  it("baseline of 50 plus 5 added reverts; 50 plus 6 added does not delete", () => {
    const nm = join(workdir, "node_modules");
    seedDeps(nm, 50);
    const baseline5 = snapshotDeps(workdir);
    for (let i = 0; i < 5; i++) mkdirSync(join(nm, `added-${i}`), { recursive: true });
    const leaked5 = detectDepsLeak(baseline5);
    expect(leaked5).toHaveLength(5);
    for (const entry of leaked5) expect(entry).toContain("added; reverted");
    for (let i = 0; i < 5; i++) expect(existsSync(join(nm, `added-${i}`))).toBe(false);

    const baseline6 = snapshotDeps(workdir);
    for (let i = 0; i < 6; i++) mkdirSync(join(nm, `added6-${i}`), { recursive: true });
    const leaked6 = detectDepsLeak(baseline6);
    expect(leaked6).toHaveLength(6);
    for (const entry of leaked6) expect(entry).toContain("NOT reverted");
    for (let i = 0; i < 6; i++) expect(existsSync(join(nm, `added6-${i}`))).toBe(true);
  });

  it("emptyDepsDirs flags existing empty dir and ignores populated or missing dirs", () => {
    const nm = join(workdir, "node_modules");
    expect(emptyDepsDirs(workdir)).toEqual([]);
    rmSync(nm, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(nm, { recursive: true });
    expect(emptyDepsDirs(workdir)).toEqual(["node_modules"]);
  });
});

describe("frontend deps mode", () => {
  it("frontendDeps: app/node_modules is a real copy, vite temp writes stay out of the base", async () => {
    // base app/node_modules with a marker (beforeEach only builds root node_modules)
    mkdirSync(join(workdir, "app", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "app", "node_modules", "app-marker.txt"), "app-base\n");

    const baseline = snapshotDeps(workdir);
    const sp = await ensureSandbox(workdir, TID, true);

    // copy landed and is NOT a link
    expect(readFileSync(join(sp, "app", "node_modules", "app-marker.txt"), "utf-8")).toBe("app-base\n");
    expect(() => readlinkSync(join(sp, "app", "node_modules"))).toThrow();

    // simulate vite's config-loader .vite-temp write into the sandbox copy
    mkdirSync(join(sp, "app", "node_modules", ".vite-temp"), { recursive: true });
    writeFileSync(join(sp, "app", "node_modules", ".vite-temp", "cfg.mjs"), "x\n");

    // base app/node_modules is untouched: no .vite-temp, guard sees no leak
    expect(existsSync(join(workdir, "app", "node_modules", ".vite-temp"))).toBe(false);
    expect(detectDepsLeak(baseline)).toEqual([]);

    // cleanup removes the sandbox copy, base survives
    await discardSandbox(workdir, TID);
    expect(existsSync(join(workdir, "app", "node_modules", "app-marker.txt"))).toBe(true);
    expect(existsSync(join(workdir, "app", "node_modules", ".vite-temp"))).toBe(false);
  });

  it("frontendDeps on: a genuine write into the linked ROOT node_modules is still detected and reverted", async () => {
    await ensureSandbox(workdir, TID, true); // root node_modules still junctioned
    const sp = sandboxPath(TID);
    seedDeps(join(workdir, "node_modules"), 5);
    const baseline = snapshotDeps(workdir);

    // write through the sandbox's root node_modules junction into the base
    const evil = join(sp, "node_modules", "EVIL.txt");
    writeFileSync(evil, "leak\n");
    expect(existsSync(join(workdir, "node_modules", "EVIL.txt"))).toBe(true); // reached base via junction

    const leaked = detectDepsLeak(baseline);
    expect(leaked.length).toBe(1);
    expect(leaked[0]).toContain("EVIL.txt");
    expect(leaked[0]).toContain("added; reverted");
    expect(existsSync(join(workdir, "node_modules", "EVIL.txt"))).toBe(false); // reverted
  });

  it("enabling frontendDeps on an existing OFF sandbox converts the junction to a real copy; base untouched", async () => {
    // base app/node_modules (beforeEach only builds root node_modules)
    mkdirSync(join(workdir, "app", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "app", "node_modules", "app-marker.txt"), "app-base\n");
    const baseAppDeps = join(workdir, "app", "node_modules");
    const baseEntriesBefore = readdirSync(baseAppDeps).sort();

    // 1. create sandbox with frontendDeps OFF -> app/node_modules is a junction
    const sp = await ensureSandbox(workdir, TID, false);
    expect(readlinkSync(join(sp, "app", "node_modules"))).toBeTruthy(); // is a link

    // 2. enable the setting and re-run ensureSandbox on the SAME tree
    const again = await ensureSandbox(workdir, TID, true);
    expect(again).toBe(sp);

    // 3. app/node_modules is now a real directory, not a reparse point
    expect(() => readlinkSync(join(sp, "app", "node_modules"))).toThrow();
    expect(readFileSync(join(sp, "app", "node_modules", "app-marker.txt"), "utf-8")).toBe("app-base\n");

    // 4. BASE app/node_modules is byte-identical: same entries, same marker content
    expect(readdirSync(baseAppDeps).sort()).toEqual(baseEntriesBefore);
    expect(readFileSync(join(baseAppDeps, "app-marker.txt"), "utf-8")).toBe("app-base\n");

    // 5. root node_modules stays a link across both modes
    expect(readlinkSync(join(sp, "node_modules"))).toBeTruthy();

    // writes into the converted copy do not reach the base
    mkdirSync(join(sp, "app", "node_modules", ".vite-temp"), { recursive: true });
    writeFileSync(join(sp, "app", "node_modules", ".vite-temp", "cfg.mjs"), "x\n");
    expect(existsSync(join(baseAppDeps, ".vite-temp"))).toBe(false);
  });

  it("root node_modules stays a link in both OFF and ON modes", async () => {
    mkdirSync(join(workdir, "app", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "app", "node_modules", "app-marker.txt"), "app-base\n");

    const sp = await ensureSandbox(workdir, TID, false);
    expect(readlinkSync(join(sp, "node_modules"))).toBeTruthy(); // OFF: link

    await ensureSandbox(workdir, TID, true);
    expect(readlinkSync(join(sp, "node_modules"))).toBeTruthy(); // ON: still link
  });
});

describe("range helpers", () => {
  it("sandboxRangePatch shows a secret added then redacted in a later commit", async () => {
    const sp = await ensureSandbox(workdir, TID);
    const secret = "Bearer " + "a".repeat(30);
    // commit1: add secret
    writeFileSync(join(sp, "config.txt"), secret + "\n");
    await forgeCommit(TID, "add secret");
    // commit2: redact it
    writeFileSync(join(sp, "config.txt"), "[redacted]\n");
    await forgeCommit(TID, "redact secret");

    const { sandboxRangePatch } = await import("../src/forge/sandbox.js");
    const patch = await sandboxRangePatch(workdir, TID);
    expect(patch).toContain("+" + secret); // added line visible in the patch
  });

  it("sandboxDiffNameStatus returns correct A/M/D entries", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "new\n"); // A
    writeFileSync(join(sp, "a.txt"), "modified\n"); // M
    await forgeCommit(TID, "changes");

    const { sandboxDiffNameStatus } = await import("../src/forge/sandbox.js");
    const ns = await sandboxDiffNameStatus(workdir, TID);
    expect(ns.find(e => e.path === "b.txt")?.status).toBe("A");
    expect(ns.find(e => e.path === "a.txt")?.status).toBe("M");
  });

  it("a non-ASCII file name is read as is and withBaseSource reverts and restores it", async () => {
    const name = "src/caf\u00e9.ts";
    mkdirSync(join(workdir, "src"));
    writeFileSync(join(workdir, name), "base\n");
    git(workdir, "add", "-A");
    git(workdir, "commit", "-m", "non-ascii");
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, name), "changed\n");
    await forgeCommit(TID, "modify");

    const { sandboxDiffNameStatus } = await import("../src/forge/sandbox.js");
    expect(await sandboxDiffNameStatus(workdir, TID)).toEqual([{ status: "M", path: name }]);
    const { withBaseSource } = await import("../src/forge/acceptance.js");
    expect(await withBaseSource(workdir, TID, async () => readFileSync(join(sp, name), "utf-8"))).toBe("base\n");
    expect(readFileSync(join(sp, name), "utf-8")).toBe("changed\n");
    expect(existsSync(join(sp, ".forge", "tmp", "base-source.json"))).toBe(false);
  });

  it("sandboxCheckout reverts and restores MODIFIED files", async () => {
    const sp = await ensureSandbox(workdir, TID);
    // Modify existing file (not add new one)
    writeFileSync(join(sp, "a.txt"), "modified content\n");
    await forgeCommit(TID, "modify a");

    const { sandboxBaseCommit, sandboxCheckout } = await import("../src/forge/sandbox.js");
    const base = await sandboxBaseCommit(workdir, TID);
    // revert to base
    await sandboxCheckout(TID, base, ["a.txt"]);
    expect(readFileSync(join(sp, "a.txt"), "utf-8").trim()).toBe("hello"); // original content
    // restore HEAD
    await sandboxCheckout(TID, "HEAD", ["a.txt"]);
    expect(readFileSync(join(sp, "a.txt"), "utf-8").trim()).toBe("modified content");
  });

  it("sandboxDeletePaths removes added files for mutation probe", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "new.txt"), "new content\n");
    await forgeCommit(TID, "add new");

    const { sandboxDeletePaths, sandboxCheckout } = await import("../src/forge/sandbox.js");
    // delete added file
    await sandboxDeletePaths(TID, ["new.txt"]);
    expect(existsSync(join(sp, "new.txt"))).toBe(false);
    // restore from HEAD
    await sandboxCheckout(TID, "HEAD", ["new.txt"]);
    expect(readFileSync(join(sp, "new.txt"), "utf-8").trim()).toBe("new content");
  });
});

describe("withReadOnlyView", () => {
  it("checks out the ref, reports nothing when untouched, and removes the view", async () => {
    let seen = "";
    const { result, strayPaths } = await withReadOnlyView(workdir, TID, "plan", "HEAD", async (p) => {
      seen = p;
      return readFileSync(join(p, "a.txt"), "utf-8");
    });
    expect(result).toBe("hello\n");
    expect(strayPaths).toEqual([]);
    expect(seen.startsWith(join(sandboxRoot, "views"))).toBe(true);
    expect(existsSync(seen)).toBe(false);
    expect(git(workdir, "worktree", "list")).not.toContain("views");
  });

  it("reports files the callback wrote, leaves the base repo untouched, and removes the view", async () => {
    let seen = "";
    const { strayPaths } = await withReadOnlyView(workdir, TID, "review", "HEAD", async (p) => {
      seen = p;
      writeFileSync(join(p, "a.txt"), "changed\n");
      writeFileSync(join(p, "new.txt"), "x\n");
    });
    expect([...strayPaths].sort()).toEqual(["a.txt", "new.txt"]);
    expect(existsSync(seen)).toBe(false);
    expect(readFileSync(join(workdir, "a.txt"), "utf-8")).toBe("hello\n");
  });

  it("checks out a forge branch ref", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "work\n");
    await forgeCommit(TID, "work");
    const { result } = await withReadOnlyView(workdir, TID, "review", branchName(TID), async (p) => existsSync(join(p, "b.txt")));
    expect(result).toBe(true);
  });

  it("gives two views of the same ticket and stage different paths", async () => {
    const paths: string[] = [];
    await withReadOnlyView(workdir, TID, "explain", "HEAD", async (p) => { paths.push(p); });
    await withReadOnlyView(workdir, TID, "explain", "HEAD", async (p) => { paths.push(p); });
    expect(paths[0]).not.toBe(paths[1]);
  });

  it("removes the view when the callback throws", async () => {
    let seen = "";
    await expect(withReadOnlyView(workdir, TID, "plan", "HEAD", async (p) => {
      seen = p;
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(existsSync(seen)).toBe(false);
  });

  it("removing a view never follows a link the agent created to outside it", async () => {
    const outside = mkdtempSync(join(tmpdir(), "forge-outside-"));
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    try {
      await withReadOnlyView(workdir, TID, "review", "HEAD", async (p) => {
        symlinkSync(outside, join(p, "linked"), "junction");
      });
      expect(readFileSync(join(outside, "keep.txt"), "utf-8")).toBe("keep\n");
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("validateExportPath: refuses invalid or dangerous paths and accepts valid ones", () => {
    expect(() => validateExportPath("relative/path", workdir)).toThrow();
    expect(() => validateExportPath(workdir, workdir)).toThrow();
    expect(() => validateExportPath(join(workdir, "sub"), workdir)).toThrow();
    expect(() => validateExportPath(dirname(workdir), workdir)).toThrow();
    expect(() => validateExportPath(join(vibeopsHome(), ".vibeops", "x"), workdir)).toThrow();
    expect(() => validateExportPath(sandboxRoot, workdir)).toThrow();
    const fsRoot = process.platform === "win32" ? "C:\\" : "/";
    expect(() => validateExportPath(fsRoot, workdir)).toThrow();

    const outside = mkdtempSync(join(tmpdir(), "forge-export-target-"));
    try {
      const valid = validateExportPath(outside, workdir);
      expect(valid).toBe(outside);
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it.runIf(process.platform === "win32")("validateExportPath: refuses system dirs on win32", () => {
    expect(() => validateExportPath("C:\\Windows\\System32", workdir)).toThrow();
  });

  it.runIf(process.platform !== "win32")("validateExportPath: refuses system dirs on posix", () => {
    expect(() => validateExportPath("/etc/passwd", workdir)).toThrow();
  });

  it("exportOutputs: copies outputs excluding symlinks", async () => {
    const sp = await ensureSandbox(workdir, TID);
    const outDir = join(sp, ".forge", "out");
    mkdirSync(join(outDir, "a"), { recursive: true });
    writeFileSync(join(outDir, "a", "b.txt"), "output bytes\n");

    const outside = mkdtempSync(join(tmpdir(), "forge-link-src-"));
    let hasSymlink = false;
    try {
      symlinkSync(outside, join(outDir, "link"), process.platform === "win32" ? "junction" : "dir");
      hasSymlink = true;
    } catch {}

    const dest = mkdtempSync(join(tmpdir(), "forge-export-dest-"));
    try {
      const count = exportOutputs(TID, dest);
      expect(count).toBe(1);
      expect(readFileSync(join(dest, "a", "b.txt"), "utf-8")).toBe("output bytes\n");
      if (hasSymlink) {
        expect(existsSync(join(dest, "link"))).toBe(false);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(dest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("ensureSandbox: writes .forge/.gitignore and files in .forge/out leave forgeCommit returning false", async () => {
    const sp = await ensureSandbox(workdir, TID);
    expect(existsSync(join(sp, ".forge", ".gitignore"))).toBe(true);
    expect(readFileSync(join(sp, ".forge", ".gitignore"), "utf-8")).toBe("*\n");

    const outDir = join(sp, ".forge", "out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "artifact.txt"), "generated artifact\n");

    expect(await forgeCommit(TID, "should not commit .forge")).toBe(false);
  });

  it("forgeCommit leaves files under .forge/tmp out of the commit tree", async () => {
    const sp = await ensureSandbox(workdir, TID);
    mkdirSync(join(sp, ".forge", "tmp"), { recursive: true });
    writeFileSync(join(sp, ".forge", "tmp", "notes.md"), "scratch\n");
    writeFileSync(join(sp, "real.txt"), "real\n");
    expect(await forgeCommit(TID, "real")).toBe(true);
    const tree = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: sp, encoding: "utf-8" });
    expect(tree).toContain("real.txt");
    expect(tree).not.toContain(".forge/tmp");
  });

  it("copyEvidence: inside withReadOnlyView copies png, skips oversized and non-image, leaving strayPaths empty", async () => {
    const sp = await ensureSandbox(workdir, TID);
    const evDir = join(sp, ".forge", "evidence");
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "img1.png"), "png1");
    writeFileSync(join(evDir, "img2.png"), "png2");
    writeFileSync(join(evDir, "notes.txt"), "text");
    writeFileSync(join(evDir, "huge.png"), Buffer.alloc(EVIDENCE_MAX_BYTES + 1));

    const { result: evidence, strayPaths } = await withReadOnlyView(workdir, TID, "review", "HEAD", async (view) => {
      const res = copyEvidence(sp, view);
      expect(existsSync(join(view, ".forge", "evidence", "img1.png"))).toBe(true);
      expect(existsSync(join(view, ".forge", "evidence", "img2.png"))).toBe(true);
      expect(existsSync(join(view, ".forge", "evidence", "notes.txt"))).toBe(false);
      expect(existsSync(join(view, ".forge", "evidence", "huge.png"))).toBe(false);
      return res;
    });

    expect(evidence.paths).toEqual([".forge/evidence/img1.png", ".forge/evidence/img2.png"]);
    expect(evidence.skipped).toBe(1);
    expect(strayPaths).toEqual([]);
  });
});

describe("per-project deps folders", () => {
  it("resolveDepsDirs falls back on invalid values and normalizes valid values", () => {
    expect(resolveDepsDirs(null)).toEqual(DEPS_DIRS);
    expect(resolveDepsDirs("bad")).toEqual(DEPS_DIRS);
    expect(resolveDepsDirs('["../x"]')).toEqual(DEPS_DIRS);
    expect(resolveDepsDirs(JSON.stringify([tmpdir()]))).toEqual(DEPS_DIRS);
    expect(resolveDepsDirs('["site/node_modules/"]')).toEqual([join("site", "node_modules")]);
  });

  it("resolveFrontendDeps resolves correctly with fallbacks", () => {
    expect(resolveFrontendDeps(null, null)).toEqual([]);
    expect(resolveFrontendDeps(null, "true")).toEqual([join("app", "node_modules")]);
    expect(resolveFrontendDeps('["site/node_modules"]', "true")).toEqual([join("site", "node_modules")]);
    expect(resolveFrontendDeps("bad", "true")).toEqual([join("app", "node_modules")]);
  });

  it("monorepo layout links all three node_modules folders", async () => {
    mkdirSync(join(workdir, "site", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    mkdirSync(join(workdir, "mobile", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "marker\n");
    seedDeps(join(workdir, "node_modules"), 5);
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    seedDeps(join(workdir, "site", "node_modules"), 5);
    writeFileSync(join(workdir, "mobile", "node_modules", "m.txt"), "mobile-marker\n");
    seedDeps(join(workdir, "mobile", "node_modules"), 5);

    const dirs = resolveDepsDirs('["node_modules","site/node_modules","mobile/node_modules"]');
    await ensureSandbox(workdir, TID, false, dirs);

    const sbx = sandboxPath(TID);
    expect(readlinkSync(join(sbx, "node_modules"))).toBeTruthy();
    expect(readlinkSync(join(sbx, "site", "node_modules"))).toBeTruthy();
    expect(readlinkSync(join(sbx, "mobile", "node_modules"))).toBeTruthy();
  });

  it("cleanup with the setting gone keeps the base", async () => {
    mkdirSync(join(workdir, "site", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    mkdirSync(join(workdir, "mobile", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "marker\n");
    seedDeps(join(workdir, "node_modules"), 5);
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    seedDeps(join(workdir, "site", "node_modules"), 5);
    writeFileSync(join(workdir, "mobile", "node_modules", "m.txt"), "mobile-marker\n");
    seedDeps(join(workdir, "mobile", "node_modules"), 5);

    const dirs = resolveDepsDirs('["node_modules","site/node_modules","mobile/node_modules"]');
    await ensureSandbox(workdir, TID, false, dirs);

    await discardSandbox(workdir, TID);
    expect(sandboxExists(TID)).toBe(false);
    expect(existsSync(join(workdir, "site", "node_modules", "m.txt"))).toBe(true);
    expect(existsSync(join(workdir, "mobile", "node_modules", "m.txt"))).toBe(true);
  });

  it("leak caught in each configured folder", async () => {
    mkdirSync(join(workdir, "site", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    mkdirSync(join(workdir, "mobile", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "marker\n");
    seedDeps(join(workdir, "node_modules"), 5);
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    seedDeps(join(workdir, "site", "node_modules"), 5);
    writeFileSync(join(workdir, "mobile", "node_modules", "m.txt"), "mobile-marker\n");
    seedDeps(join(workdir, "mobile", "node_modules"), 5);

    const dirs = resolveDepsDirs('["node_modules","site/node_modules","mobile/node_modules"]');
    await ensureSandbox(workdir, TID, false, dirs);

    const baseline = snapshotDeps(workdir, dirs);
    const sbx = sandboxPath(TID);
    writeFileSync(join(sbx, "node_modules", "LEAK.txt"), "leak\n");
    writeFileSync(join(sbx, "site", "node_modules", "LEAK.txt"), "leak\n");
    writeFileSync(join(sbx, "mobile", "node_modules", "LEAK.txt"), "leak\n");

    const leaked = detectDepsLeak(baseline);
    expect(leaked).toHaveLength(3);
    for (const entry of leaked) {
      expect(entry).toContain("added; reverted");
    }
    expect(existsSync(join(workdir, "node_modules", "LEAK.txt"))).toBe(false);
    expect(existsSync(join(workdir, "site", "node_modules", "LEAK.txt"))).toBe(false);
    expect(existsSync(join(workdir, "mobile", "node_modules", "LEAK.txt"))).toBe(false);
  });

  it("a linked folder is no change and is never committed", async () => {
    // Not in .gitignore, so that it also shows on Windows, where git reads a link as a folder.
    mkdirSync(join(workdir, "site", "packages"), { recursive: true });
    writeFileSync(join(workdir, "site", "packages", "m.txt"), "site-marker\n");
    const sp = await ensureSandbox(workdir, TID, false, resolveDepsDirs('["node_modules","site/packages"]'));
    expect(readlinkSync(join(sp, "site", "packages"))).toBeTruthy();

    expect((await sandboxActivity(workdir, TID, true)).files).toEqual([]);
    expect(await forgeCommit(TID, "nothing")).toBe(false);
    writeFileSync(join(sp, "site", "new.txt"), "n\n");
    expect((await sandboxActivity(workdir, TID, true)).files.map((f) => f.path)).toEqual(["site/"]);
    expect(await forgeCommit(TID, "one file")).toBe(true);
    expect(git(sp, "show", "--name-only", "--format=", "HEAD").trim()).toBe("site/new.txt");
  });

  it("copy array copies configured folders while linking others", async () => {
    mkdirSync(join(workdir, "site", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    mkdirSync(join(workdir, "mobile", "node_modules"), { recursive: true });
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "marker\n");
    seedDeps(join(workdir, "node_modules"), 5);
    writeFileSync(join(workdir, "site", "node_modules", "m.txt"), "site-marker\n");
    seedDeps(join(workdir, "site", "node_modules"), 5);
    writeFileSync(join(workdir, "mobile", "node_modules", "m.txt"), "mobile-marker\n");
    seedDeps(join(workdir, "mobile", "node_modules"), 5);

    const dirs = resolveDepsDirs('["node_modules","site/node_modules","mobile/node_modules"]');
    const copy = resolveFrontendDeps('["site/node_modules"]', null);
    await ensureSandbox(workdir, TID, copy, dirs);

    const sbx = sandboxPath(TID);
    expect(() => readlinkSync(join(sbx, "site", "node_modules"))).toThrow();
    expect(readFileSync(join(sbx, "site", "node_modules", "m.txt"), "utf-8")).toBe("site-marker\n");
    expect(readlinkSync(join(sbx, "node_modules"))).toBeTruthy();
    expect(readlinkSync(join(sbx, "mobile", "node_modules"))).toBeTruthy();

    await discardSandbox(workdir, TID);
    expect(existsSync(join(workdir, "site", "node_modules", "m.txt"))).toBe(true);
  });
});



describe("operator evidence", () => {
  it("copies a file and a folder", () => {
    const srcDir = mkdtempSync(join(tmpdir(), "forge-op-src-"));
    const destDir = mkdtempSync(join(tmpdir(), "forge-op-dest-"));
    try {
      const file = join(srcDir, "x.txt");
      writeFileSync(file, "content x\n");
      const qaDir = join(srcDir, "qa");
      mkdirSync(qaDir);
      writeFileSync(join(qaDir, "a.txt"), "content a\n");
      writeFileSync(join(qaDir, "b.json"), "{}\n");
      mkdirSync(join(qaDir, "sub"));
      writeFileSync(join(qaDir, "sub", "c.md"), "# c\n");
      writeFileSync(join(qaDir, "d.png"), "fake png\n");
      writeFileSync(join(qaDir, "e.exe"), "binary\n");

      const res = stageOperatorEvidence([file, qaDir], workdir, destDir);
      expect(res.files).toEqual([
        "1-x.txt",
        "2-qa/a.txt",
        "2-qa/b.json",
        "2-qa/d.png",
        "2-qa/sub/c.md",
      ]);
      expect(res.skipped).toBe(1);
      expect(res.refused).toEqual([]);
      for (const f of res.files) {
        expect(existsSync(join(destDir, ...f.split("/")))).toBe(true);
      }
      expect(existsSync(join(destDir, "2-qa", "e.exe"))).toBe(false);
    } finally {
      rmSync(srcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(destDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("enforces file count and size caps", () => {
    const srcDir = mkdtempSync(join(tmpdir(), "forge-op-caps-"));
    const destDir = mkdtempSync(join(tmpdir(), "forge-op-caps-dest-"));
    try {
      const qaDir = join(srcDir, "caps");
      mkdirSync(qaDir);
      for (let i = 1; i <= 21; i++) {
        writeFileSync(join(qaDir, `${String(i).padStart(2, "0")}.txt`), `file ${i}\n`);
      }
      const res = stageOperatorEvidence([qaDir], workdir, destDir);
      expect(res.files.length).toBe(20);
      expect(res.skipped).toBe(1);

      const bigDir = mkdtempSync(join(tmpdir(), "forge-op-big-"));
      const bigFile = join(bigDir, "big.txt");
      writeFileSync(bigFile, Buffer.alloc(EVIDENCE_MAX_BYTES + 1));
      const destDir2 = mkdtempSync(join(tmpdir(), "forge-op-big-dest-"));
      try {
        const bigRes = stageOperatorEvidence([bigFile], workdir, destDir2);
        expect(bigRes.files).toEqual([]);
        expect(bigRes.skipped).toBe(1);
      } finally {
        rmSync(bigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        rmSync(destDir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    } finally {
      rmSync(srcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(destDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("refuses relative, missing, .vibeops, workdir and system paths", () => {
    const destDir = mkdtempSync(join(tmpdir(), "forge-op-refuse-dest-"));
    const workdirFile = join(tmpdir(), "forge-op-workdir-" + Date.now(), "a.txt");
    mkdirSync(dirname(workdirFile), { recursive: true });
    writeFileSync(workdirFile, "workdir test");
    try {
      const sysPath = process.platform === "win32"
        ? (process.env.SystemRoot ?? "C:\\Windows")
        : "/etc/hosts";

      const paths = [
        "qa/x.txt",
        join(tmpdir(), "nonexistent-" + Date.now(), "x.txt"),
        join(vibeopsHome(), ".vibeops", "config.json"),
        workdirFile,
        sysPath,
      ];

      const res = stageOperatorEvidence(paths, dirname(workdirFile), destDir);
      expect(res.files).toEqual([]);
      expect(res.refused.length).toBe(5);
      expect(res.refused[0]).toContain("qa/x.txt: must be an absolute path");
      expect(res.refused[1]).toContain("not found");
      expect(res.refused[2]).toMatch(/inside ~\/\.vibeops|not found/);
      expect(res.refused[3]).toContain("overlaps forbidden root");
      expect(res.refused[4]).toContain("overlaps forbidden root");
      expect(existsSync(destDir)).toBe(true);
      expect(readdirSync(destDir)).toEqual([]);
    } finally {
      rmSync(destDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(dirname(workdirFile), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("skips symlinked folder entry pointing outside", () => {
    const outside = mkdtempSync(join(tmpdir(), "forge-op-out-"));
    const qaDir = mkdtempSync(join(tmpdir(), "forge-op-qa-"));
    const destDir = mkdtempSync(join(tmpdir(), "forge-op-dest-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "outside\n");
      symlinkSync(outside, join(qaDir, "linked"), "junction");
      const res = stageOperatorEvidence([qaDir], workdir, destDir);
      expect(res.files).toEqual([]);
      expect(existsSync(join(destDir, "1-forge-op-qa", "linked", "secret.txt"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(qaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(destDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("mirrorOperatorEvidence inside withReadOnlyView leaves strayPaths clean", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "forge-op-mirror-src-"));
    const stagedDest = mkdtempSync(join(tmpdir(), "forge-op-mirror-staged-"));
    try {
      const file = join(srcDir, "doc.md");
      writeFileSync(file, "# Document\n");
      const staged = stageOperatorEvidence([file], workdir, stagedDest);
      expect(staged.files).toEqual(["1-doc.md"]);

      const { result, strayPaths } = await withReadOnlyView(workdir, TID, "plan", "HEAD", async (view) => {
        const mirrored = mirrorOperatorEvidence(stagedDest, view, staged.files);
        for (const f of mirrored) {
          expect(existsSync(join(view, f))).toBe(true);
        }
        return mirrored;
      });

      expect(result).toEqual([`${OPERATOR_EVIDENCE_DIR}/1-doc.md`]);
      expect(strayPaths).toEqual([]);
    } finally {
      rmSync(srcDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      rmSync(stagedDest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});

describe("sandbox disk space guard", () => {
  const MB = 1024 * 1024;
  const realRead = diskSpaceReader.read;

  afterEach(() => {
    diskSpaceReader.read = realRead;
  });

  it("refuses a new sandbox when the volume is low", async () => {
    diskSpaceReader.read = () => ({ freeBytes: 100 * MB, totalBytes: 1000 * MB });
    await expect(ensureSandbox(workdir, TID, false, undefined, 2048 * MB)).rejects.toThrow(DiskFullError);
    await expect(ensureSandbox(workdir, TID, false, undefined, 2048 * MB)).rejects.toThrow(/disk full: 100 MB free on .*need 2048 MB/);
    expect(existsSync(sandboxPath(TID))).toBe(false);
    expect(git(workdir, "worktree", "list")).not.toContain(TID);
  });

  it("creates the sandbox when space is plentiful", async () => {
    diskSpaceReader.read = () => ({ freeBytes: 100_000 * MB, totalBytes: 200_000 * MB });
    const path = await ensureSandbox(workdir, TID, false, undefined, 2048 * MB);
    expect(path).toBe(sandboxPath(TID));
    expect(existsSync(sandboxPath(TID))).toBe(true);
  });

  it("reuses an existing tree even when low", async () => {
    await ensureSandbox(workdir, TID);
    diskSpaceReader.read = () => ({ freeBytes: 100 * MB, totalBytes: 1000 * MB });
    const path = await ensureSandbox(workdir, TID, false, undefined, 2048 * MB);
    expect(path).toBe(sandboxPath(TID));
  });
});

describe("syncSandboxWithBase", () => {
  it("reports a conflict with the file after a parallel ticket is promoted, touching nothing", async () => {
    const spA = await ensureSandbox(workdir, TID);
    const spB = await ensureSandbox(workdir, TID2);
    writeFileSync(join(spA, "a.txt"), "ticket A\n");
    await forgeCommit(TID, "A");
    writeFileSync(join(spB, "a.txt"), "ticket B\n");
    await forgeCommit(TID2, "B");
    await promoteSandbox(workdir, TID, "A");
    const headB = git(workdir, "rev-parse", branchName(TID2)).trim();
    const res = await syncSandboxWithBase(workdir, TID2);
    expect(res).toEqual({ state: "conflict", files: ["a.txt"], base: git(workdir, "rev-parse", "HEAD").trim() });
    expect(git(workdir, "rev-parse", branchName(TID2)).trim()).toBe(headB);
    // The linked node_modules is a symlink on POSIX, which "node_modules/" in .gitignore does not match.
    expect(git(spB, "status", "--porcelain", "--", ".", ":(exclude)node_modules").trim()).toBe("");
    expect(git(workdir, "status", "--porcelain").trim()).toBe("");
  });

  it("keepConflict leaves markers and MERGE_HEAD; committing concludes the merge", async () => {
    const spA = await ensureSandbox(workdir, TID);
    const spB = await ensureSandbox(workdir, TID2);
    writeFileSync(join(spA, "a.txt"), "ticket A\n");
    await forgeCommit(TID, "A");
    writeFileSync(join(spB, "a.txt"), "ticket B\n");
    await forgeCommit(TID2, "B");
    await promoteSandbox(workdir, TID, "A");
    expect((await syncSandboxWithBase(workdir, TID2, true)).state).toBe("conflict");
    expect(readFileSync(join(spB, "a.txt"), "utf-8")).toContain("<<<<<<<");
    expect(git(spB, "rev-parse", "-q", "--verify", "MERGE_HEAD").trim()).toBeTruthy();
    writeFileSync(join(spB, "a.txt"), "ticket A and B\n");
    expect(await forgeCommit(TID2, "resolve")).toBe(true);
    expect(git(workdir, "merge-base", "HEAD", branchName(TID2)).trim()).toBe(git(workdir, "rev-parse", "HEAD").trim());
  });

  it("merges a non-conflicting base commit, moves the merge-base, then reports current", async () => {
    const sp = await ensureSandbox(workdir, TID);
    writeFileSync(join(sp, "b.txt"), "b\n");
    await forgeCommit(TID, "b");
    writeFileSync(join(workdir, "c.txt"), "c\n");
    git(workdir, "add", "c.txt");
    git(workdir, "commit", "-m", "base moves");
    const base = git(workdir, "rev-parse", "HEAD").trim();
    expect(await syncSandboxWithBase(workdir, TID)).toEqual({ state: "merged", base });
    expect(git(workdir, "merge-base", "HEAD", branchName(TID)).trim()).toBe(base);
    expect(existsSync(join(sp, "c.txt"))).toBe(true);
    expect(git(workdir, "status", "--porcelain").trim()).toBe("");
    expect((await syncSandboxWithBase(workdir, TID)).state).toBe("current");
  });
});

describe("withReadOnlyView deps", () => {
  it("links deps entries into the view, removes the link cleanly, keeps base intact, and leaves strayPaths empty", async () => {
    const appModules = join(workdir, "app", "node_modules");
    mkdirSync(appModules, { recursive: true });
    writeFileSync(join(appModules, "pkg.txt"), "installed\n");

    let seenPath = "";
    const { result, strayPaths } = await withReadOnlyView(
      workdir,
      TID,
      "review",
      "HEAD",
      async (view) => {
        seenPath = view;
        return {
          root: readFileSync(join(view, "node_modules", "marker.txt"), "utf-8"),
          app: readFileSync(join(view, "app", "node_modules", "pkg.txt"), "utf-8"),
        };
      },
      ["node_modules", join("app", "node_modules"), "missing_deps"],
    );

    expect(result.root).toBe(readFileSync(join(workdir, "node_modules", "marker.txt"), "utf-8"));
    expect(result.app).toBe("installed\n");
    expect(strayPaths).toEqual([]);
    expect(existsSync(seenPath)).toBe(false);
    expect(existsSync(join(workdir, "node_modules", "marker.txt"))).toBe(true);
    expect(existsSync(join(appModules, "pkg.txt"))).toBe(true);
  });

  it("viewDepsDirs returns defaults with no settings and honours project forge.depsDirs", async () => {
    const plain = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const custom = "ffffffff-1111-2222-3333-444444444444";
    expect(await viewDepsDirs(plain)).toEqual(DEPS_DIRS);
    await setSetting(`forge.depsDirs.${custom}`, JSON.stringify(["node_modules", "web/node_modules"]));
    expect(await viewDepsDirs(custom)).toEqual(["node_modules", join("web", "node_modules")]);
  });
});

describe("gitRaw and dirtyCommit", () => {
  it("gitRaw returns raw binary stdout without corrupting bytes", async () => {
    const raw = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x80, 0x0a]);
    writeFileSync(join(workdir, "raw.bin"), raw);
    git(workdir, "add", "raw.bin");
    git(workdir, "commit", "-m", "add raw");
    const res = await gitRaw(workdir, ["show", "HEAD:raw.bin"]);
    expect(res.code).toBe(0);
    expect(res.out.equals(raw)).toBe(true);
  });

  it("dirtyCommit creates a commit from uncommitted work without altering the index and skips files over 5 MB", async () => {
    expect(await dirtyCommit(workdir)).toBeNull();
    expect(await dirtyTree(workdir, true)).toBe("");

    writeFileSync(join(workdir, "a.txt"), "changed\n");
    writeFileSync(join(workdir, "extra.txt"), "extra\n");
    writeFileSync(join(workdir, "huge.bin"), Buffer.alloc(5 * 1024 * 1024 + 1, 0x58));
    const idxBefore = readFileSync(join(workdir, ".git", "index"));

    const res = await dirtyCommit(workdir);
    expect(res).not.toBeNull();
    expect(res?.commit).toBeTruthy();
    expect(res?.skipped).toEqual(["huge.bin"]);
    expect(readFileSync(join(workdir, ".git", "index")).equals(idxBefore)).toBe(true);
    expect(await dirtyTree(workdir, true)).toBe(res?.tree);
  });
});
