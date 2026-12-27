import { existsSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as store from "./store.js";
import { forgetLoop } from "./loop-memory.js";
import { stopSessionPrograms } from "./program.js";
import { projectWorkdir } from "../services/projects.js";
import { ConflictError, ValidationError } from "../services/errors.js";
import { restoreAgyHook } from "../forge/agy-hook.js";
import { redactSecrets } from "../forge/redact.js";
import {
  COMMIT_EXCLUDES,
  addBranchConfig,
  branchName,
  chatKey,
  commitAll,
  conflictMarkerFiles,
  currentBranch,
  dirtyCommit,
  dirtyTree,
  discardSandbox,
  ensureSandbox,
  forgeIdentity,
  getBranchConfig,
  getBranchConfigAll,
  git,
  gitRaw,
  hasCommitsToPromote,
  keepSandboxBranch,
  linkDeps,
  listChatCopyIds,
  must,
  promoteSandbox,
  sandboxActivity,
  sandboxBaseBranch,
  sandboxBaseCommit,
  sandboxBaseMoved,
  sandboxExists,
  sandboxPath,
  sandboxSizeBytes,
  sandboxWorkingDiff,
  setBranchConfig,
  squashSandbox,
  unsetBranchConfig,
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
      behind: boolean;
      conflicts?: string[];
    };

export type RewindInfo = { files: number; restorable: boolean };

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

async function projectDirty(workdir: string): Promise<boolean> {
  const { out } = await git(
    workdir,
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ".",
    ...COMMIT_EXCLUDES.map((d) => `:(exclude)${d}`),
  );
  return out.trim().length > 0;
}

function formatSkippedNote(skipped: string[]): string {
  const shown = skipped.length > 50 ? `${skipped.slice(0, 50).join(", ")} and ${skipped.length - 50} more` : skipped.join(", ");
  return `Left out of the copy: ${shown} (over 5 MB or more than 2,000 new files).`;
}

function parseApplyConflictFiles(stderr: string): string[] {
  const files = new Set<string>();
  for (const raw of stderr.split(/\r?\n/)) {
    const line = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = line.match(/patch failed:\s+(.+?):\d+/))) files.add(m[1]);
    else if ((m = line.match(/^error:\s+(.+?):\s+(?:patch does not apply|already exists in working directory|already exists in index|does not exist in index|No such file or directory|patch failed|cannot read)/i))) files.add(m[1]);
    else if ((m = line.match(/(?:binary patch to|cannot apply binary patch to)\s+'([^']+)'/i))) files.add(m[1]);
  }
  return [...files];
}

async function copyOwners(workdir: string, key: string): Promise<{ owners: string[]; latest: string; legacy: boolean }> {
  const owners = await getBranchConfigAll(workdir, key, "vibeopsowner");
  if (owners.length) return { owners, latest: owners[owners.length - 1], legacy: false };
  const mb = await sandboxBaseCommit(workdir, key);
  return { owners: [mb], latest: mb, legacy: true };
}

async function copyCheckpoints(workdir: string, key: string, owners: string[], legacy: boolean): Promise<string[]> {
  const path = sandboxPath(key);
  if (legacy) {
    const { out } = await git(path, "rev-list", `${owners[0]}..HEAD`);
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  const head = (await must(workdir, "rev-parse", "HEAD")).trim();
  const { out } = await git(path, "rev-list", "--no-merges", "HEAD", "--not", head, ...owners);
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

export async function ensureChatCopy(sessionId: string): Promise<string> {
  const { workdir, key } = await copyContext(sessionId);
  if (sandboxExists(key)) {
    linkDeps(workdir, key);
    return sandboxPath(key);
  }
  const path = await ensureSandbox(workdir, key);
  const head = (await must(workdir, "rev-parse", "HEAD")).trim();
  const dirty = await dirtyCommit(workdir);
  if (dirty?.commit) {
    await must(path, "reset", "--hard", dirty.commit);
    await setBranchConfig(workdir, key, "vibeopsowner", dirty.commit);
    await setBranchConfig(workdir, key, "vibeopsfp", dirty.tree);
  } else {
    await setBranchConfig(workdir, key, "vibeopsowner", head);
    await setBranchConfig(workdir, key, "vibeopsfp", "");
  }
  if (dirty?.skipped.length) {
    await setBranchConfig(workdir, key, "vibeopsnote", formatSkippedNote(dirty.skipped));
  }
  return path;
}

export async function takeStartNote(sessionId: string): Promise<string | null> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return null;
  const { workdir } = await copyContext(sessionId);
  const note = await getBranchConfig(workdir, key, "vibeopsnote");
  if (!note) return null;
  await unsetBranchConfig(workdir, key, "vibeopsnote");
  return note;
}

export async function chatCopyState(sessionId: string): Promise<ChatCopyState> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return { exists: false };
  const { workdir } = await copyContext(sessionId);
  const { owners, latest, legacy } = await copyOwners(workdir, key);
  const [base, activity, checkpoints, baseMoved, curTree, savedFp] = await Promise.all([
    sandboxBaseBranch(workdir, key),
    sandboxActivity(workdir, key, true, latest),
    copyCheckpoints(workdir, key, owners, legacy),
    sandboxBaseMoved(workdir, key),
    dirtyTree(workdir, true),
    getBranchConfig(workdir, key, "vibeopsfp"),
  ]);
  const behind = baseMoved || curTree !== (savedFp ?? "");
  return {
    exists: true,
    branch: branchName(key),
    base,
    files: activity.files,
    additions: activity.totalAdditions,
    deletions: activity.totalDeletions,
    commits: checkpoints.length,
    checkpoints,
    behind,
  };
}

export async function chatCopyDiff(sessionId: string, commit?: string): Promise<string | null> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return null;
  const { workdir } = await copyContext(sessionId);
  const { owners, latest, legacy } = await copyOwners(workdir, key);
  if (commit !== undefined) {
    const path = sandboxPath(key);
    const checkpoints = await copyCheckpoints(workdir, key, owners, legacy);
    if (!checkpoints.includes(commit)) {
      throw new ValidationError("commit is not a checkpoint of this chat");
    }
    const { out } = await git(path, "diff", "--no-color", "--no-renames", `${commit}~1`, commit);
    return out;
  }
  return sandboxWorkingDiff(workdir, key, latest);
}

// The chat's copy while it holds work that the project does not have yet.
export async function copyWithWork(sessionId: string): Promise<string | undefined> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return undefined;
  const { workdir } = await copyContext(sessionId);
  const { owners, legacy } = await copyOwners(workdir, key);
  return (await copyCheckpoints(workdir, key, owners, legacy)).length ? sandboxPath(key) : undefined;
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
  forgetLoop(sessionId);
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

// A chat has no ticket to rework: say what the person presses instead.
async function chatMerge(merge: () => Promise<void>): Promise<void> {
  try {
    await merge();
  } catch (e) {
    const files = (e as { files?: string[] }).files;
    if (!files?.length) throw e;
    throw new ConflictError(`The project changed ${files.join(", ")} after this copy was made. Press "Update the copy", then take over again.`);
  }
}

export async function takeOverSquash(sessionId: string, message: string): Promise<void> {
  forgetLoop(sessionId);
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
  // A dirty project or a copy that began dirty: commit only the chat's own changes, never the owner's start.
  if ((await projectDirty(workdir)) || (await copyHoldsUncommitted(workdir, key))) {
    const { latest } = await copyOwners(workdir, key);
    const files = await chatChangedFiles(sandboxPath(key), latest);
    if (!files.length) return;
    // A commit takes whole files, so it would take the owner's own lines in them along.
    const mixed = (await must(workdir, "status", "--porcelain", "--untracked-files=all", "--", ...files)).split("\n").map((l) => l.slice(3).trim()).filter(Boolean);
    if (mixed.length) {
      throw new ConflictError(`These files also hold changes of your own that are not committed: ${mixed.join(", ")}. Take over without a commit, or commit yours first.`);
    }
    await applyChatChanges(workdir, key, sandboxPath(key), latest);
    await must(workdir, "add", "-A", "--", ...files);
    const id = await forgeIdentity();
    await must(workdir, ...CHECKPOINT_GIT_ARGS, ...id, "commit", "-m", trimmed, "--only", "--", ...files);
    await setBranchConfig(workdir, key, "vibeopsfp", await dirtyTree(workdir, true));
    return;
  }
  await chatMerge(() => squashSandbox(workdir, key, trimmed));
}

export async function keepAsBranch(sessionId: string, name: string): Promise<{ branch: string }> {
  forgetLoop(sessionId);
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
  await assertCopyPublishable(sessionId);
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
  forgetLoop(sessionId);
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { session, workdir, base } = await copyContext(sessionId);
  const cutFrom = await sandboxBaseBranch(workdir, key);
  if (cutFrom && base !== cutFrom) {
    throw new ConflictError(`the project is on branch ${base}, the copy was cut from ${cutFrom}; switch back first`);
  }
  await checkpoint(sessionId, "before take over");
  await stopSessionPrograms(sessionId);

  const path = sandboxPath(key);
  const { owners, latest } = await copyOwners(workdir, key);
  const dirty = await projectDirty(workdir);
  let allOwnersAncestors = true;
  if (!dirty) {
    for (const c of owners) {
      if ((await git(workdir, "merge-base", "--is-ancestor", c, "HEAD")).code !== 0) {
        allOwnersAncestors = false;
        break;
      }
    }
  }

  if (!dirty && allOwnersAncestors) {
    await chatMerge(() => promoteSandbox(workdir, key, session.title, false));
    const newHead = (await must(workdir, "rev-parse", "HEAD")).trim();
    await git(path, "merge", "--ff-only", newHead);
    await addBranchConfig(workdir, key, "vibeopsowner", newHead);
    await setBranchConfig(workdir, key, "vibeopsfp", "");
    return;
  }

  await applyChatChanges(workdir, key, path, latest);
}

// The chat's own changes (owner state -> copy head) go into the project's folder as uncommitted changes; the index stays.
async function chatChangedFiles(path: string, latest: string): Promise<string[]> {
  const { code, out, err } = await gitRaw(path, ["diff", "--name-only", "-z", "--no-renames", latest, "HEAD"]);
  if (code !== 0) throw new Error(`git diff failed: ${err.trim()}`);
  return out.toString("utf-8").split("\0").filter(Boolean);
}

async function applyChatChanges(workdir: string, key: string, path: string, latest: string): Promise<void> {
  const rawPatch = await gitRaw(path, ["diff", "--binary", "--no-renames", latest, "HEAD"]);
  if (rawPatch.code !== 0) throw new Error(`git diff failed: ${rawPatch.err.trim()}`);
  if (!rawPatch.out.length) return;
  const markers = conflictMarkerFiles(rawPatch.out.toString("utf-8"));
  if (markers.length) {
    throw new ConflictError(`take over blocked: unresolved merge conflict markers in ${markers.length} file(s): ${markers.join(", ")}.`);
  }
  const patchFile = join(tmpdir(), `vibeops-patch-${randomBytes(8).toString("hex")}.patch`);
  try {
    writeFileSync(patchFile, rawPatch.out);
    const check = await gitRaw(workdir, ["apply", "--check", "--binary", patchFile]);
    if (check.code !== 0) {
      const files = parseApplyConflictFiles(check.err);
      if (files.length) {
        throw new ConflictError(
          `These files changed in the project as well: ${files.join(", ")}. Update the copy, let the agent resolve it, then take over.`,
        );
      }
      throw new ConflictError(`could not apply changes to the project: ${check.err.trim()}`);
    }
    const applied = await gitRaw(workdir, ["apply", "--binary", patchFile]);
    if (applied.code !== 0) {
      throw new Error(`git apply failed: ${applied.err.trim()}`);
    }
  } finally {
    rmSync(patchFile, { force: true });
  }
  const copyHead = (await must(path, "rev-parse", "HEAD")).trim();
  await addBranchConfig(workdir, key, "vibeopsowner", copyHead);
  await setBranchConfig(workdir, key, "vibeopsfp", await dirtyTree(workdir, true));
}

// True when the copy holds the owner's uncommitted work (its start or a later update): not publishable as it is.
async function copyHoldsUncommitted(workdir: string, key: string): Promise<boolean> {
  const { owners, legacy } = await copyOwners(workdir, key);
  if (legacy) return false;
  for (const c of owners) {
    const subject = (await git(workdir, "log", "-1", "--format=%s", c)).out.trim();
    if (subject === "your changes at the start" && (await git(workdir, "merge-base", "--is-ancestor", c, "HEAD")).code !== 0) return true;
  }
  return false;
}

const UNCOMMITTED_START = "This copy began with changes that are not committed. Commit them in the project and update the copy first.";

export async function assertCopyPublishable(sessionId: string): Promise<void> {
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return;
  const { workdir } = await copyContext(sessionId);
  if (await copyHoldsUncommitted(workdir, key)) throw new ConflictError(UNCOMMITTED_START);
}

export async function updateFromBase(sessionId: string): Promise<ChatCopyState> {
  forgetLoop(sessionId);
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) throw new ConflictError("chat copy does not exist");
  const { workdir } = await copyContext(sessionId);
  const path = sandboxPath(key);
  if (await hasUncommittedChanges(path)) {
    throw new ConflictError("cannot update: the copy has uncommitted changes");
  }
  const dirty = await dirtyCommit(workdir);
  const head = (await must(workdir, "rev-parse", "HEAD")).trim();
  const target = dirty?.commit ?? head;
  const fp = dirty?.commit ? dirty.tree : "";
  const curFp = await getBranchConfig(workdir, key, "vibeopsfp");
  const baseMoved = await sandboxBaseMoved(workdir, key);
  if (!baseMoved && curFp !== null && fp === curFp) {
    return chatCopyState(sessionId);
  }
  const id = await forgeIdentity();
  const merge = await git(path, ...CHECKPOINT_GIT_ARGS, ...id, "merge", "--no-ff", "--no-edit", target);
  let conflicts: string[] = [];
  if (merge.code !== 0) {
    conflicts = (await git(path, "diff", "--name-only", "--diff-filter=U")).out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!conflicts.length) {
      throw new Error(`could not update chat copy from base branch: ${merge.out.trim()}`);
    }
  }
  await addBranchConfig(workdir, key, "vibeopsowner", target);
  await setBranchConfig(workdir, key, "vibeopsfp", fp);
  const state = await chatCopyState(sessionId);
  return state.exists && conflicts.length ? { ...state, conflicts } : state;
}

async function rewindTarget(sessionId: string, fromMessageId: string): Promise<{
  target: string;
  files: number;
  restorable: boolean;
  hadCheckpoints: boolean;
} | null> {
  const messages = await store.getMessages(sessionId);
  const idx = messages.findIndex((m) => m.id === fromMessageId);
  if (idx < 0) return null;
  const deleted = messages.slice(idx);
  const oldest = deleted.find((m) => m.meta?.checkpoint)?.meta?.checkpoint;
  if (!oldest) return { target: "", files: 0, restorable: false, hadCheckpoints: false };
  const key = chatKey(sessionId);
  if (!sandboxExists(key)) return { target: "", files: 0, restorable: false, hadCheckpoints: false };
  const state = await chatCopyState(sessionId);
  if (!state.exists || !state.checkpoints.includes(oldest)) {
    return { target: "", files: 0, restorable: false, hadCheckpoints: true };
  }
  const path = sandboxPath(key);
  const merges = await git(path, "rev-list", "--merges", `${oldest}..HEAD`);
  if (merges.code !== 0 || merges.out.trim().length > 0) {
    return { target: "", files: 0, restorable: false, hadCheckpoints: true };
  }
  const prev = await git(path, "rev-parse", "--verify", `${oldest}~1`);
  if (prev.code !== 0) {
    return { target: "", files: 0, restorable: false, hadCheckpoints: true };
  }
  const target = prev.out.trim();
  const diffNames = await git(path, "diff", "--name-only", "--no-renames", target, "HEAD");
  const files = diffNames.code === 0
    ? diffNames.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).length
    : 0;
  return { target, files, restorable: true, hadCheckpoints: true };
}

export async function chatCopyRewind(sessionId: string, fromMessageId: string): Promise<RewindInfo> {
  const r = await rewindTarget(sessionId, fromMessageId);
  if (!r || !r.restorable) return { files: 0, restorable: false };
  return { files: r.files, restorable: true };
}

export async function rewindCopy(sessionId: string, fromMessageId: string): Promise<"restored" | "kept" | "none"> {
  forgetLoop(sessionId);
  const r = await rewindTarget(sessionId, fromMessageId);
  if (!r || !r.hadCheckpoints) return "none";
  if (!r.restorable) return "kept";
  const path = sandboxPath(chatKey(sessionId));
  await must(path, "reset", "--hard", r.target);
  await git(path, "clean", "-fd", ...COMMIT_EXCLUDES.flatMap((d) => ["-e", d]));
  return "restored";
}

export async function discardChatCopy(sessionId: string): Promise<void> {
  forgetLoop(sessionId);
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

// A copy nobody used for `days` days and that holds nothing of its own is only disk: the next message makes it again
// through ensureChatCopy. A copy with changes, or of a chat that is gone, is left to its owner.
export async function sweepIdleChatCopies(days = 30, now = Date.now()): Promise<{ removed: string[]; bytes: number }> {
  const removed: string[] = [];
  let bytes = 0;
  for (const id of listChatCopyIds()) {
    const session = await store.getSession(id);
    if (!session || now - new Date(session.updatedAt).getTime() < days * 86_400_000) continue;
    try {
      const state = await chatCopyState(id);
      if (!state.exists || state.files.length || state.commits) continue;
      const size = await sandboxSizeBytes(chatKey(id));
      await discardChatCopy(id);
      removed.push(id);
      bytes += size;
    } catch (e) {
      console.warn(`chat copy sweep: ${id}: ${(e as Error).message}`);
    }
  }
  return { removed, bytes };
}
