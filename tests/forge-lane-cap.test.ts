import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  startPipeline,
  stopRun,
  awaitRun,
  resolveLaneMaxActive,
} from "../src/forge/runs.js";
import { diskSpaceReader } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { ConflictError } from "../src/services/errors.js";
import { withSetting } from "./helpers/settings.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-lane-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("lane-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("lane-proj"), name: "Forge Lane" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string;
let sandboxRoot: string;
let counterDir: string;
const realDiskRead = diskSpaceReader.read;

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-lane-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  counterDir = mkdtempSync(join(tmpdir(), "forge-lane-ctr-"));
  diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  diskSpaceReader.read = realDiskRead;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(counterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function laneConfig(counterTag: string): RelayConfig {
  const makeAgent = (lane: string) => ({
    cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
    roles: ["plan", "work", "review"],
    models: [{ name: "fast", tier: "free" as const, quality: 2 }],
    env: {
      FAKE_SCRIPT: "plan-hang",
      FAKE_COUNTER_FILE: join(counterDir, `${counterTag}-${lane}.txt`),
    },
  });
  return {
    workdir,
    agents: {
      deepseek: makeAgent("deepseek"),
      qwen: makeAgent("qwen"),
      fake: makeAgent("fake"),
    },
  };
}

describe("resolveLaneMaxActive", () => {
  it("defaults deepseek and qwen to 1 and other lanes to Infinity", () => {
    expect(resolveLaneMaxActive(null, "deepseek")).toBe(1);
    expect(resolveLaneMaxActive(null, "qwen")).toBe(1);
    expect(resolveLaneMaxActive(null, "fake")).toBe(Infinity);
    expect(resolveLaneMaxActive(null, "claude")).toBe(Infinity);
  });

  it("falls back to defaults on empty, malformed, or non-object JSON", () => {
    for (const bad of ["", "{bad", "[]", "123", "null", '"deepseek"']) {
      expect(resolveLaneMaxActive(bad, "deepseek")).toBe(1);
      expect(resolveLaneMaxActive(bad, "qwen")).toBe(1);
      expect(resolveLaneMaxActive(bad, "fake")).toBe(Infinity);
    }
  });

  it("applies positive integer overrides per lane and keeps defaults for others", () => {
    const raw = JSON.stringify({ deepseek: 2, fake: 1 });
    expect(resolveLaneMaxActive(raw, "deepseek")).toBe(2);
    expect(resolveLaneMaxActive(raw, "fake")).toBe(1);
    expect(resolveLaneMaxActive(raw, "qwen")).toBe(1);
    expect(resolveLaneMaxActive(raw, "claude")).toBe(Infinity);
  });

  it("ignores non-positive, non-integer, non-number overrides and prototype keys", () => {
    const raw = JSON.stringify({ deepseek: 0, qwen: -2, fake: 1.5, claude: "2" });
    expect(resolveLaneMaxActive(raw, "deepseek")).toBe(1);
    expect(resolveLaneMaxActive(raw, "qwen")).toBe(1);
    expect(resolveLaneMaxActive(raw, "fake")).toBe(Infinity);
    expect(resolveLaneMaxActive(raw, "claude")).toBe(Infinity);
    expect(resolveLaneMaxActive(null, "toString")).toBe(Infinity);
    expect(resolveLaneMaxActive('{"deepseek":1}', "toString")).toBe(Infinity);
  });

  it("uses local flag on relay agents and allows setting overrides", () => {
    const agents = {
      mine: { cmd: ["x"], roles: ["work"], local: true },
      hosted: { cmd: ["y"], roles: ["work"] },
      deepseek: { cmd: ["z"], roles: ["work"], local: false },
    };
    expect(resolveLaneMaxActive(null, "mine", agents)).toBe(1);
    expect(resolveLaneMaxActive(null, "hosted", agents)).toBe(Infinity);
    expect(resolveLaneMaxActive(JSON.stringify({ mine: 3 }), "mine", agents)).toBe(3);
    expect(resolveLaneMaxActive(null, "deepseek", agents)).toBe(Infinity);
  });
});

describe("startPipeline per-lane concurrency cap", () => {
  it("rejects a second concurrent deepseek run with ConflictError while allowing fake and qwen", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("DeepSeek 1");
    const { actorId: a2, ticket: t2 } = await seedTicket("DeepSeek 2");
    const { actorId: a3, ticket: t3 } = await seedTicket("Fake concurrent");

    const started: string[] = [];
    try {
      const r1 = await startPipeline(a1, laneConfig("r1"), {
        ticketId: t1.id, planAgent: "fake", workAgent: "deepseek", workModel: "fast", reviewAgent: "fake",
      });
      started.push(r1.runId);

      await expect(startPipeline(a2, laneConfig("r2"), {
        ticketId: t2.id, planAgent: "fake", workAgent: "deepseek", workModel: "fast", reviewAgent: "fake",
      })).rejects.toThrow(ConflictError);

      await expect(startPipeline(a2, laneConfig("r2"), {
        ticketId: t2.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake",
      })).rejects.toThrow(new RegExp(t1.id));

      const r3 = await startPipeline(a3, laneConfig("r3"), {
        ticketId: t3.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      started.push(r3.runId);
    } finally {
      for (const id of started) await stopRun(id);
      for (const id of started) await awaitRun(id);
    }
  }, 15_000);

  it("still enforces global forge.maxActiveRuns across different lanes", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Global cap deepseek");
    const { actorId: a2, ticket: t2 } = await seedTicket("Global cap fake");

    await withSetting("forge.maxActiveRuns", "1", async () => {
      const r1 = await startPipeline(a1, laneConfig("g1"), {
        ticketId: t1.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake",
      });
      try {
        await expect(startPipeline(a2, laneConfig("g2"), {
          ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        })).rejects.toThrow(/concurrency cap reached: 1\/1/);
      } finally {
        await stopRun(r1.runId);
        await awaitRun(r1.runId);
      }
    });
  }, 15_000);

  it("simultaneous starts cannot exceed the lane cap or the global cap", async () => {
    const seeds = await Promise.all([1, 2, 3].map((i) => seedTicket(`Race ${i}`)));
    const startAll = (tag: string, workAgent: string) => Promise.allSettled(seeds.map(({ actorId, ticket }, i) =>
      startPipeline(actorId, laneConfig(`${tag}${i}`), { ticketId: ticket.id, planAgent: "fake", workAgent, reviewAgent: "fake" })));
    const stopAll = async (rs: PromiseSettledResult<{ runId: string }>[]) => {
      for (const r of rs) if (r.status === "fulfilled") { await stopRun(r.value.runId); await awaitRun(r.value.runId); }
    };
    const lane = await startAll("lr", "deepseek");
    await stopAll(lane);
    expect(lane.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await withSetting("forge.maxActiveRuns", "1", async () => {
      const global = await startAll("gr", "fake");
      await stopAll(global);
      expect(global.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });
  }, 30_000);

  it("respects forge.maxActivePerLane overrides", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Override 1");
    const { actorId: a2, ticket: t2 } = await seedTicket("Override 2");
    const { actorId: a3, ticket: t3 } = await seedTicket("Override 3");

    await withSetting("forge.maxActivePerLane", JSON.stringify({ deepseek: 2 }), async () => {
      const started: string[] = [];
      try {
        const r1 = await startPipeline(a1, laneConfig("o1"), {
          ticketId: t1.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake",
        });
        started.push(r1.runId);
        const r2 = await startPipeline(a2, laneConfig("o2"), {
          ticketId: t2.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake",
        });
        started.push(r2.runId);

        await expect(startPipeline(a3, laneConfig("o3"), {
          ticketId: t3.id, planAgent: "fake", workAgent: "deepseek", reviewAgent: "fake",
        })).rejects.toThrow(ConflictError);
      } finally {
        for (const id of started) await stopRun(id);
        for (const id of started) await awaitRun(id);
      }
    });
  }, 15_000);
});
