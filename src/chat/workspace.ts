import { existsSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as store from "./store.js";
import { stopSessionPrograms } from "./program.js";
import { projectWorkdir } from "../services/projects.js";
import { ConflictError, ValidationError } from "../services/errors.js";
import { restoreAgyHook } from "../forge/agy-hook.js";
import { redactSecrets } from "../forge/redact.js";
import {
  COMMIT_EXCLUDES,
  branchName,
  chatKey,
  commitAll,
  currentBranch,
  discardSandbox,
  ensureSandbox,
  git,
  hasCommitsToPromote,
  keepSandboxBranch,
  linkDeps,
  must,
  promoteSandbox,
  sandboxActivity,
  sandboxBaseBranch,
  sandboxBaseCommit,
  sandboxExists,
  sandboxPath,
  sandboxSizeBytes,
  sandboxWorkingDiff,
  squashSandbox,
  syncSandboxWithBase,
  type SandboxActivityFile,
} from "../forge/sandbox.js";

export type ChatCopyState =
  | { exists: false }
  | {
      exists: true;
      branch: string;
      base: string | null;
      files: SandboxActivityFile[];
      additions: number;
      deletions: number;
      commits: number;
      checkpoints: string[];
    };

const CHAT_COMMIT_PREFIX = "chat: ";
const CHECKPOINT_GIT_ARGS = ["-c", `core.hooksPath=${devNull}`, "-c", "commit.gpgsign=false"];

async function copyContext(sessionId: string) {
  const session = await store.getSession(sessionId);
  if (!session) throw new ConflictError("session not found");
  if (!session.projectId) throw new ConflictError("this chat has no project; pick a project first");
  const workdir = await projectWorkdir(session.projectId);
  if (!workdir) throw new ConflictError("the project has no folder");
  if (!existsSync(join(workdir, ".git"))) {
    throw new ConflictError("the project folder is not a git repository; initialize git first");
  }
  const base = await currentBranch(workdir);
  if (!base) throw new ConflictError("the project is on a detached HEAD");
  return { session, workdir, key: chatKey(sessionId), base };
}

async function hasUncommittedChanges(path: string): Promise<boolean> {
  const { out } = await git(
    path,
    "status",
    "--porcelain",
    "--",
    ".",
    ...COMMIT_EXCLUDES.map((d) => `:(exclude)${d}`),
  );
  return out.trim().length > 0;
}

export async function ensureChatCopy(sessionId: string): Promise<string> {
  const { workdir, key } = await copyContext(sessionId);
  if (sandboxExists(key)) {
    linkDeps(workdir, key);
    return sandboxPath(key);
  }
  return ensureSandbox(workdir, key);
}

export async function chatCopyState(sessionId: string): Promise<ChatCopyState> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return { exists: false };
  const { workdir } = await copyContext(sessionId);
  const path = sandboxPath(key);
  const [base, activity, mb] = await Promise.all([
    sandboxBaseBranch(workdir, key),
    sandboxActivity(workdir, key, true),
    sandboxBaseCommit(workdir, key),
  ]);
  const { out } = await git(path, "rev-list", `${mb}..HEAD`);
  const checkpoints = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return {
    exists: true,
    branch: branchName(key),
    base,
    files: activity.files,
    additions: activity.totalAdditions,
    deletions: activity.totalDeletions,
    commits: checkpoints.length,
    checkpoints,
  };
}

export async function chatCopyDiff(sessionId: string, commit?: string): Promise<string | null> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return null;
  const { workdir } = await copyContext(sessionId);
  if (commit !== undefined) {
    const path = sandboxPath(key);
    const mb = await sandboxBaseCommit(workdir, key);
    const { out: listOut } = await git(path, "rev-list", `${mb}..HEAD`);
    const checkpoints = listOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!checkpoints.includes(commit)) {
      throw new ValidationError("commit is not a checkpoint of this chat");
    }
    const { out } = await git(path, "diff", "--no-color", "--no-renames", `${commit}~1`, commit);
    return out;
  }
  return sandboxWorkingDiff(workdir, key);
}

export async function chatCopyHasUnmergedCommits(sessionId: string): Promise<boolean> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return false;
  const { workdir } = await copyContext(sessionId);
  return hasCommitsToPromote(workdir, key);
}

export async function checkpoint(sessionId: string, message: string): Promise<boolean> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  restoreAgyHook(sandboxPath(key));
  return commitAll(key, `${CHAT_COMMIT_PREFIX}${message}`, CHECKPOINT_GIT_ARGS);
}

export async function undoLast(sessionId: string): Promise<void> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { workdir } = await copyContext(sessionId);
  const path = sandboxPath(key);
  const { out: subjectOut } = await git(path, "log", "-1", "--format=%s");
  if (!subjectOut.trim().startsWith(CHAT_COMMIT_PREFIX)) {
    throw new ConflictError("cannot undo: the newest commit is not a chat checkpoint");
  }
  if (await hasUncommittedChanges(path)) {
    throw new ConflictError("cannot undo: the copy has uncommitted changes");
  }
  const prev = await git(path, "rev-parse", "--verify", "HEAD~1");
  if (prev.code !== 0) {
    throw new ConflictError("cannot undo: there is no earlier commit");
  }
  const mb = await sandboxBaseCommit(workdir, key);
  const isAnc = await git(path, "merge-base", "--is-ancestor", mb, "HEAD~1");
  if (isAnc.code !== 0) {
    throw new ConflictError("cannot undo: the previous commit is before the branch base");
  }
  await must(path, "reset", "--hard", "HEAD~1");
}

export async function copyInfo(sessionId: string): Promise<{ workdir: string; path: string; branch: string; base: string; title: string }> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { session, workdir, base } = await copyContext(sessionId);
  return { workdir, path: sandboxPath(key), branch: branchName(key), base, title: session.title };
}

const SQUASH_SUBJECT_MAX = 72;
const FEATURE_BRANCH_RE = /^feature\/[A-Za-z0-9._/-]+$/;

export async function chatTurnSummary(sessionId: string): Promise<{ subject: string; body: string }> {
  const session = await store.getSession(sessionId);
  if (!session) throw new ConflictError("session not found");
  const messages = await store.getMessages(sessionId);
  const state = await chatCopyState(sessionId);
  const safeTitle = redactSecrets(session.title).replace(/\s+/g, " ").trim() || "chat changes";
  const subject = safeTitle.length > SQUASH_SUBJECT_MAX
    ? safeTitle.slice(0, SQUASH_SUBJECT_MAX - 3).trimEnd() + "..."
    : safeTitle;
  const turnTitles = messages
    .filter((m) => m.role === "user")
    .map((m) => m.body.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "")
    .filter(Boolean)
    .map((t) => redactSecrets(t.length > SQUASH_SUBJECT_MAX ? t.slice(0, SQUASH_SUBJECT_MAX - 3).trimEnd() + "..." : t));
  const files = state.exists ? state.files.map((f) => f.path) : [];
  const parts: string[] = [];
  if (turnTitles.length) parts.push(turnTitles.map((t) => `- ${t}`).join("\n"));
  if (files.length) parts.push(`Files:\n${files.map((f) => `- ${f}`).join("\n")}`);
  return { subject, body: redactSecrets(parts.join("\n\n")) };
}

export async function proposeSquashMessage(sessionId: string): Promise<string> {
  const { subject, body } = await chatTurnSummary(sessionId);
  return body ? `${subject}\n\n${body}` : subject;
}

export async function takeOverSquash(sessionId: string, message: string): Promise<void> {
  const trimmed = typeof message === "string" ? message.trim() : "";
  if (!trimmed) throw new ValidationError("commit message is required");
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { workdir, base } = await copyContext(sessionId);
  const cutFrom = await sandboxBaseBranch(workdir, key);
  if (cutFrom && base !== cutFrom) {
    throw new ConflictError(`the project is on branch ${base}, the copy was cut from ${cutFrom}; switch back first`);
  }
  await checkpoint(sessionId, "before take over");
  await stopSessionPrograms(sessionId);
  await squashSandbox(workdir, key, trimmed);
}

export async function keepAsBranch(sessionId: string, name: string): Promise<{ branch: string }> {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!FEATURE_BRANCH_RE.test(trimmed)) {
    throw new ValidationError("branch name must start with feature/ and contain only letters, digits, ., _, / or -");
  }
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { workdir } = await copyContext(sessionId);
  const check = await git(workdir, "check-ref-format", "--branch", trimmed);
  if (check.code !== 0) {
    throw new ValidationError(`invalid branch name: ${redactSecrets(check.out.trim() || trimmed)}`);
  }
  const exists = await git(workdir, "show-ref", "--verify", "--quiet", `refs/heads/${trimmed}`);
  if (exists.code === 0) {
    throw new ConflictError(`branch ${trimmed} already exists`);
  }
  await checkpoint(sessionId, "before keep as branch");
  // Worktree is still attached, so rename the branch before removing the worktree.
  const rename = await git(workdir, "branch", "-m", branchName(key), trimmed);
  if (rename.code !== 0) {
    throw new Error(`git branch failed: ${redactSecrets(rename.out.trim())}`);
  }
  await stopSessionPrograms(sessionId);
  await keepSandboxBranch(workdir, key);
  return { branch: trimmed };
}

export async function takeOver(sessionId: string): Promise<void> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { session, workdir, base } = await copyContext(sessionId);
  const cutFrom = await sandboxBaseBranch(workdir, key);
  if (cutFrom && base !== cutFrom) {
    throw new ConflictError(`the project is on branch ${base}, the copy was cut from ${cutFrom}; switch back first`);
  }
  await checkpoint(sessionId, "before take over");
  await stopSessionPrograms(sessionId);
  await promoteSandbox(workdir, key, session.title, false);
}

export async function updateFromBase(sessionId: string): Promise<ChatCopyState> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { workdir } = await copyContext(sessionId);
  if (await hasUncommittedChanges(sandboxPath(key))) {
    throw new ConflictError("cannot update: the copy has uncommitted changes");
  }
  const sync = await syncSandboxWithBase(workdir, key);
  if (sync.state === "conflict") {
    throw new ConflictError(`update conflicted in ${(sync.files ?? []).length} file(s): ${(sync.files ?? []).join(", ")}`);
  }
  if (sync.state === "unknown") {
    throw new Error("could not update chat copy from base branch");
  }
  return chatCopyState(sessionId);
}

export async function discardChatCopy(sessionId: string): Promise<void> {
  await stopSessionPrograms(sessionId);
  // The copy knows its repository itself, so this works although the project folder was moved or is gone.
  if (sandboxExists(chatKey(sessionId))) await discardOrphanChatCopy(sessionId);
}

export async function discardOrphanChatCopy(sessionId: string): Promise<{ workdir: string; bytes: number } | null> {
  const key = chatKey(sessionId);
  const path = sandboxPath(key);
  const { code, out } = await git(path, "rev-parse", "--git-common-dir");
  if (code !== 0) return null;
  const workdir = dirname(resolve(path, out.trim()));
  const bytes = await sandboxSizeBytes(key);
  await discardSandbox(workdir, key);
  return { workdir, bytes };
}
