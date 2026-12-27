import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { and, eq, inArray } from "drizzle-orm";
import { startPipeline, getRunOutput } from "../src/forge/runs.js";
import * as acceptanceMod from "../src/forge/acceptance.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import { withSetting } from "./helpers/settings.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";
vi.setConfig({ testTimeout: 60_000 });

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");
const OLD = "tests/old.test.ts";
const OLD_TITLE = "old still works";
const PLAN = "1. do the thing\nTouches: forge-made.txt, src/lib.ts\nACCEPTANCE-TEST: tests/a.test.ts::does the thing";
const red = { command: "npx vitest run", code: 1, tail: "boom", timedOut: false };
const green = { command: "npx vitest run", code: 0, tail: "", timedOut: false };
const picks = { planAgent: "fake", workAgent: "fake", reviewAgent: "fake" };

const made: string[] = [];

// A folder with the given files, tracked by git (ls-files lists them), for the finder.
function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "forge-related-find-"));
  made.push(root);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

const changed = (...paths: string[]) => paths.map((path) => ({ status: "M", path }));

describe("related test finder", () => {
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("finds a test that imports a changed file by from, import(), vi.mock or require", async () => {
    const root = repoWith({
      "tests/from.test.ts": 'import { a } from "../src/a.js";\n',
      "tests/dyn.test.ts": 'const m = await import("../src/b");\n',
      "tests/mock.test.ts": 'vi.mock("../src/c", () => ({}));\n',
      "tests/req.test.ts": 'const d = require("../src/d");\n',
      "tests/none.test.ts": 'import { x } from "vitest";\n',
    });
    const res = await acceptanceMod.relatedTestPaths(root, changed("src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"), "tests/acc.test.ts", "tests");
    expect(res).toEqual({ paths: ["dyn.test.ts", "from.test.ts", "mock.test.ts", "req.test.ts"], left: 0 });
  });

  it("matches .js to a .ts file, and a folder to its index", async () => {
    const root = repoWith({
      "tests/ext.test.ts": 'import { a } from "../src/a.js";\n',
      "tests/folder.test.ts": 'import { l } from "../src/lib";\n',
      "tests/folder-js.test.ts": 'import { l } from "../src/lib/index.js";\n',
      "tests/no-match.test.ts": 'import { q } from "../src/libx";\n',
    });
    const res = await acceptanceMod.relatedTestPaths(root, changed("src/a.ts", "src/lib/index.ts"), "tests/acc.test.ts", "tests");
    expect(res.paths).toEqual(["ext.test.ts", "folder-js.test.ts", "folder.test.ts"]);
  });

  it("finds a test that names the path of a changed file in its text", async () => {
    const root = repoWith({
      "tests/drizzle-journal.test.ts": 'const journal = readFileSync("drizzle/meta/_journal.json", "utf8");\n',
    });
    const res = await acceptanceMod.relatedTestPaths(root, changed("drizzle/meta/_journal.json"), "tests/acc.test.ts", "tests");
    expect(res.paths).toEqual(["drizzle-journal.test.ts"]);
  });

  it("leaves out a changed test, the acceptance file and a test in another folder", async () => {
    const root = repoWith({
      "tests/acc.test.ts": 'import { a } from "../src/a.js";\n',
      "tests/changed.test.ts": 'import { a } from "../src/a.js";\n',
      "tests/keep.test.ts": 'import { a } from "../src/a.js";\n',
      "e2e/elsewhere.test.ts": 'import { a } from "../src/a.js";\n',
    });
    const res = await acceptanceMod.relatedTestPaths(root, changed("tests/changed.test.ts", "src/a.ts"), "tests/acc.test.ts", "tests");
    expect(res.paths).toEqual(["keep.test.ts"]);
  });

  it("orders by the number of changed files used, then by name", async () => {
    const root = repoWith({
      "tests/z.test.ts": 'import { a } from "../src/a.js";\nimport { b } from "../src/b.js";\n',
      "tests/m.test.ts": 'import { a } from "../src/a.js";\n',
      "tests/b-one.test.ts": 'import { b } from "../src/b.js";\n',
    });
    const res = await acceptanceMod.relatedTestPaths(root, changed("src/a.ts", "src/b.ts"), "tests/acc.test.ts", "tests");
    expect(res.paths).toEqual(["z.test.ts", "b-one.test.ts", "m.test.ts"]);
  });

  it("gives at most 20 files and says how many were left out", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) files[`tests/t${String(i).padStart(2, "0")}.test.ts`] = 'import { a } from "../src/a.js";\n';
    const root = repoWith(files);
    const res = await acceptanceMod.relatedTestPaths(root, changed("src/a.ts"), "tests/acc.test.ts", "tests");
    expect(res.paths).toHaveLength(20);
    expect(res.paths[0]).toBe("t00.test.ts");
    expect(res.left).toBe(5);
  });
});

// Pipeline: a small project in a sandbox; runAcceptanceTest and failingTests are spied, the rest is the real run.
const unpauseFakeLane = () => db.update(forgeRuns).set({ finishedAt: new Date(0) })
  .where(and(eq(forgeRuns.workAgent, "fake"), inArray(forgeRuns.cause, ["planner", "crash", "usage_limit"])));
const realDiskRead = diskSpaceReader.read;

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-related-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "readme.md"), "base\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
  writeFileSync(join(dir, "src", "lib.ts"), "export const value = 1;\n");
  writeFileSync(join(dir, OLD), `import { value } from "../src/lib.js";\nit("${OLD_TITLE}", () => {});\n`);
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

async function start(name: string) {
  const { actorId, ticket } = await seedTicket(name);
  await addComment(actorId, ticket.id, PLAN, "plan");
  await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
  return { actorId, ticket };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
let counterFile: string;
let cwdOut: string;

beforeEach(async () => { await unpauseFakeLane(); });
afterEach(async () => { await unpauseFakeLane(); });

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-related-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-related-ctr-"));
  counterFile = join(counterDir, "counter.txt");
  cwdOut = join(counterDir, "cwd.txt");
  process.env.FAKE_CWD_OUT = cwdOut;
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.FAKE_CWD_OUT;
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE;
  delete process.env.FAKE_WRITE_PATH;
  diskSpaceReader.read = realDiskRead;
  vi.restoreAllMocks();
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(counterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function relayConfig(): RelayConfig {
  return {
    workdir,
    agents: {
      fake: {
        cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
        roles: ["plan", "work", "review"],
        models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
      },
    },
  };
}

// The worker's edit of src/lib.ts (FAKE_WRITE_PATH) breaks the old test; the base source does not.
function setScript(script: string): void {
  process.env.FAKE_SCRIPT = script;
  process.env.FAKE_COUNTER_FILE = counterFile;
  process.env.FAKE_WRITE = "1";
  process.env.FAKE_WRITE_PATH = "src/lib.ts";
}

const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

// Persistence is fire-and-forget; poll the row instead of racing it.
async function waitForPersistedRun(runId: string, timeoutMs = 20_000) {
  const start = Date.now();
  for (;;) {
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    if (row && row.status !== "running") return row;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for persisted run ${runId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const broken = (cwd: string) => readFileSync(join(cwd, "src", "lib.ts"), "utf8").includes("edited by fake agent");

// The acceptance file passes; the old test fails whenever `isBroken` says so.
function spyFailingTests(isBroken: (cwd: string) => boolean) {
  return vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (cwd, paths) => {
    if (!paths.includes(OLD)) return { failed: [], passed: 4 };
    const failed = isBroken(cwd) ? [{ path: OLD, title: OLD_TITLE, fullName: OLD_TITLE, message: "expected 2 to be 1" }] : [];
    return { failed, passed: 3 };
  });
}

describe("related tests in the whole-file gate", () => {
  it("an old test that breaks through the change refuses the work after one repair and names the test", async () => {
    const { actorId, ticket } = await start("Related test breaks");
    const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    const whole = spyFailingTests(broken);
    setScript("work,work");
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("rejected");
    expect(persisted.cause).toBe("acceptance_test");
    expect(persisted.causeDetail).toBe("1 other test fails on the work branch: old still works");
    expect(modes()).toEqual(["work", "work"]);
    expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("related tests: 1 failed: old still works");
    const reviews = (await listComments(ticket.id)).filter((c) => c.kind === "review");
    expect(reviews).toHaveLength(1);
    expect(reviews[0].body).toContain(`${OLD}: ${OLD_TITLE}`);
    whole.mockRestore();
    acc.mockRestore();
  });

  it("a repair that makes the old test green passes", async () => {
    const { actorId, ticket } = await start("Related test repaired");
    let fixed = false;
    let runs = 0;
    // The third check runs after the repair: from then on the old test passes.
    const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockImplementation(async () => {
      runs += 1;
      if (runs === 3) fixed = true;
      return runs % 2 === 1 ? red : green;
    });
    const whole = spyFailingTests((cwd) => !fixed && broken(cwd));
    setScript("work,work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    expect(modes()).toEqual(["work", "work", "review-pass"]);
    expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("related tests: 1 files, 3 passed");
    whole.mockRestore();
    acc.mockRestore();
  });

  it("an old test that was red before the change only gets a line", async () => {
    const { actorId, ticket } = await start("Related red before");
    const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    const whole = spyFailingTests(() => true);
    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("already red before: old still works");
    expect(chunk).toContain("related tests: 1 files, 3 passed, 1 already red before");
    whole.mockRestore();
    acc.mockRestore();
  });

  it("a second part that runs too long gives only a line and never refuses", async () => {
    const { actorId, ticket } = await start("Related timed out");
    const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (_cwd, paths) =>
      paths.includes(OLD) ? { failed: [], passed: 0, why: "timed out" } : { failed: [], passed: 4 });
    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("related tests: not finished in time (1 files)");
    const relatedCall = whole.mock.calls.find(([, paths]) => paths.includes(OLD));
    expect(relatedCall?.[3]).toBeGreaterThan(acceptanceMod.RELATED_TIMEOUT_MS - 10_000);
    expect(relatedCall?.[3]).toBeLessThanOrEqual(acceptanceMod.RELATED_TIMEOUT_MS);
    whole.mockRestore();
    acc.mockRestore();
  });

  it("a folder with slow tests leaves time for the folders after it", () => {
    const minutes = (n: number) => n * 60_000;
    expect(acceptanceMod.relatedShare(minutes(5), 0)).toBe(minutes(5));
    expect(acceptanceMod.relatedShare(minutes(5), 1)).toBe(minutes(3.5));
    expect(acceptanceMod.relatedShare(minutes(5), 4)).toBe(minutes(1));
    expect(acceptanceMod.relatedShare(minutes(1), 1)).toBe(minutes(0.5));
  });

  it("a slow file costs only the group it runs in", async () => {
    for (let i = 1; i <= 8; i++) writeFileSync(join(workdir, "tests", `user-${i}.test.ts`), `import { value } from "../src/lib.js";\nit("u${i}", () => {});\n`);
    execFileSync("git", ["add", "-A"], { cwd: workdir });
    execFileSync("git", ["commit", "-m", "more tests"], { cwd: workdir });
    const { actorId, ticket } = await start("Related with a slow file");
    const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (_cwd, paths) =>
      paths.some((p) => p.endsWith("user-5.test.ts")) ? { failed: [], passed: 0, why: "timed out" } : { failed: [], passed: paths.length * 2 });
    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
    expect((await waitForPersistedRun(runId)).status).toBe("passed");
    expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("related tests: 5 of 9 files, 10 passed");
    whole.mockRestore();
    acc.mockRestore();
  });

  it("the setting off gives no related run and no line", async () => {
    const { actorId, ticket } = await start("Related switched off");
    const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    const whole = spyFailingTests(broken);
    setScript("work,review-pass");
    await withSetting(`forge.relatedTests.${ticket.projectId}`, "off", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("passed");
      expect(getRunOutput(runId, 0)?.chunk ?? "").not.toContain("related tests");
    });
    expect(whole.mock.calls.some(([, paths]) => paths.includes(OLD))).toBe(false);
    whole.mockRestore();
    acc.mockRestore();
  });
});
