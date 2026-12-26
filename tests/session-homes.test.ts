import { afterEach, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claudeHomes, sessionSources } from "../src/ingest/sessions/homes.js";
import { makeClaudeCodeSource } from "../src/ingest/sessions/claude-code.js";
import { makeCodexSource } from "../src/ingest/sessions/codex.js";

const tmpDirs: string[] = [];
const origClaudeDir = process.env.CLAUDE_CONFIG_DIR;
const origCodexHome = process.env.CODEX_HOME;
const origSandbox = process.env.VIBEOPS_SANDBOX_ROOT;
let createdDefaultClaude = false;

function makeTmp(prefix = "vibeops-session-homes-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeJsonl(path: string, lines: unknown[], mtime?: Date): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
  if (mtime) utimesSync(path, mtime, mtime);
}

const claudeTurn = (cwd: string, text: string, title?: string) => {
  const lines: unknown[] = [
    { type: "user", timestamp: "2026-12-26T10:00:00.000Z", cwd, message: { role: "user", content: text } },
    { type: "assistant", timestamp: "2026-12-26T10:01:00.000Z", message: { role: "assistant", model: "claude-sonnet-4", content: [{ type: "text", text: `ack ${text}` }] } },
  ];
  if (title) lines.push({ type: "custom-title", customTitle: title });
  return lines;
};

const codexTurn = (text: string) => [
  { type: "event_msg", timestamp: "2026-12-26T10:00:00.000Z", payload: { type: "user_message", message: text } },
  { type: "event_msg", timestamp: "2026-12-26T10:01:00.000Z", payload: { type: "agent_message", message: `ack ${text}` } },
];

afterEach(() => {
  if (origClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = origClaudeDir;
  if (origCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = origCodexHome;
  if (origSandbox === undefined) delete process.env.VIBEOPS_SANDBOX_ROOT;
  else process.env.VIBEOPS_SANDBOX_ROOT = origSandbox;
  while (tmpDirs.length) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  if (createdDefaultClaude) {
    rmSync(join(homedir(), ".claude"), { recursive: true, force: true });
    createdDefaultClaude = false;
  }
});

test("reads a session from a second account folder with its project", async () => {
  const root = makeTmp();
  const p1 = join(root, "acct1", "projects");
  const p2 = join(root, "acct2", "projects");
  mkdirSync(p1, { recursive: true });
  writeJsonl(join(p2, "proj-beta", "sess-second.jsonl"), claudeTurn(join(root, "beta"), "second account question"));

  const src = makeClaudeCodeSource([p1, p2], join(root, "sandbox"), {
    resolveProject: async (folder) => (folder === "proj-beta" ? "project-beta-id" : null),
  });
  const docs = await src.listSessionDocs(30);
  expect(docs).toHaveLength(1);
  expect(docs[0].ref).toBe("sess-second");
  expect(docs[0].projectId).toBe("project-beta-id");
  expect(docs[0].text).toContain("second account question");
});

test("same session in two folders gives one entry with the newer text", async () => {
  const root = makeTmp();
  const p1 = join(root, "acct1", "projects");
  const p2 = join(root, "acct2", "projects");
  const older = new Date(Date.now() - 3_600_000);
  const newer = new Date(Date.now() - 60_000);

  writeJsonl(join(p1, "proj-a", "shared-cc.jsonl"), claudeTurn(join(root, "a"), "old claude text"), older);
  writeJsonl(join(p2, "proj-a", "shared-cc.jsonl"), claudeTurn(join(root, "a"), "new claude text"), newer);

  const ccDocs = await makeClaudeCodeSource([p1, p2], join(root, "sandbox"), {
    resolveProject: async () => "proj-a-id",
  }).listSessionDocs(30);
  expect(ccDocs).toHaveLength(1);
  expect(ccDocs[0].ref).toBe("shared-cc");
  expect(ccDocs[0].text).toContain("new claude text");
  expect(ccDocs[0].text).not.toContain("old claude text");

  const x1 = join(root, "codex1", "sessions");
  const x2 = join(root, "codex2", "sessions");
  writeJsonl(join(x1, "2026", "12", "26", "rollout-shared.jsonl"), codexTurn("old codex text"), older);
  writeJsonl(join(x2, "2026", "12", "26", "rollout-shared.jsonl"), codexTurn("new codex text"), newer);

  const xDocs = await makeCodexSource([x1, x2]).listSessionDocs(30);
  expect(xDocs).toHaveLength(1);
  expect(xDocs[0].ref).toBe("rollout-shared");
  expect(xDocs[0].text).toContain("new codex text");
  expect(xDocs[0].text).not.toContain("old codex text");
});

test("a Forge sandbox session in the second folder is left out", async () => {
  const root = makeTmp();
  const sandbox = join(root, "sandbox");
  const p1 = join(root, "acct1", "projects");
  const p2 = join(root, "acct2", "projects");
  mkdirSync(p1, { recursive: true });
  writeJsonl(join(p2, "proj-sb", "forge-worker.jsonl"), claudeTurn(join(sandbox, "run-1"), "sandbox work"));
  writeJsonl(join(p2, "proj-ok", "human-work.jsonl"), claudeTurn(join(root, "repo"), "human work"));

  const docs = await makeClaudeCodeSource([p1, p2], sandbox, {
    resolveProject: async () => null,
  }).listSessionDocs(30);
  expect(docs.map((d) => d.ref)).toEqual(["human-work"]);
});

test("a folder that does not exist is no error", async () => {
  const root = makeTmp();
  const missing = join(root, "no-such-folder");
  const p2 = join(root, "acct2", "projects");
  writeJsonl(join(p2, "proj-a", "survives.jsonl"), claudeTurn(join(root, "a"), "still read"));

  const cc = makeClaudeCodeSource([missing, p2], join(root, "sandbox"), { resolveProject: async () => null });
  expect((await cc.listSessionDocs(30)).map((d) => d.ref)).toEqual(["survives"]);
  expect((await makeClaudeCodeSource([missing], join(root, "sandbox")).namesFor!(new Set(["survives"]))).size).toBe(0);

  const xMissing = join(root, "no-codex");
  const x2 = join(root, "codex2", "sessions");
  writeJsonl(join(x2, "2026", "12", "26", "rollout-ok.jsonl"), codexTurn("codex still read"));
  const cx = makeCodexSource([xMissing, x2]);
  expect((await cx.listSessionDocs(30)).map((d) => d.ref)).toEqual(["rollout-ok"]);
  expect((await makeCodexSource([xMissing]).namesFor!(new Set(["rollout-ok"]))).size).toBe(0);
});

test("a link to the default folder is not read twice", () => {
  const root = makeTmp();
  const defaultClaude = join(homedir(), ".claude");
  if (!existsSync(defaultClaude)) {
    mkdirSync(defaultClaude, { recursive: true });
    createdDefaultClaude = true;
  }
  const link = join(root, "claude-link");
  symlinkSync(defaultClaude, link, process.platform === "win32" ? "junction" : "dir");
  process.env.CLAUDE_CONFIG_DIR = link;

  const homes = claudeHomes(join(root, "missing-relay.json"));
  expect(homes).toHaveLength(1);
});

test("names come from the second folder", async () => {
  const root = makeTmp();
  const p1 = join(root, "acct1", "projects");
  const p2 = join(root, "acct2", "projects");
  mkdirSync(p1, { recursive: true });
  writeJsonl(join(p2, "proj-b", "named-cc.jsonl"), claudeTurn(join(root, "b"), "second question here", "Second Account Title"));

  const ccNames = await makeClaudeCodeSource([p1, p2], join(root, "sandbox")).namesFor!(new Set(["named-cc"]));
  expect(ccNames.get("named-cc")?.title).toBe("Second Account Title");

  const x1 = join(root, "codex1", "sessions");
  const x2 = join(root, "codex2", "sessions");
  mkdirSync(x1, { recursive: true });
  writeJsonl(join(x2, "2026", "12", "26", "rollout-named.jsonl"), codexTurn("codex second folder question"));

  const cxNames = await makeCodexSource([x1, x2]).namesFor!(new Set(["rollout-named"]));
  expect(cxNames.get("rollout-named")?.title).toBe("codex second folder question");
});

test("sessionSources reads from CLAUDE_CONFIG_DIR and CODEX_HOME", async () => {
  const root = makeTmp();
  const claude2 = join(root, "claude-env");
  const codex2 = join(root, "codex-env");
  process.env.VIBEOPS_SANDBOX_ROOT = join(root, "sandbox");
  process.env.CLAUDE_CONFIG_DIR = claude2;
  process.env.CODEX_HOME = codex2;

  writeJsonl(join(claude2, "projects", "proj-e", "env-cc.jsonl"), claudeTurn(join(root, "e"), "env claude session"));
  writeJsonl(join(codex2, "sessions", "2026", "12", "26", "rollout-env.jsonl"), codexTurn("env codex session"));

  const sources = sessionSources(join(root, "missing-relay.json"));
  expect(sources.map((s) => s.source)).toEqual(["claude-mem", "claude-code", "codex", "antigravity"]);

  const cc = sources.find((s) => s.source === "claude-code")!;
  const cx = sources.find((s) => s.source === "codex")!;
  expect((await cc.listSessionDocs(30)).map((d) => d.ref)).toContain("env-cc");
  expect((await cx.listSessionDocs(30)).map((d) => d.ref)).toContain("rollout-env");
});
