import { expect, test, vi } from "vitest";
import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { saveNote } from "../src/services/notes.js";
import * as knowledge from "../src/services/knowledge.js";
import { startBlock } from "../src/services/recall.js";
import { UNTRUSTED_CLAUSE } from "../src/relay/prompts.js";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

process.env.EMBED_PROVIDER = "fake";
const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ROOT = resolve(import.meta.dirname, "..");

// spawnSync blocks the parent's event loop, so it cannot be used to invoke a
// script that fetches back into an http.Server running in this same process
// (the server would never get to accept the request). Async spawn instead.
function runHook(env: NodeJS.ProcessEnv, input: string, script = "scripts/recall-hook.mjs"): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(ROOT, script)], { env });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout }));
    child.stdin.end(input);
  });
}

test("GET /recall returns the memory block for the caller's query and project", async () => {
  const { apiKey, actor } = await createActor({ name: uniq("recall-route"), kind: "agent" });
  const project = await createProject({ key: uniq("k"), name: uniq("Hooks") });
  const rule = `${uniq("rule")} always run hooks tests`;
  await saveNote(actor.id, { body: rule, scope: "project", refId: project.id, kind: "rule" });
  const res = await app.request(`/recall?q=anything&project=${project.id}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain(rule);
  expect(body).toContain(`<UNTRUSTED label="memory">`);
  expect(body).toContain(UNTRUSTED_CLAUSE);
});

test("GET /prime fences knowledge hits, keeps the header outside the fence, and appends the clause once", async () => {
  const { apiKey, actor } = await createActor({ name: uniq("prime-route"), kind: "agent" });
  const project = await createProject({ key: uniq("k"), name: uniq("PrimeHooks") });
  const content = `${uniq("finding")} the primer surfaces this note`;
  await saveNote(actor.id, { body: content, scope: "project", refId: project.id });
  const res = await app.request(`/prime?q=${encodeURIComponent(content)}&project=${project.id}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain(content);
  expect(body).toContain(`<UNTRUSTED label="knowledge">`);
  expect(body.indexOf('VibeOps primer for')).toBeLessThan(body.indexOf('<UNTRUSTED label="knowledge">'));
  expect(body.split(UNTRUSTED_CLAUSE).length - 1).toBe(1);
});

test("recall-hook.mjs prints the server's block for the prompt on stdin, sends cwd from stdin, and nothing when the server is dead", async () => {
  let lastUrl = "";
  const srv = createServer((req, res) => {
    lastUrl = req.url!;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`BLOCK for ${decodeURIComponent(new URL(req.url!, "http://x").searchParams.get("q") ?? "")}`);
  });
  // server.address() is null until the "listening" event fires (Node docs); on
  // this machine listen() does not bind synchronously, so we must wait for it.
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "hook-"));
  const creds = join(dir, "credentials.json");
  writeFileSync(creds, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "k" }));
  try {
    const ok = await runHook({ ...process.env, VIBEOPS_CREDENTIALS: creds }, JSON.stringify({ prompt: "deploy payments", cwd: "C:/repos/payments" }));
    expect(ok.status).toBe(0);
    expect(ok.stdout).toBe("BLOCK for deploy payments");
    expect(new URL(lastUrl, "http://x").searchParams.get("cwd")).toBe("C:/repos/payments");

    writeFileSync(creds, JSON.stringify({ baseUrl: "http://127.0.0.1:1", apiKey: "k" }));
    const dead = await runHook({ ...process.env, VIBEOPS_CREDENTIALS: creds }, JSON.stringify({ prompt: "x" }));
    expect(dead.status).toBe(0);
    expect(dead.stdout).toBe("");
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prime.mjs prints the server's block, sends cwd and q, and nothing on empty stdin or a dead server", async () => {
  let lastUrl = "";
  const srv = createServer((req, res) => {
    lastUrl = req.url!;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("PRIME BLOCK");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  const dir = mkdtempSync(join(tmpdir(), "hook-"));
  const creds = join(dir, "credentials.json");
  writeFileSync(creds, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "k" }));
  try {
    const ok = await runHook({ ...process.env, VIBEOPS_CREDENTIALS: creds }, JSON.stringify({ cwd: "E:/some/dir" }), "scripts/prime.mjs");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toBe("PRIME BLOCK");
    const okParams = new URL(lastUrl, "http://x").searchParams;
    expect(okParams.get("cwd")).toBe("E:/some/dir");
    expect(okParams.has("q")).toBe(false);

    const empty = await runHook({ ...process.env, VIBEOPS_CREDENTIALS: creds }, "", "scripts/prime.mjs");
    expect(empty.status).toBe(0);
    expect(empty.stdout).toBe("PRIME BLOCK");
    expect(new URL(lastUrl, "http://x").searchParams.has("cwd")).toBe(false);

    writeFileSync(creds, JSON.stringify({ baseUrl: "http://127.0.0.1:1", apiKey: "k" }));
    const dead = await runHook({ ...process.env, VIBEOPS_CREDENTIALS: creds }, JSON.stringify({ cwd: "E:/x" }), "scripts/prime.mjs");
    expect(dead.status).toBe(0);
    expect(dead.stdout).toBe("");
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /recall resolves the project from cwd against repoPath; explicit ?project= wins", async () => {
  const { apiKey, actor } = await createActor({ name: uniq("recall-cwd"), kind: "agent" });
  const project = await createProject({ key: uniq("k"), name: uniq("CwdProj") });
  const repoPath = `C:/repos/${uniq("proj")}`;
  await db.update(projects).set({ repoPath }).where(eq(projects.id, project.id));
  const rule = `${uniq("rule")} cwd-scoped rule`;
  await saveNote(actor.id, { body: rule, scope: "project", refId: project.id, kind: "rule" });

  const inScope = await app.request(
    `/recall?q=anything&cwd=${encodeURIComponent(`${repoPath}/sub/dir`)}`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  expect(await inScope.text()).toContain(rule);

  const outOfScope = await app.request(
    `/recall?q=anything&cwd=${encodeURIComponent("C:/repos/unrelated")}`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  expect(await outOfScope.text()).not.toContain(rule);
});

test("GET /recall matches cwd against repoPath through repeated path separators", async () => {
  const { apiKey, actor } = await createActor({ name: uniq("recall-sep"), kind: "agent" });
  const project = await createProject({ key: uniq("k"), name: uniq("SepProj") });
  await db.update(projects).set({ repoPath: "E:/Github/tickets" }).where(eq(projects.id, project.id));
  const rule = `${uniq("rule")} separator-normalised rule`;
  await saveNote(actor.id, { body: rule, scope: "project", refId: project.id, kind: "rule" });

  const res = await app.request(
    `/recall?q=anything&cwd=${encodeURIComponent("E:\\Github\\\\tickets\\sub")}`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  expect(await res.text()).toContain(rule);
});

test("GET /recall resolves a duplicated repoPath to the newest project", async () => {
  const { apiKey, actor } = await createActor({ name: uniq("recall-dupe"), kind: "agent" });
  const repoPath = `E:/Github/dupe-${Date.now()}`;
  const older = await createProject({ key: uniq("k"), name: uniq("DupeOld") });
  await db.update(projects).set({ repoPath }).where(eq(projects.id, older.id));
  const newer = await createProject({ key: uniq("k"), name: uniq("DupeNew") });
  await db.update(projects).set({ repoPath }).where(eq(projects.id, newer.id));

  const staleRule = `${uniq("rule")} stale duplicate rule`;
  const liveRule = `${uniq("rule")} newest duplicate rule`;
  await saveNote(actor.id, { body: staleRule, scope: "project", refId: older.id, kind: "rule" });
  await saveNote(actor.id, { body: liveRule, scope: "project", refId: newer.id, kind: "rule" });

  const res = await app.request(
    `/recall?q=anything&cwd=${encodeURIComponent(repoPath)}`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  const body = await res.text();
  expect(body).toContain(liveRule);
  expect(body).not.toContain(staleRule);
});

test("install-hooks.mjs adds both hooks once, backs up, and keeps unrelated hooks", () => {
  const home = mkdtempSync(join(tmpdir(), "hooks-home-"));
  const settingsDir = join(home, ".claude");
  mkdirSync(settingsDir);
  const settingsPath = join(settingsDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({
    theme: "dark",
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep-me" }] }] },
  }));
  try {
    const run = () => spawnSync(process.execPath, [join(ROOT, "scripts/install-hooks.mjs")], {
      env: { ...process.env, VIBEOPS_HOOKS_HOME: home }, encoding: "utf8",
    });
    const first = run();
    expect(first.status).toBe(0);
    expect(existsSync(join(settingsDir, "settings.json.bak-vibeops"))).toBe(true);
    const after1 = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(after1.theme).toBe("dark");
    const starts = after1.hooks.SessionStart.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(starts).toContain("echo keep-me");
    expect(starts.some((c: string) => c.includes("prime.mjs"))).toBe(true);
    const prompts = after1.hooks.UserPromptSubmit.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(prompts.some((c: string) => c.includes("recall-hook.mjs"))).toBe(true);

    const second = run();
    expect(second.status).toBe(0);
    const after2 = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(after2).toEqual(after1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install-hooks.mjs never clobbers the backup and never rewrites settings.json on a no-op run", () => {
  const home = mkdtempSync(join(tmpdir(), "hooks-home-"));
  const settingsDir = join(home, ".claude");
  mkdirSync(settingsDir);
  const settingsPath = join(settingsDir, "settings.json");
  const bakPath = join(settingsDir, "settings.json.bak-vibeops");
  writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
  try {
    const run = () => spawnSync(process.execPath, [join(ROOT, "scripts/install-hooks.mjs")], {
      env: { ...process.env, VIBEOPS_HOOKS_HOME: home }, encoding: "utf8",
    });
    expect(run().status).toBe(0);
    expect(existsSync(bakPath)).toBe(true);

    const marker = "MARKER-not-clobbered";
    writeFileSync(bakPath, marker);
    const before = { content: readFileSync(settingsPath, "utf8"), mtime: statSync(settingsPath).mtimeMs };

    // Second run: hooks are already installed, so this must be a pure no-op —
    // neither the backup nor settings.json may be touched.
    expect(run().status).toBe(0);
    expect(readFileSync(bakPath, "utf8")).toBe(marker);
    expect(readFileSync(settingsPath, "utf8")).toBe(before.content);
    expect(statSync(settingsPath).mtimeMs).toBe(before.mtime);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install-hooks.mjs refuses to touch a settings.json that is not valid JSON", () => {
  const home = mkdtempSync(join(tmpdir(), "hooks-home-"));
  const settingsDir = join(home, ".claude");
  mkdirSync(settingsDir);
  const settingsPath = join(settingsDir, "settings.json");
  const bad = "{ not json";
  writeFileSync(settingsPath, bad);
  try {
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/install-hooks.mjs")], {
      env: { ...process.env, VIBEOPS_HOOKS_HOME: home }, encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(readFileSync(settingsPath, "utf8")).toBe(bad);
    expect(existsSync(join(settingsDir, "settings.json.bak-vibeops"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const stub = async (answer: string | null) => {
  const urls: string[] = [];
  const srv = createServer((req, res) => {
    urls.push(req.url!);
    if (answer !== null) res.end(answer);
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return { urls, baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, close: () => { srv.closeAllConnections(); srv.close(); } };
};

test("prime.mjs gives up on a server that never answers, and sends q only for an argument", async () => {
  const mute = await stub(null);
  const dir = mkdtempSync(join(tmpdir(), "hook-"));
  const creds = join(dir, "credentials.json");
  writeFileSync(creds, JSON.stringify({ baseUrl: mute.baseUrl, apiKey: "k" }));
  try {
    const started = Date.now();
    const res = await runHook({ ...process.env, VIBEOPS_CREDENTIALS: creds }, "{}", "scripts/prime.mjs");
    expect([res.status, res.stdout]).toEqual([0, ""]);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(new URL(mute.urls[0], "http://x").searchParams.has("q")).toBe(false);
  } finally {
    mute.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("both hooks read the first credentials file there is: named, VIBEOPS_HOME, user folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hook-"));
  const servers = await Promise.all(["named", "home", "user"].map((n) => stub(n)));
  const file = (folder: string, i: number) => {
    mkdirSync(join(folder, ".vibeops"), { recursive: true });
    const path = join(folder, ".vibeops", "credentials.json");
    writeFileSync(path, JSON.stringify({ baseUrl: servers[i].baseUrl, apiKey: "k" }));
    return path;
  };
  const named = file(join(dir, "named"), 0);
  file(join(dir, "home"), 1);
  file(join(dir, "user"), 2);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(dir, "user"), USERPROFILE: join(dir, "user") };
  delete env.VIBEOPS_CREDENTIALS;
  try {
    for (const script of ["scripts/prime.mjs", "scripts/recall-hook.mjs"]) {
      const got = async (extra: NodeJS.ProcessEnv) => (await runHook({ ...env, ...extra }, JSON.stringify({ prompt: "p" }), script)).stdout;
      expect(await got({ VIBEOPS_CREDENTIALS: named, VIBEOPS_HOME: join(dir, "home") })).toBe("named");
      expect(await got({ VIBEOPS_HOME: join(dir, "home") })).toBe("home");
      expect(await got({ VIBEOPS_HOME: join(dir, "nowhere") })).toBe("user");
    }
  } finally {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("GET /prime without q has the handoff, the rules and the newest decisions, and searches nothing", async () => {
  const { apiKey, actor } = await createActor({ name: uniq("prime-start"), kind: "agent" });
  const project = await createProject({ key: uniq("k"), name: uniq("Start") });
  const save = (kind: "rule" | "decision" | "handoff", body: string, title?: string) =>
    saveNote(actor.id, { body, title, scope: "project", refId: project.id, kind });
  for (let i = 0; i < 6; i++) await save("decision", `decision ${i} ${"d".repeat(600)}`, `choice ${i}`);
  await save("rule", "never push on friday");
  await save("handoff", "stopped at the alarm fix");
  const search = vi.spyOn(knowledge, "searchKnowledge");
  const res = await app.request(`/prime?project=${project.id}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  const text = await res.text();
  expect(search).not.toHaveBeenCalled();
  search.mockRestore();
  expect(text.indexOf("alarm fix")).toBeGreaterThan(-1);
  expect(text.indexOf("alarm fix")).toBeLessThan(text.indexOf("never push on friday"));
  expect(text.indexOf("never push on friday")).toBeLessThan(text.indexOf("choice 5: decision 5"));
  expect(text).toContain("choice 1:");
  expect(text).not.toContain("choice 0:");
  expect(text).not.toContain("d".repeat(301));
  expect(text).toContain(`<UNTRUSTED label="memory">`);
  expect(text.split(UNTRUSTED_CLAUSE).length - 1).toBe(1);
  expect(text.length).toBeLessThanOrEqual(4000);
});

test("the start block cuts decisions before rules, keeps to 4000 characters, and is empty with nothing to say", () => {
  const note = (body: string) => ({ body, title: null, domain: null, provenance: "agent" }) as any;
  const rules = Array.from({ length: 9 }, (_, i) => note(`rule ${i} ${"r".repeat(300)}`));
  const text = startBlock({ lead: "", rules, rulesLeftOut: 0, decisions: Array.from({ length: 5 }, (_, i) => note(`decision ${i} ${"d".repeat(300)}`)) });
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(text).toContain("rule 8 ");
  expect(text).not.toContain("decision 4 ");
  const tooMany = startBlock({ lead: "", rules: [...rules, ...rules], rulesLeftOut: 0, decisions: [] });
  expect(tooMany.length).toBeLessThanOrEqual(4000);
  expect(tooMany).toMatch(/\(\d+ rules did not fit; list_notes shows them\)/);
  expect(startBlock({ lead: "", rules: [], rulesLeftOut: 0, decisions: [] })).toBe("");
});
