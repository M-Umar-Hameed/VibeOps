import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureNanoForTest, embedNano, resolveEmbedThreads, stopNano } from "../src/knowledge/nano.js";
import { withSetting } from "./helpers/settings.js";

const worker = fileURLToPath(new URL("./fixtures/nano-worker-fake.mjs", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const configure = (opts: { waitMs?: number; idleMs?: number } = {}) => configureNanoForTest({ worker, ...opts });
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

test("a worker that never gets ready: question and document are rejected after the wait time", async () => {
  vi.stubEnv("FAKE_NANO_NEVER_READY", "1");
  configure({ waitMs: 300 });
  const results = await Promise.allSettled([embedNano("a", "document"), embedNano("b", "query")]);
  for (const r of results) expect(r).toMatchObject({ status: "rejected", reason: new Error("the local embedding model is not ready") });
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
