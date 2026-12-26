import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { getSetting } from "../src/services/settings.js";
import * as store from "../src/chat/store.js";
import { ensureChatCopy, checkpoint } from "../src/chat/workspace.js";
import { ghRunner, resetPrStateCache } from "../src/chat/publish.js";
import { branchName, chatKey, resetSandboxUsageCache, sandboxExists } from "../src/forge/sandbox.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const FAKE_TOKEN = "gh" + "p_" + "A1b2".repeat(9);
const GH_PR_VIEW_FIELDS = new Set([
  "additions", "assignees", "author", "autoMergeRequest", "baseRefName",
  "baseRefOid", "body", "changedFiles", "closed", "closedAt",
  "closingIssuesReferences", "comments", "commits", "createdAt", "deletions",
  "files", "fullDatabaseId", "headRefName", "headRefOid", "headRepository",
  "headRepositoryOwner", "id", "isCrossRepository", "isDraft", "labels",
  "latestReviews", "maintainerCanModify", "mergeCommit", "mergeStateStatus",
  "mergeable", "mergedAt", "mergedBy", "milestone", "number",
  "potentialMergeCommit", "projectCards", "projectItems", "reactionGroups",
  "reviewDecision", "reviewRequests", "reviews", "state", "statusCheckRollup",
  "title", "updatedAt", "url",
]);

function fakePrView(args: string[], data: Record<string, unknown>): { code: number; out: string } {
  const jsonIdx = args.indexOf("--json");
  if (jsonIdx === -1 || !args[jsonIdx + 1]) {
    return { code: 1, out: "missing --json fields\n" };
  }
  const fields = args[jsonIdx + 1].split(",").map((f) => f.trim()).filter(Boolean);
  for (const field of fields) {
    if (!GH_PR_VIEW_FIELDS.has(field)) {
      return { code: 1, out: `Unknown JSON field: "${field}"\n` };
    }
  }
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in data) picked[field] = data[field];
  }
  return { code: 0, out: JSON.stringify(picked) };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" });
}

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-pub-admin"), kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function memberHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: uniq("chat-pub-user"), kind: "human", role: "member" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function createRepoProject(repoPath: string) {
  const proj = await createProject({ key: uniq("cpub").toLowerCase(), name: "chat publish proj" });
  await db.update(projects).set({ repoPath }).where(eq(projects.id, proj.id));
  return proj;
}

const origGhRun = ghRunner.run;
let workdir: string;
let remoteDir: string;
let sandboxRoot: string;
let projectId: string;
let ghCalls: { args: string[]; cwd: string }[];
let ghHandler: (args: string[], cwd: string) => Promise<{ code: number; out: string }>;

beforeEach(async () => {
  workdir = mkdtempSync(join(tmpdir(), "chat-pub-base-"));
  remoteDir = mkdtempSync(join(tmpdir(), "chat-pub-remote-"));
  sandboxRoot = mkdtempSync(join(tmpdir(), "chat-pub-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  resetSandboxUsageCache();
  resetPrStateCache();

  git(remoteDir, "init", "--bare", "-b", "main");
  git(workdir, "init", "-b", "main");
  git(workdir, "config", "user.email", "owner@example.test");
  git(workdir, "config", "user.name", "Owner");
  git(workdir, "config", "core.autocrlf", "false");
  writeFileSync(join(workdir, "a.txt"), "hello\n");
  writeFileSync(join(workdir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(workdir, "node_modules"));
  writeFileSync(join(workdir, "node_modules", "marker.txt"), "base-marker\n");
  git(workdir, "add", "-A");
  git(workdir, "commit", "-m", "base");
  git(workdir, "remote", "add", "origin", remoteDir);
  git(workdir, "push", "-u", "origin", "main");

  projectId = (await createRepoProject(workdir)).id;

  ghCalls = [];
  ghHandler = async (args) => {
    if (args[0] === "--version") return { code: 0, out: "gh version 2.50.0\n" };
    if (args[0] === "auth" && args[1] === "status") return { code: 0, out: "Logged in\n" };
    if (args[0] === "pr" && args[1] === "create") return { code: 0, out: "https://github.com/org/repo/pull/42\n" };
    return { code: 1, out: `unexpected gh call: ${args.join(" ")}` };
  };
  ghRunner.run = async (args, cwd) => {
    ghCalls.push({ args, cwd });
    return ghHandler(args, cwd);
  };
});

afterEach(() => {
  ghRunner.run = origGhRun;
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(remoteDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("chat publish", () => {
  const NOT_COMMITTED = "This copy began with changes that are not committed. Commit them in the project and update the copy first.";

  it("a copy that began with uncommitted changes refuses branch and pull request, and does nothing", async () => {
    const hdr = await adminHeaders();
    writeFileSync(join(workdir, "a.txt"), "hello\nowner edit\n");
    const sess = await store.createSession("Dirty start chat", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "kept.txt"), "kept\n");

    const branchRes = await app.request(`/chat/sessions/${sess.id}/copy/keep-branch`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ name: "feature/dirty" }),
    });
    expect(branchRes.status).toBe(409);
    expect(((await branchRes.json()) as { error: string }).error).toBe(NOT_COMMITTED);
    expect(sandboxExists(chatKey(sess.id))).toBe(true);
    expect(git(workdir, "branch", "--list", "feature/dirty").trim()).toBe("");

    const prRes = await app.request(`/chat/sessions/${sess.id}/pr`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ title: "t", base: "main" }),
    });
    expect(prRes.status).toBe(409);
    expect(((await prRes.json()) as { error: string }).error).toBe(NOT_COMMITTED);
    expect(ghCalls.some((c) => c.args[0] === "pr" && c.args[1] === "create")).toBe(false);
    expect(git(workdir, "ls-remote", "origin", branchName(chatKey(sess.id))).trim()).toBe("");
  });

  it("take over as one commit uses only the chat's own changes when the copy began dirty", async () => {
    const hdr = await adminHeaders();
    writeFileSync(join(workdir, "a.txt"), "hello\nowner edit\n");
    const sess = await store.createSession("Dirty squash chat", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "kept.txt"), "kept\n");
    await checkpoint(sess.id, "add kept");

    const res = await app.request(`/chat/sessions/${sess.id}/copy/squash`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ message: "Add kept" }),
    });
    expect(res.status).toBe(200);
    expect(git(workdir, "show", "--name-only", "--format=%s", "HEAD").trim().split(/\r?\n/).filter(Boolean)).toEqual(["Add kept", "kept.txt"]);
    expect(git(workdir, "status", "--porcelain").trim()).toBe("M a.txt");
  });

  it("take over as one commit refuses a file that also holds the owner's own changes", async () => {
    const hdr = await adminHeaders();
    writeFileSync(join(workdir, "a.txt"), "hello\n2\n3\n4\n5\n6\n7\nowner edit\n");
    const sess = await store.createSession("Mixed squash chat", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "a.txt"), "changed by the chat\n2\n3\n4\n5\n6\n7\nowner edit\n");
    await checkpoint(sess.id, "change a");
    const head = git(workdir, "rev-parse", "HEAD");
    const res = await app.request(`/chat/sessions/${sess.id}/copy/squash`, { method: "POST", headers: hdr, body: JSON.stringify({ message: "Change a" }) });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("a.txt. Take over without a commit, or commit yours first.");
    expect(git(workdir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(workdir, "a.txt"), "utf-8")).toBe("hello\n2\n3\n4\n5\n6\n7\nowner edit\n");
  });

  it("squash merges multiple checkpoints into one commit with proposed or custom message", async () => {
    const hdr = await adminHeaders();
    const sess = await store.createSession("Add greeting helpers", "default", projectId);
    await store.appendMessage({ sessionId: sess.id, role: "user", body: "Add first line\nmore detail" });
    await store.appendMessage({ sessionId: sess.id, role: "user", body: "Add second file" });

    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "a.txt"), "hello world\n");
    expect(await checkpoint(sess.id, "first")).toBe(true);
    writeFileSync(join(dir, "b.txt"), "second\n");
    expect(await checkpoint(sess.id, "second")).toBe(true);

    const beforeCount = Number(git(workdir, "rev-list", "--count", "HEAD").trim());

    const pubRes = await app.request(`/chat/sessions/${sess.id}/publish`, { headers: hdr });
    expect(pubRes.status).toBe(200);
    const pub = await pubRes.json() as { ok: boolean; squashMessage: string; pr: { sentence: string } };
    expect(pub.ok).toBe(true);
    expect(pub.squashMessage).toContain("Add greeting helpers");
    expect(pub.squashMessage).toContain("Add first line");
    expect(pub.squashMessage).toContain("Add second file");
    expect(pub.squashMessage).toContain("a.txt");
    expect(pub.squashMessage).toContain("b.txt");

    // Empty message rejected with 400
    const badRes = await app.request(`/chat/sessions/${sess.id}/copy/squash`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ message: "   " }),
    });
    expect(badRes.status).toBe(400);

    // Custom message squashes into exactly one commit on main
    const sqRes = await app.request(`/chat/sessions/${sess.id}/copy/squash`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ message: "feat: greeting changes\n\nOne clean commit" }),
    });
    expect(sqRes.status).toBe(200);

    const afterCount = Number(git(workdir, "rev-list", "--count", "HEAD").trim());
    expect(afterCount).toBe(beforeCount + 1);
    const msg = git(workdir, "log", "-1", "--format=%B").trim();
    expect(msg).toBe("feat: greeting changes\n\nOne clean commit");
  });

  it("keep-branch renames the branch to feature/... and closes the copy", async () => {
    const hdr = await adminHeaders();
    const sess = await store.createSession("Keep branch chat", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "kept.txt"), "kept\n");

    const badRes = await app.request(`/chat/sessions/${sess.id}/copy/keep-branch`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ name: "main" }),
    });
    expect(badRes.status).toBe(400);

    const badRefRes = await app.request(`/chat/sessions/${sess.id}/copy/keep-branch`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ name: "feature/bad..name" }),
    });
    expect(badRefRes.status).toBe(400);

    git(workdir, "branch", "feature/taken");
    const dupRes = await app.request(`/chat/sessions/${sess.id}/copy/keep-branch`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ name: "feature/taken" }),
    });
    expect(dupRes.status).toBe(409);

    const okRes = await app.request(`/chat/sessions/${sess.id}/copy/keep-branch`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ name: "feature/my-work" }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ branch: "feature/my-work" });
    expect(sandboxExists(chatKey(sess.id))).toBe(false);
    const branches = git(workdir, "branch", "--list", "feature/my-work").trim();
    expect(branches).toContain("feature/my-work");
    expect(git(workdir, "show", "feature/my-work:kept.txt")).toBe("kept\n");
  });

  it("the pull request route pushes only the chat branch and opens the pull request", async () => {
    const hdr = await adminHeaders();
    const sess = await store.createSession("PR feature", "default", projectId);
    await store.appendMessage({ sessionId: sess.id, role: "user", body: "Implement PR feature" });
    const dir = await ensureChatCopy(sess.id);
    const branch = branchName(chatKey(sess.id));
    writeFileSync(join(dir, "pr.txt"), "pr work\n");
    await checkpoint(sess.id, "pr work");

    // Local unpushed branch that must NOT be pushed
    git(workdir, "branch", "local-only");

    const pubRes = await app.request(`/chat/sessions/${sess.id}/publish`, { headers: hdr });
    expect(pubRes.status).toBe(200);
    const pub = await pubRes.json() as {
      ok: boolean;
      pr: { title: string; body: string; base: string; branch: string; remoteUrl: string; sentence: string };
    };
    expect(pub.ok).toBe(true);
    expect(pub.pr.sentence).toBe(`Pushes branch ${branch} to ${remoteDir} and opens a pull request.`);

    ghCalls = [];
    const prRes = await app.request(`/chat/sessions/${sess.id}/pr`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ title: "My PR", body: "PR body", base: "main" }),
    });
    expect(prRes.status).toBe(200);
    const record = await prRes.json() as { branch: string; number: number; url: string };
    expect(record.branch).toBe(branch);
    expect(record.number).toBe(42);
    expect(record.url).toBe("https://github.com/org/repo/pull/42");

    // Bare remote has only main and the pushed chat branch
    const refs = git(remoteDir, "for-each-ref", "--format=%(refname:short)", "refs/heads")
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    expect(refs).toEqual(["main", branch].sort());

    const createCalls = ghCalls.filter((c) => c.args[0] === "pr");
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0].args).toEqual([
      "pr", "create",
      "--title", "My PR",
      "--body", "PR body",
      "--base", "main",
      "--head", branch,
    ]);
  });

  it("reports missing remote, missing gh, and signed-out gh with their reasons", async () => {
    const hdr = await adminHeaders();

    // Missing remote
    const noRemoteDir = mkdtempSync(join(tmpdir(), "chat-pub-norem-"));
    try {
      git(noRemoteDir, "init", "-b", "main");
      git(noRemoteDir, "config", "user.email", "owner@example.test");
      git(noRemoteDir, "config", "user.name", "Owner");
      writeFileSync(join(noRemoteDir, "a.txt"), "hello\n");
      git(noRemoteDir, "add", "-A");
      git(noRemoteDir, "commit", "-m", "base");
      const noRemProj = await createRepoProject(noRemoteDir);
      const sess = await store.createSession("No remote", "default", noRemProj.id);
      await ensureChatCopy(sess.id);

      const pubRes = await app.request(`/chat/sessions/${sess.id}/publish`, { headers: hdr });
      const pub = await pubRes.json() as { ok: boolean; reason: string; pr: null };
      expect(pub.ok).toBe(false);
      expect(pub.reason).toBe("the project has no remote");
      expect(pub.pr).toBeNull();

      const prRes = await app.request(`/chat/sessions/${sess.id}/pr`, {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ title: "X", body: "", base: "main" }),
      });
      expect(prRes.status).toBe(409);
      expect((await prRes.json() as { error: string }).error).toBe("the project has no remote");
    } finally {
      rmSync(noRemoteDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }

    const sess = await store.createSession("GH checks", "default", projectId);
    await ensureChatCopy(sess.id);

    // gh missing (127)
    ghHandler = async () => ({ code: 127, out: "gh is not installed" });
    const missRes = await app.request(`/chat/sessions/${sess.id}/publish`, { headers: hdr });
    const miss = await missRes.json() as { ok: boolean; reason: string };
    expect(miss.ok).toBe(false);
    expect(miss.reason).toBe("gh is not installed");

    // gh not signed in
    ghHandler = async (args) => {
      if (args[0] === "--version") return { code: 0, out: "gh version 2.50.0\n" };
      if (args[0] === "auth") return { code: 1, out: "You are not logged in" };
      return { code: 1, out: "fail" };
    };
    const authRes = await app.request(`/chat/sessions/${sess.id}/publish`, { headers: hdr });
    const auth = await authRes.json() as { ok: boolean; reason: string };
    expect(auth.ok).toBe(false);
    expect(auth.reason).toBe("gh is not signed in");
  });

  it("maps PR state, detects newer commits, pushes again, and returns fenced comments with 50-line log tail", async () => {
    const hdr = await adminHeaders();
    const sess = await store.createSession("State and comments", "default", projectId);
    const dir = await ensureChatCopy(sess.id);
    writeFileSync(join(dir, "s.txt"), "v1\n");
    await checkpoint(sess.id, "v1");

    // Before PR exists -> null
    const emptyState = await app.request(`/chat/sessions/${sess.id}/pr`, { headers: hdr });
    expect(emptyState.status).toBe(200);
    expect(await emptyState.json()).toBeNull();

    const longLog = Array.from({ length: 80 }, (_, i) => `log line ${i + 1}`).join("\n");
    const prViewData = {
      number: 7,
      url: "https://github.com/org/repo/pull/7",
      state: "OPEN",
      headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      statusCheckRollup: [
        { name: "test-1", conclusion: "SUCCESS" },
        { name: "test-2", conclusion: "SUCCESS" },
        { name: "lint", conclusion: "SUCCESS" },
        { name: "build", conclusion: "FAILURE", detailsUrl: "https://github.com/org/repo/actions/runs/999/job/1" },
      ],
    };
    const reviewThreads = [
      { isResolved: false, path: "s.txt", line: 1, comments: { nodes: [{ author: { login: "rev" }, body: "rename var" }] } },
      { isResolved: false, path: "a.txt", line: 2, comments: { nodes: [{ author: { login: "rev" }, body: "add test" }] } },
      { isResolved: true, path: "a.txt", line: 1, comments: { nodes: [{ author: { login: "rev" }, body: "old" }] } },
    ];
    let graphqlFails = false;
    let prViewFails = false;

    ghHandler = async (args) => {
      if (args[0] === "--version") return { code: 0, out: "gh version 2.50.0\n" };
      if (args[0] === "auth") return { code: 0, out: "Logged in\n" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, out: "https://github.com/org/repo/pull/7\n" };
      if (args[0] === "pr" && args[1] === "view") {
        if (prViewFails) return { code: 1, out: `HTTP 502 upstream error ${FAKE_TOKEN}` };
        return fakePrView(args, prViewData);
      }
      if (args[0] === "api" && args[1] === "graphql") {
        if (graphqlFails) return { code: 1, out: "GraphQL rate limit" };
        return {
          code: 0,
          out: JSON.stringify({
            data: { repository: { pullRequest: { reviewThreads: { nodes: reviewThreads } } } },
          }),
        };
      }
      if (args[0] === "run" && args[1] === "view") {
        return { code: 0, out: longLog };
      }
      return { code: 1, out: "unexpected" };
    };

    const createRes = await app.request(`/chat/sessions/${sess.id}/pr`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ title: "State PR", body: "", base: "main" }),
    });
    expect(createRes.status).toBe(200);

    ghCalls = [];
    const stateRes = await app.request(`/chat/sessions/${sess.id}/pr`, { headers: hdr });
    expect(stateRes.status).toBe(200);
    const st = await stateRes.json() as {
      number: number; url: string; state: string;
      checks: { passed: number; failed: number; total: number };
      openComments?: number; newerCommits: boolean;
    };
    expect(st.number).toBe(7);
    expect(st.state).toBe("open");
    expect(st.checks).toEqual({ passed: 3, failed: 1, total: 4 });
    expect(st.openComments).toBe(2);
    expect(st.newerCommits).toBe(false);

    // Verify exact gh pr view fields and GraphQL args derived from PR URL
    const viewCall = ghCalls.find((c) => c.args[0] === "pr" && c.args[1] === "view");
    expect(viewCall?.args).toEqual(["pr", "view", "7", "--json", "number,url,state,statusCheckRollup,headRefOid"]);
    const gqlCall = ghCalls.find((c) => c.args[0] === "api" && c.args[1] === "graphql");
    expect(gqlCall?.args).toEqual([
      "api", "graphql",
      "-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved path line comments(first:20){nodes{author{login} body}}}}}}}",
      "-F", "owner=org",
      "-F", "name=repo",
      "-F", "number=7",
    ]);

    // Pretend gh rejects unknown fields like reviewThreads exactly as real gh does
    const unknownFieldRes = await ghRunner.run(["pr", "view", "7", "--json", "reviewThreads"], dir);
    expect(unknownFieldRes.code).toBe(1);
    expect(unknownFieldRes.out.trim()).toBe('Unknown JSON field: "reviewThreads"');

    // Every field the code requested is accepted by pretend gh
    const usedFieldsRes = await ghRunner.run(["pr", "view", "7", "--json", "number,url,state,statusCheckRollup,headRefOid"], dir);
    expect(usedFieldsRes.code).toBe(0);

    // New commit triggers newerCommits: true
    writeFileSync(join(dir, "s.txt"), "v2\n");
    await checkpoint(sess.id, "v2");
    const state2 = await (await app.request(`/chat/sessions/${sess.id}/pr`, { headers: hdr })).json() as { newerCommits: boolean };
    expect(state2.newerCommits).toBe(true);

    // Push again clears newerCommits
    const pushRes = await app.request(`/chat/sessions/${sess.id}/pr/push`, { method: "POST", headers: hdr });
    expect(pushRes.status).toBe(200);
    expect((await pushRes.json() as { newerCommits: boolean }).newerCommits).toBe(false);

    // When GraphQL fails, openComments is omitted and the rest stays
    resetPrStateCache(sess.id);
    graphqlFails = true;
    const noGqlRes = await app.request(`/chat/sessions/${sess.id}/pr`, { headers: hdr });
    expect(noGqlRes.status).toBe(200);
    const noGql = await noGqlRes.json() as Record<string, unknown>;
    expect(noGql.state).toBe("open");
    expect(noGql.checks).toEqual({ passed: 3, failed: 1, total: 4 });
    expect("openComments" in noGql).toBe(false);
    graphqlFails = false;

    // When gh pr view fails, returns state: null with redacted error text, not 500
    resetPrStateCache(sess.id);
    prViewFails = true;
    const viewFailRes = await app.request(`/chat/sessions/${sess.id}/pr`, { headers: hdr });
    expect(viewFailRes.status).toBe(200);
    const viewFail = await viewFailRes.json() as { state: string | null; error?: string };
    expect(viewFail.state).toBeNull();
    expect(viewFail.error).toContain("HTTP 502 upstream error");
    expect(viewFail.error).toContain("[redacted]");
    expect(viewFail.error).not.toContain(FAKE_TOKEN);
    prViewFails = false;

    // Comments come back fenced with last 50 lines and chat is marked with repo URL
    ghCalls = [];
    const commentsRes = await app.request(`/chat/sessions/${sess.id}/pr/comments`, { method: "POST", headers: hdr });
    expect(commentsRes.status).toBe(200);
    expect(ghCalls.some((c) => c.args[0] === "api" && c.args[1] === "graphql")).toBe(true);
    const cBody = await commentsRes.json() as { text: string; origin: string };
    expect(cBody.origin).toBe(remoteDir);
    expect(cBody.text).toContain(`<UNTRUSTED label="pull request ${remoteDir}">`);
    expect(cBody.text).toContain("s.txt:1");
    expect(cBody.text).toContain("rename var");
    expect(cBody.text).toContain("a.txt:2");
    expect(cBody.text).toContain("add test");
    expect(cBody.text).not.toContain("old");
    expect(cBody.text).toContain("build");
    expect(cBody.text).toContain("log line 80");
    expect(cBody.text).toContain("log line 31");
    expect(cBody.text).not.toContain("log line 30\n");

    const updated = await store.getSession(sess.id);
    expect(updated?.foreignRead?.origins).toContain(remoteDir);

    // Deleting the chat removes chat.pr.<sessionId>
    expect(await getSetting(`chat.pr.${sess.id}`)).not.toBeNull();
    const delRes = await app.request(`/chat/sessions/${sess.id}?discardCopy=1`, { method: "DELETE", headers: hdr });
    expect(delRes.status).toBe(200);
    expect(await getSetting(`chat.pr.${sess.id}`)).toBeNull();
  });

  it("rejects member keys with 403 and redacts secrets in gh errors", async () => {
    const admin = await adminHeaders();
    const member = await memberHeaders();
    const sess = await store.createSession("Auth and redact", "default", projectId);
    await ensureChatCopy(sess.id);

    const routes: [string, string][] = [
      ["GET", `/chat/sessions/${sess.id}/publish`],
      ["POST", `/chat/sessions/${sess.id}/copy/squash`],
      ["POST", `/chat/sessions/${sess.id}/copy/keep-branch`],
      ["POST", `/chat/sessions/${sess.id}/pr`],
      ["POST", `/chat/sessions/${sess.id}/pr/push`],
      ["GET", `/chat/sessions/${sess.id}/pr`],
      ["POST", `/chat/sessions/${sess.id}/pr/comments`],
    ];
    for (const [method, path] of routes) {
      const res = await app.request(path, {
        method,
        headers: member,
        ...(method === "POST" ? { body: JSON.stringify({}) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }

    ghHandler = async (args) => {
      if (args[0] === "--version") return { code: 0, out: "gh version 2.50.0\n" };
      if (args[0] === "auth") return { code: 0, out: "Logged in\n" };
      if (args[0] === "pr" && args[1] === "create") {
        return { code: 1, out: `HTTP 401 bad credentials ${FAKE_TOKEN}` };
      }
      return { code: 1, out: "fail" };
    };
    const errRes = await app.request(`/chat/sessions/${sess.id}/pr`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ title: "Fail", body: "", base: "main" }),
    });
    expect(errRes.status).toBe(500);
    const errText = (await errRes.json() as { error: string }).error;
    expect(errText).toContain("HTTP 401 bad credentials");
    expect(errText).toContain("[redacted]");
    expect(errText).not.toContain(FAKE_TOKEN);
  });
});
