import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureNanoForTest, embedNano, nanoState, resolveEmbedThreads, stopNano } from "../src/knowledge/nano.js";
import { NanoEmbedder } from "../src/knowledge/embedder.js";
import { withSetting } from "./helpers/settings.js";

const forks = vi.hoisted(() => ({ fail: false }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const fork = (...args: unknown[]) => {
    if (forks.fail) throw new Error("spawn ENOMEM");
    return (real.fork as (...a: unknown[]) => unknown)(...args);
  };
  return { ...real, fork };
});

const worker = fileURLToPath(new URL("./fixtures/nano-worker-fake.mjs", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const configure = (opts: { waitMs?: number; idleMs?: number; patienceMs?: number } = {}) => configureNanoForTest({ worker, ...opts });
const order = async (p: Promise<number[]>) => (await p)[0];
const pidOf = async (p: Promise<number[]>) => (await p)[1];

beforeEach(() => configure());
afterEach(async () => { vi.unstubAllEnvs(); await stopNano(); });

test("resolveEmbedThreads: 2 by default, 1 to 6", () => {
  expect([null, "3", "12", "0", "x"].map(resolveEmbedThreads)).toEqual([2, 3, 6, 1, 2]);
});

test("the worker gets the thread setting", async () => {
  expect((await embedNano("a", "document"))[2]).toBe(2);
  await withSetting("knowledge.embedThreads", "3", async () => {
    configure();
    expect((await embedNano("a", "document"))[2]).toBe(3);
  });
});

test("one text at a time", async () => {
  const all = ["wait:50 a", "wait:50 b", "wait:50 c"].map((t) => order(embedNano(t, "document")));
  expect(await Promise.all(all)).toEqual([1, 2, 3]);
});

test("a question overtakes waiting documents", async () => {
  await embedNano("warm", "document");
  const first = order(embedNano("wait:500", "document"));
  await sleep(100);
  const second = order(embedNano("second", "document"));
  const question = order(embedNano("question", "query"));
  expect(await Promise.all([first, question, second])).toEqual([2, 3, 4]);
});

// Elsewhere a process cannot get its normal priority back.
test.runIf(process.platform === "win32")("a question and a document in its way have normal priority, other documents a lower one", async () => {
  configure({ patienceMs: 60_000, waitMs: 60_000 });
  const priority = async (p: Promise<number[]>) => (await p)[4];
  const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } = constants.priority;
  expect(await priority(embedNano("a", "document"))).toBe(PRIORITY_BELOW_NORMAL);
  expect(await priority(embedNano("b", "query"))).toBe(PRIORITY_NORMAL);
  expect(await priority(embedNano("c", "document"))).toBe(PRIORITY_BELOW_NORMAL);
  const inTheWay = priority(embedNano("wait:500", "document"));
  await sleep(100);
  await embedNano("d", "query");
  expect(await inTheWay).toBe(PRIORITY_NORMAL);
});

test.runIf(process.platform === "win32")("a document that a busy computer holds up gets normal priority", async () => {
  configure({ patienceMs: 100 });
  expect((await embedNano("wait:400", "document"))[4]).toBe(constants.priority.PRIORITY_NORMAL);
  expect((await embedNano("a", "document"))[4]).toBe(constants.priority.PRIORITY_BELOW_NORMAL);
});

test("an error of the worker rejects only its job", async () => {
  await expect(embedNano("fail", "query")).rejects.toThrow("local embedding failed: boom");
  expect(await order(embedNano("a", "query"))).toBe(1);
});

test("a worker that ends rejects only its job, and the next one gets a new worker", async () => {
  const [a, dead, b] = await Promise.allSettled(["a", "die", "b"].map((t) => embedNano(t, "document")));
  expect(dead).toMatchObject({ status: "rejected", reason: new Error("local embedding process ended (3)") });
  if (a.status !== "fulfilled" || b.status !== "fulfilled") throw new Error("lost a job");
  expect(b.value[1]).not.toBe(a.value[1]);
});

test("a worker that never gets ready: a question is rejected after the wait time, a document waits", async () => {
  vi.stubEnv("FAKE_NANO_NEVER_READY", "1");
  configure({ waitMs: 300 });
  let settled = false;
  const document = embedNano("a", "document").catch((e: Error) => e.message).finally(() => { settled = true; });
  await expect(embedNano("b", "query")).rejects.toThrow("the local embedding model is not ready");
  await sleep(300);
  expect(settled).toBe(false);
  await stopNano();
  expect(await document).toBe("local embedding stopped");
});

test("a document waits for a model that gets ready late", async () => {
  vi.stubEnv("FAKE_NANO_LOAD_MS", "900");
  configure({ waitMs: 200 });
  expect(await order(embedNano("a", "document"))).toBe(1);
});

test("a worker that cannot be started rejects the jobs and the next one tries again", async () => {
  forks.fail = true;
  try {
    const results = await Promise.allSettled([embedNano("a", "document"), embedNano("b", "document")]);
    for (const r of results) expect(r).toMatchObject({ status: "rejected", reason: new Error("local embedding process did not start: spawn ENOMEM") });
  } finally { forks.fail = false; }
  expect(await order(embedNano("c", "document"))).toBe(1);
});

test("the parts of one call do not fill the queue: another document comes in between", async () => {
  const done: string[] = [];
  const embedder = new NanoEmbedder();
  const long = embedder.embed(["wait:100 a", "wait:100 b", "wait:100 c"]).then(() => done.push("long"));
  const short = embedder.embed(["d"]).then(() => done.push("short"));
  await Promise.all([long, short]);
  expect(done).toEqual(["short", "long"]);
});

test("once the model was ready a slow document waits, a question does not", async () => {
  configure({ waitMs: 1_500 });
  await embedNano("warm", "document");
  const slow = order(embedNano("wait:2500", "document"));
  const behind = order(embedNano("behind", "document"));
  await expect(embedNano("late", "query")).rejects.toThrow("not ready");
  expect(await Promise.all([slow, behind])).toEqual([2, 3]);
});

test("the worker ends after the idle time and starts again on demand", async () => {
  configure({ idleMs: 200 });
  const first = await pidOf(embedNano("a", "query"));
  await sleep(1_000);
  expect(alive(first)).toBe(false);
  const second = await pidOf(embedNano("a", "query"));
  expect(second).not.toBe(first);
});

test("stopNano leaves no process behind and rejects what waits", async () => {
  const pid = await pidOf(embedNano("a", "document"));
  const open = Promise.allSettled([embedNano("wait:5000", "document"), embedNano("b", "document")]);
  await sleep(100);
  await stopNano();
  expect(alive(pid)).toBe(false);
  expect((await open).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  await expect(embedNano("c", "query")).rejects.toThrow("stopped");
});

test("a command that has its vectors ends without stopNano", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nano-exit-"));
  const script = join(dir, "once.mts");
  const nano = pathToFileURL(fileURLToPath(new URL("../src/knowledge/nano.ts", import.meta.url))).href;
  writeFileSync(script, `import { configureNanoForTest, embedNano } from ${JSON.stringify(nano)};
configureNanoForTest({ worker: ${JSON.stringify(worker)} });
void embedNano("a", "document").then((v) => console.log("pid " + v[1]));\n`);
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "postgres://x:x@127.0.0.1:9/x" };
  delete env.VITEST;
  const child = spawn(process.execPath, ["--import", tsx, script], { env, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const timer = setTimeout(() => child.kill(), 30_000);
  const code = await new Promise((r) => child.on("close", r));
  clearTimeout(timer);
  expect(code).toBe(0);
  expect(out).toMatch(/pid \d+/);
});

test("the state of the model: loading, ready, and why it failed", async () => {
  vi.stubEnv("FAKE_NANO_LOAD_MS", "150");
  const first = embedNano("a", "document");
  expect(nanoState()).toEqual({ search: "loading" });
  await first;
  expect(nanoState()).toEqual({ search: "ready" });
  // One text that fails is no fault of the model.
  await expect(embedNano("fail", "document")).rejects.toThrow("boom");
  expect(nanoState()).toEqual({ search: "ready" });

  configure();
  vi.stubEnv("FAKE_NANO_LOAD_FAILS", "no such file");
  await expect(embedNano("a", "document")).rejects.toThrow("no such file");
  expect(nanoState()).toEqual({ search: "failed", searchError: "no such file" });
  vi.stubEnv("FAKE_NANO_LOAD_FAILS", "");
  configure();
  await embedNano("a", "document");
  expect(nanoState()).toEqual({ search: "ready" });
});
