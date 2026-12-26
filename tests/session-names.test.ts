import { expect, test, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { embeddings, sessionNames } from "../src/db/schema.js";
import { upsertSourceDoc, deleteSessionDocs } from "../src/services/knowledge.js";
import { FakeEmbedder, type Embedder } from "../src/knowledge/embedder.js";
import { getPoints } from "../src/services/knowledge-map.js";
import { ingestSessions } from "../src/ingest/sessions/ingest.js";
import { saveNames, sweepNames } from "../src/ingest/sessions/names.js";
import { readEnds } from "../src/ingest/sessions/tail.js";
import { claudeCodeName, makeClaudeCodeSource } from "../src/ingest/sessions/claude-code.js";
import { codexName, makeCodexSource } from "../src/ingest/sessions/codex.js";
import { antigravityName, makeAntigravitySource } from "../src/ingest/sessions/antigravity.js";
import { claudeMemName, makeClaudeMemSource } from "../src/ingest/sessions/claude-mem.js";

const read = vi.hoisted(() => ({ bytes: 0 }));
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const readSync = (...a: any[]) => { const n = (actual.readSync as any)(...a); read.bytes += n; return n; };
  return { ...actual, default: { ...actual, readSync }, readSync };
});

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const emb = new FakeEmbedder(1024);
const jl = (...rows: object[]) => rows.map((r) => JSON.stringify(r));
const user = (content: unknown, extra: object = {}) => ({ type: "user", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content }, ...extra });
const agent = (text: string, timestamp = "2026-12-01T10:05:00Z") => ({ type: "assistant", timestamp, message: { role: "assistant", content: [{ type: "text", text }] } });

test("names a Claude Code session by its custom title, else ai-title, else summary, else the first real question", () => {
  const noise = [
    user("<command-name>/clear</command-name>"),
    user("<local-command-stdout>ok</local-command-stdout>"),
    user("Warmup words here please", { isMeta: true }),
    user([{ type: "tool_result", tool_use_id: "t1", content: "some long tool result text" }]),
    user("[Request interrupted by user]"),
    user("This session is being continued from a previous conversation"),
    user("<system-reminder>reminder text with many words inside</system-reminder>"),
    user("fix it"),
  ];
  const question = user([{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "please fix the login redirect" }]);
  const lines = [...jl(...noise, question), "not json", ...jl(agent("done, it redirects now", "2026-12-02T09:00:00Z"))];

  const a = claudeCodeName(lines);
  expect(a).toMatchObject({ asked: "please fix the login redirect", title: "please fix the login redirect", messageCount: 3 }); // "fix it", the question, the answer
  expect(a.startedAt).toEqual(new Date("2026-12-01T10:00:00Z"));
  expect(a.endedAt).toEqual(new Date("2026-12-02T09:00:00Z"));

  const withSummary = [...lines, ...jl({ type: "summary", summary: "Old summary", leafUuid: "u1" })];
  expect(claudeCodeName(withSummary).title).toBe("Old summary");
  const withAi = [...withSummary, ...jl({ type: "ai-title", aiTitle: "First AI title" }, { type: "ai-title", aiTitle: "Newest AI title" })];
  expect(claudeCodeName(withAi).title).toBe("Newest AI title");
  const withCustom = [...withAi, ...jl({ type: "custom-title", customTitle: "Mine" }, { type: "custom-title", customTitle: "Mine, renamed" }, { type: "ai-title", aiTitle: "Later AI title" })];
  expect(claudeCodeName(withCustom)).toMatchObject({ title: "Mine, renamed", asked: "please fix the login redirect" });

  expect(claudeCodeName(jl(user("word ".repeat(300)))).asked).toHaveLength(500);
  expect(claudeCodeName(jl(user("fix it"))).title).toBeNull();
});

test("names a Codex rollout by the first thing the person said, without the environment and instruction blocks", () => {
  const ev = (payload: object, timestamp: string) => ({ type: "event_msg", timestamp, payload });
  const lines = jl(
    ev({ type: "user_message", message: "<environment_context>\n<cwd>/x</cwd>\n</environment_context>" }, "2026-12-01T08:00:00Z"),
    ev({ type: "user_message", message: "<user_instructions>be nice</user_instructions>\nrefactor the parser" }, "2026-12-01T08:01:00Z"),
    ev({ type: "agent_message", message: "ok" }, "2026-12-01T08:02:00Z"),
    { type: "response_item", timestamp: "2026-12-01T08:03:00Z", payload: {} },
  );
  expect(codexName(lines)).toMatchObject({ title: "refactor the parser", asked: "refactor the parser", messageCount: 3 });
  expect(codexName(lines).endedAt).toEqual(new Date("2026-12-01T08:03:00Z"));

  const newer = jl(ev({ type: "item_completed", item: { type: "UserMessage", content: [{ text: "<INSTRUCTIONS>x</INSTRUCTIONS>" }, { text: "add a retry" }] } }, "2026-12-01T08:00:00Z"));
  expect(codexName(newer).asked).toBe("add a retry");
  expect(codexName(jl(ev({ type: "agent_message", message: "hi" }, "2026-12-01T08:00:00Z"))).title).toBeNull();
});

test("names an Antigravity conversation by its first user text and a work file by its name", () => {
  const ref = "brain/c1/.system_generated/logs/transcript.jsonl";
  const lines = jl({ type: "PLANNER_RESPONSE", content: "thinking" }, { type: "USER_INPUT", content: "  build the export page  " }, { type: "USER_INPUT", content: "second" });
  expect(antigravityName(lines, ref)).toMatchObject({ title: "build the export page", asked: "build the export page", messageCount: 3 });
  const wrapped = jl({ type: "USER_INPUT", content: "<USER_REQUEST>\n@.task.md\nbuild it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current time is 9\n</ADDITIONAL_METADATA>" });
  expect(antigravityName(wrapped, ref)).toMatchObject({ asked: "@.task.md\nbuild it" });
  expect(antigravityName(jl({ type: "USER_INPUT", content: "do this <ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>" }), ref)).toMatchObject({ asked: "do this" });
  expect(antigravityName([], "brain/c1/plan.md")).toMatchObject({ title: "plan.md", asked: null });
});

test("names a claude-mem entry by the title of its observation row", async () => {
  expect(claudeMemName({ title: "Auth work", at: 1780000000000 })).toMatchObject({ title: "Auth work", asked: null });
  expect(claudeMemName({ title: null }).title).toBeNull();

  const dir = mkdtempSync(join(tmpdir(), "names-mem-"));
  const path = join(dir, "mem.db");
  const mem = new DatabaseSync(path);
  mem.exec(`create table observations (id integer primary key, memory_session_id text, title text, created_at_epoch integer);
    insert into observations values (1, 's1', 'speed up the build', 1780000000000), (2, null, null, 1780000000000);`);
  mem.close();
  const found = await makeClaudeMemSource(path).namesFor!(new Set(["claude-mem#1", "claude-mem#2", "claude-mem#9", "other"]));
  expect([...found.keys()].sort()).toEqual(["claude-mem#1", "claude-mem#2"]);
  expect(found.get("claude-mem#1")).toMatchObject({ program: "claude-mem", title: "speed up the build", asked: null, messages: null });
  expect(found.get("claude-mem#2")!.title).toBeNull();
  rmSync(dir, { recursive: true, force: true });
});

test("a 5 MB file is read only at its head and tail", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-big-"));
  const path = join(dir, "big.jsonl");
  const filler = JSON.stringify(agent("x".repeat(900))) + "\n";
  const middle = JSON.stringify({ type: "custom-title", customTitle: "Hidden in the middle" }) + "\n";
  const body = filler.repeat(2800) + middle + filler.repeat(2800);
  writeFileSync(path, JSON.stringify(user("explain the whole build process")) + "\n" + body + JSON.stringify({ type: "ai-title", aiTitle: "Tail title" }) + "\n");

  read.bytes = 0;
  const ends = readEnds(path)!;
  expect(read.bytes).toBeLessThanOrEqual(262_144 + 65_536);
  expect(ends.whole).toBe(false);
  expect(ends.size).toBeGreaterThan(5_000_000);
  expect(ends.lines.every((l) => !l || l.endsWith("}"))).toBe(true); // both cuts fall on line ends
  const name = claudeCodeName(ends.lines);
  expect(name).toMatchObject({ title: "Tail title", asked: "explain the whole build process" });
  rmSync(dir, { recursive: true, force: true });
});

const countingEmbedder = (): Embedder & { calls: number } => ({
  model: "fake", dim: 1024, calls: 0,
  async embed(texts: string[]) { this.calls++; return emb.embed(texts); },
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "names-sync-"));
  mkdirSync(join(dir, "proj"));
  const src = makeClaudeCodeSource(dir, join(dir, "sandbox"), { skipDirs: [], resolveProject: async () => null });
  // Lists nothing: only the naming runs, so no embedding can happen.
  const namingOnly = { source: "claude-code", listSessionDocs: async () => [], namesFor: src.namesFor! };
  const file = (ref: string) => join(dir, "proj", `${ref}.jsonl`);
  return { dir, src, namingOnly, file };
}
const nameRow = async (ref: string) => (await db.select().from(sessionNames).where(eq(sessionNames.sourceRef, ref)))[0];

test("sessions stored before names existed get their names at the next sync without a new embedding", async () => {
  const { dir, namingOnly, file } = setup();
  const ref = `old-${randomUUID()}`;
  await upsertSourceDoc("session", ref, "user: something\nassistant: else", emb);
  writeFileSync(file(ref), jl(user("rename the settings page"), agent("done")).join("\n") + "\n");
  expect(await nameRow(ref)).toBeUndefined();

  const e = countingEmbedder();
  await ingestSessions([namingOnly], e, 30);
  expect(e.calls).toBe(0);
  expect(await nameRow(ref)).toMatchObject({ title: "rename the settings page", program: "Claude Code", messages: 2 });
  rmSync(dir, { recursive: true, force: true });
});

test("two syncs without a change write nothing to the database", async () => {
  const { dir, namingOnly, file } = setup();
  const ref = `same-${randomUUID()}`;
  await upsertSourceDoc("session", ref, "user: a\nassistant: b", emb);
  writeFileSync(file(ref), jl(user("compare the two reports"), agent("done")).join("\n") + "\n");
  await ingestSessions([namingOnly], emb, 30);
  const before = await nameRow(ref);

  const insert = vi.spyOn(db, "insert");
  await ingestSessions([namingOnly], emb, 30);
  expect(insert).not.toHaveBeenCalled();
  insert.mockRestore();
  expect(await saveNames(await namingOnly.namesFor(new Set([ref])))).toBe(0);
  expect(await nameRow(ref)).toEqual(before);
  rmSync(dir, { recursive: true, force: true });
});

test("a grown file is named again while the name is only the first question; a title stays", async () => {
  const { dir, namingOnly, file } = setup();
  const plain = `grow-${randomUUID()}`, titled = `grow-${randomUUID()}`;
  for (const ref of [plain, titled]) {
    await upsertSourceDoc("session", ref, "user: a\nassistant: b", emb);
    writeFileSync(file(ref), jl(user("start a new feature"), agent("ok")).join("\n") + "\n");
  }
  appendFileSync(file(titled), jl({ type: "custom-title", customTitle: "Chosen name" })[0] + "\n");
  await ingestSessions([namingOnly], emb, 30);
  expect(await nameRow(plain)).toMatchObject({ title: "start a new feature", asked: "start a new feature" });
  expect(await nameRow(titled)).toMatchObject({ title: "Chosen name" });

  // The file grows for real; the row of the plain first question is re-read, the chosen title stays.
  for (const ref of [plain, titled]) appendFileSync(file(ref), jl({ type: "ai-title", aiTitle: "AI named" })[0] + "\n");
  await ingestSessions([namingOnly], emb, 30);
  expect((await nameRow(plain)).title).toBe("AI named");
  expect((await nameRow(titled)).title).toBe("Chosen name");
  rmSync(dir, { recursive: true, force: true });
});

test("secrets are taken out before a name is stored", async () => {
  const { dir, namingOnly, file } = setup();
  const ref = `sec-${randomUUID()}`;
  const key = "sk-" + "abcdefghijklmnop" + "qrstuvwx12";
  await upsertSourceDoc("session", ref, "user: a\nassistant: b", emb);
  writeFileSync(file(ref), jl(user(`please use ${key} for the call`)).join("\n") + "\n");
  await ingestSessions([namingOnly], emb, 30);
  const row = await nameRow(ref);
  expect(row.asked).toContain("[redacted]");
  expect(JSON.stringify(row)).not.toContain(key);
  rmSync(dir, { recursive: true, force: true });
});

test("a deleted session loses its name with its pieces", async () => {
  const { dir, namingOnly, file } = setup();
  const ref = `del-${randomUUID()}`;
  await upsertSourceDoc("session", ref, "user: a\nassistant: b", emb);
  writeFileSync(file(ref), jl(user("delete this later please")).join("\n") + "\n");
  await ingestSessions([namingOnly], emb, 30);
  expect(await nameRow(ref)).toBeDefined();
  await deleteSessionDocs([ref]);
  expect(await nameRow(ref)).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});

test("a Antigravity file of a work folder is named by its file name", async () => {
  const root = mkdtempSync(join(tmpdir(), "names-ag-"));
  mkdirSync(join(root, "brain", "c9"), { recursive: true });
  writeFileSync(join(root, "brain", "c9", "plan.md"), "# plan");
  const found = await makeAntigravitySource([root]).namesFor!(new Set(["brain/c9/plan.md", "brain/c9/missing.md", "../x"]));
  expect([...found.keys()]).toEqual(["brain/c9/plan.md"]);
  expect(found.get("brain/c9/plan.md")).toMatchObject({ title: "plan.md", program: "Antigravity" });
  rmSync(root, { recursive: true, force: true });
});

test("a sweep names at most 200 sessions, the newest first", async () => {
  const { dir, namingOnly, file } = setup();
  const tag = randomUUID().slice(0, 8);
  const refs = Array.from({ length: 205 }, (_, i) => `cap-${tag}-${String(i).padStart(3, "0")}`);
  const vector = Array.from({ length: 1024 }, () => 0.1);
  for (let i = 0; i < refs.length; i += 50) {
    await db.insert(embeddings).values(refs.slice(i, i + 50).map((ref, j) => ({
      sourceKind: "session" as const, sourceRef: ref, chunkIndex: 0, content: "user: x", embedding: vector, model: "fake", dim: 1024,
      contentHash: ref, createdAt: new Date(Date.now() + (1000 - i - j) * 1000), // the first ref is the newest
    })));
  }
  for (const ref of refs) writeFileSync(file(ref), jl(user("a question with words")).join("\n") + "\n");
  await sweepNames([namingOnly]);
  const named = new Set((await db.select({ r: sessionNames.sourceRef }).from(sessionNames).where(inArray(sessionNames.sourceRef, refs))).map((r) => r.r));
  expect(named.size).toBe(200);
  expect(refs.slice(0, 200).every((r) => named.has(r))).toBe(true);
  await deleteSessionDocs(refs);
  rmSync(dir, { recursive: true, force: true });
});

test("missing files are remembered so later sweeps do not look for them", async () => {
  const { dir, namingOnly } = setup();
  const tag = randomUUID().slice(0, 8);
  const gone = Array.from({ length: 250 }, (_, i) => `gone-${tag}-${String(i).padStart(3, "0")}`);
  const found = `here-${tag}`;
  const vector = Array.from({ length: 1024 }, () => 0.1);
  const older = new Date(Date.now() - 600_000);
  await db.insert(embeddings).values([...gone, found].map((ref, i) => ({
    sourceKind: "session" as const, sourceRef: ref, chunkIndex: 0, content: "user: x", embedding: vector, model: "fake", dim: 1024,
    contentHash: ref, createdAt: i < gone.length ? new Date(Date.now() - i * 1000) : older, // the missing ones are the newest
  })));
  writeFileSync(join(dir, "proj", `${found}.jsonl`), jl(user("the one file that exists")).join("\n") + "\n");

  const seen: string[] = [];
  const watching = { ...namingOnly, namesFor: async (refs: ReadonlySet<string>) => {
    for (const r of refs) seen.push(r);
    return namingOnly.namesFor!(refs);
  } };
  await sweepNames([watching]);
  expect(seen).toContain(found);
  expect((await nameRow(found))!.title).toBe("the one file that exists");
  const markers = await db.select({ r: sessionNames.sourceRef, t: sessionNames.title }).from(sessionNames)
    .where(inArray(sessionNames.sourceRef, [...gone, found]));
  expect(markers.filter((m) => m.r !== found && m.t === null).length).toBe(250);

  seen.length = 0;
  await sweepNames([watching]);
  expect(seen.some((r) => gone.includes(r))).toBe(false);
  await deleteSessionDocs([...gone, found]);
  rmSync(dir, { recursive: true, force: true });
});

test("skips unchanged files by size for codex, claude-code, and antigravity and yields during large walks", async () => {
  // Codex: unchanged size is not read; changed size is read; event loop turns during 120-file walk.
  const codexDir = mkdtempSync(join(tmpdir(), "names-codex-"));
  const sub = join(codexDir, "2026", "12");
  mkdirSync(sub, { recursive: true });
  const codexRefs: string[] = [];
  const codexSizes = new Map<string, number | null>();
  const line = JSON.stringify({ type: "event_msg", timestamp: "2026-12-01T08:00:00Z", payload: { type: "user_message", message: "hello codex" } }) + "\n";
  for (let i = 0; i < 120; i++) {
    const ref = `rollout-2026-12-01T08-00-00-${String(i).padStart(4, "0")}`;
    const p = join(sub, `${ref}.jsonl`);
    writeFileSync(p, line);
    codexRefs.push(ref);
    codexSizes.set(ref, Buffer.byteLength(line));
  }
  const codex = makeCodexSource(codexDir);

  let ticks = 0;
  let stop = false;
  const spin = () => { if (!stop) { ticks++; setImmediate(spin); } };
  spin();
  read.bytes = 0;
  const skipped = await codex.namesFor!(new Set(codexRefs), codexSizes);
  stop = true;
  expect(skipped.size).toBe(0);
  expect(read.bytes).toBe(0);
  expect(ticks).toBeGreaterThanOrEqual(2);

  // Changed size IS read again.
  const changedRef = codexRefs[0];
  codexSizes.set(changedRef, 1);
  read.bytes = 0;
  const reread = await codex.namesFor!(new Set([changedRef]), codexSizes);
  expect(reread.has(changedRef)).toBe(true);
  expect(read.bytes).toBeGreaterThan(0);
  rmSync(codexDir, { recursive: true, force: true });

  // Claude Code: unchanged size is not read.
  const { dir: ccDir, src: ccSrc, file: ccFile } = setup();
  const ccRef = `cc-${randomUUID()}`;
  const ccBody = jl(user("claude code question please"))[0] + "\n";
  writeFileSync(ccFile(ccRef), ccBody);
  read.bytes = 0;
  expect((await ccSrc.namesFor!(new Set([ccRef]), new Map([[ccRef, Buffer.byteLength(ccBody)]]))).size).toBe(0);
  expect(read.bytes).toBe(0);
  rmSync(ccDir, { recursive: true, force: true });

  // Antigravity: unchanged size is not read.
  const agDir = mkdtempSync(join(tmpdir(), "names-ag-size-"));
  const agRef = "brain/c1/.system_generated/logs/transcript.jsonl";
  const agPath = join(agDir, agRef);
  mkdirSync(join(agPath, ".."), { recursive: true });
  const agBody = JSON.stringify({ type: "USER_INPUT", content: "hi agy" }) + "\n";
  writeFileSync(agPath, agBody);
  read.bytes = 0;
  expect((await makeAntigravitySource([agDir]).namesFor!(new Set([agRef]), new Map([[agRef, Buffer.byteLength(agBody)]]))).size).toBe(0);
  expect(read.bytes).toBe(0);
  rmSync(agDir, { recursive: true, force: true });
});

test("a stored title with tags or line breaks is made again although the file has not changed; a work file keeps its name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "names-raw-"));
  const talk = `brain/${randomUUID()}/.system_generated/logs/transcript.jsonl`, file = `brain/${randomUUID()}/scratch/list_25.txt`;
  const body = JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\nClose every ticket\nof the list\n</USER_REQUEST>" }) + "\n";
  for (const [ref, text] of [[talk, body], [file, "=== 4e8b6428 [open] created=2026"]] as const) {
    mkdirSync(join(dir, ref, ".."), { recursive: true });
    writeFileSync(join(dir, ref), text);
    await upsertSourceDoc("session", ref, text, emb, undefined, null);
  }
  const raw = "<USER_REQUEST>\nClose every ticket\nof the list\n</USER_REQUEST>";
  await db.insert(sessionNames).values({ sourceRef: talk, title: raw, asked: raw, program: "Antigravity", size: Buffer.byteLength(body) });
  const src = makeAntigravitySource([dir]);
  await sweepNames([src]);
  expect(await nameRow(talk)).toMatchObject({ title: "Close every ticket of the list", asked: "Close every ticket\nof the list" });
  expect(await nameRow(file)).toMatchObject({ title: "list_25.txt", asked: null });
  const points = (await getPoints("main")).points;
  expect(points.find((p) => p[1] === file)?.[2]).toBe("list_25.txt");
  expect(points.find((p) => p[1] === talk)?.[2]).toBe("Close every ticket of the list");
  rmSync(dir, { recursive: true, force: true });
});
