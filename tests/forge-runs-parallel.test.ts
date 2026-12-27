import { describe, it, expect } from "vitest";
import { runDoctor } from "../src/relay/doctor.js";
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { startPipeline, stopRun, listRunsWithHistory, getRunOutput, getRunTimings, hasActiveRun, awaitRun, resolveMaxActive, sweepStalledRuns, logSizeReader } from "../src/forge/runs.js";
import { sandboxExists, promoteSandbox, sandboxDiff, hasCommitsToPromote } from "../src/forge/sandbox.js";
import { treeCpuReader } from "../src/runtime/proc-tree-cpu.js";
import { createActor } from "../src/services/actors.js";
import { updateTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { withSetting, withSettings } from "./helpers/settings.js";
import { ConflictError } from "../src/services/errors.js";
import type { RelayConfig } from "../src/relay/config.js";
import { FAKE_AGENT, uniq, connectedClient, seedTicket, workdir, sandboxRoot, counterDir, counterFile, relayConfig, setScript, waitForStage, waitForPersistedRun } from "./helpers/forge-runs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

it("startPipeline returns doctorWarnings: [] when no doctor issue is cached", async () => {
  const { actorId, ticket } = await seedTicket("Doctor happy path");
  setScript("plan,work,review-pass", true);
  const { runId, doctorWarnings } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  expect(doctorWarnings).toEqual([]);
  await awaitRun(runId);
});

it("startPipeline ignores stale probes for a different binary under the same agent name", async () => {
  const { actorId, ticket } = await seedTicket("Doctor stale probe");
  const config = relayConfig();
  // Cache failures under the same agent NAME but different binaries. The
  // cache is keyed by name+binary, so neither may warn about or block the
  // healthy agent as currently configured (live poisoning incident).
  const badConfig = { workdir: config.workdir, agents: { fake: { ...config.agents.fake, cmd: [join(__dirname, "fixtures", "doctor-exit1.cmd")] } } };
  await runDoctor(badConfig, { fresh: true });
  const missingPath = join(mkdtempSync(join(tmpdir(), "doctor-runs-missing-")), "gone-binary");
  const brokenConfig = { workdir: config.workdir, agents: { fake: { ...config.agents.fake, cmd: [missingPath] } } };
  await runDoctor(brokenConfig, { fresh: true });

  setScript("plan,work,review-pass", true);
  const { runId, doctorWarnings } = await startPipeline(actorId, config, {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  expect(doctorWarnings).toEqual([]);
  await awaitRun(runId);
});

it("startPipeline throws (400 upstream) when the configured binary's probe is a spawn-level failure", async () => {
  const { actorId, ticket } = await seedTicket("Doctor hard failure");
  const config = relayConfig();
  const missingPath = join(mkdtempSync(join(tmpdir(), "doctor-runs-missing-")), "gone-binary");
  const brokenConfig = { workdir: config.workdir, agents: { fake: { ...config.agents.fake, cmd: [missingPath] } } };
  await runDoctor(brokenConfig, { fresh: true });

  await expect(startPipeline(actorId, brokenConfig, {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  })).rejects.toThrow(/cannot be spawned/);
});

it("hasActiveRun is true mid-run and false after settle", async () => {
  const { actorId, ticket } = await seedTicket("Active run check");
  setScript("plan,slow");

  const { runId } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  // Assert immediately after start: FAKE_SCRIPT is process-global env, so a
  // parallel test file can overwrite "slow" between spawns and settle this
  // run before a stage-wait completes.
  expect(await hasActiveRun(ticket.id)).toBe(true);

  await waitForStage(runId, "plan");
  await stopRun(runId);
  await awaitRun(runId);
  expect(await hasActiveRun(ticket.id)).toBe(false);
});

describe("model verification", () => {
  it("warns when the agent reports a different model than requested", async () => {
    const { actorId, ticket } = await seedTicket("Mismatch path");
    setScript("plan-mismatch,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", planModel: "fast", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("WARNING: Model routing mismatch");

    const runs = await listRunsWithHistory();
    const run = runs.find((r) => r.id === runId);
    expect(run?.modelVerified).toBe(false);
  });

  it("marks as verified when the agent reports the requested model", async () => {
    const { actorId, ticket } = await seedTicket("Match path");
    setScript("plan-match,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", planModel: "fast", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("WARNING: Model routing mismatch");

    const runs = await listRunsWithHistory();
    const run = runs.find((r) => r.id === runId);
    expect(run?.modelVerified).toBe(true);
  });

  it("keeps a colon-suffixed model id (e.g. an OpenRouter :free variant) intact through verification", async () => {
    const { actorId, ticket } = await seedTicket("Colon-suffixed model match path");
    setScript("plan-match-colon,work,review-pass", true);

    const config = relayConfig();
    config.agents.fake.models = [...config.agents.fake.models!, { name: "a/b:free", tier: "free", quality: 2 }];

    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "fake", planModel: "a/b:free", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // Had requestedModel been truncated at the first colon ("a/b"), this would
    // mismatch against the fixture's full "a/b:free" marker.
    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("WARNING: Model routing mismatch");

    const runs = await listRunsWithHistory();
    const run = runs.find((r) => r.id === runId);
    expect(run?.modelVerified).toBe(true);
  });
});

it("verification badge ignores marker strings typed into ordinary comments", async () => {
  const { actorId, ticket } = await seedTicket("Spoof path");
  setScript("plan,work,review-pass", true);

  const { runId } = await startPipeline(actorId, relayConfig(), {
    ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
  });
  await awaitRun(runId);

  // Member-authored plain comment carrying the marker must not flip the badge.
  const { actor: member } = await createActor({ name: uniq("spoofer"), kind: "agent" });
  await addComment(member.id, ticket.id, "[forge: verification=mismatch]", "comment");
  // Member-authored review-kind comment must not either (kind alone is not trust).
  await addComment(member.id, ticket.id, "[forge: verification=mismatch]", "review");

  const runs = await listRunsWithHistory();
  const run = runs.find((r) => r.id === runId);
  expect(run?.modelVerified).not.toBe(false);
});

describe("resolveMaxActive", () => {
  it("parses a valid positive integer", () => { expect(resolveMaxActive("5")).toBe(5); });
  it("defaults on null", () => { expect(resolveMaxActive(null)).toBe(3); });
  it("defaults on empty/malformed", () => { expect(resolveMaxActive("")).toBe(3); expect(resolveMaxActive("abc")).toBe(3); });
  it("defaults on zero and negative", () => { expect(resolveMaxActive("0")).toBe(3); expect(resolveMaxActive("-2")).toBe(3); });
  it("floors a decimal via parseInt", () => { expect(resolveMaxActive("2.9")).toBe(2); });
});

it("exceeding configured cap rejects with ConflictError naming active runs", async () => {
  const { actorId: a1, ticket: t1 } = await seedTicket("Cap test 1");
  const { actorId: a2, ticket: t2 } = await seedTicket("Cap test 2");
  setScript("slow");

  await withSetting("forge.maxActiveRuns", "1", async () => {
    const { runId } = await startPipeline(a1, relayConfig(), {
      ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    try {
      // First assertion: rejects with ConflictError
      await expect(startPipeline(a2, relayConfig(), {
        ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      })).rejects.toThrow(ConflictError);

      // Second assertion: message contains the cap and ticket id
      await expect(startPipeline(a2, relayConfig(), {
        ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      })).rejects.toThrow(/concurrency cap reached: 1\/1/);

      await expect(startPipeline(a2, relayConfig(), {
        ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      })).rejects.toThrow(new RegExp(t1.id));
    } finally {
      await stopRun(runId);
      await awaitRun(runId);
    }
  });
});

describe("concurrency integration", () => {
  it("two concurrent pipelines produce their own correct diffs with no cross-contamination", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Concurrent A");
    const { actorId: a2, ticket: t2 } = await seedTicket("Concurrent B");

    // Each run gets its own counter file via agent.env to avoid desync when
    // two pipelines consume the script concurrently.
    const counter1 = join(counterDir, "counter1.txt");
    const counter2 = join(counterDir, "counter2.txt");

    // Each run writes a DISTINCT filename so we can assert mutual exclusion.
    const file1 = "run1-output.txt";
const file2 = "run2-output.txt";

    const config1 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter1,
            FAKE_WRITE_PATH: file1,
            FAKE_WRITE: "1",
          },
        },
      },
    });
    const config2 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter2,
            FAKE_WRITE_PATH: file2,
            FAKE_WRITE: "1",
          },
        },
      },
    });

    // Start both pipelines and await them CONCURRENTLY via Promise.all
    const r1 = await startPipeline(a1, config1(), {
      ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const r2 = await startPipeline(a2, config2(), {
      ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await Promise.all([awaitRun(r1.runId), awaitRun(r2.runId)]);

    expect(getRunOutput(r1.runId, 0)?.status).toBe("passed");
    expect(getRunOutput(r2.runId, 0)?.status).toBe("passed");

    const diff1 = await sandboxDiff(workdir, t1.id);
    const diff2 = await sandboxDiff(workdir, t2.id);
    // Each diff contains only ITS OWN file
    expect(diff1).toContain(file1);
    expect(diff2).toContain(file2);
    // Cross-contamination assertions: each diff EXCLUDES the other's filename
    expect(diff1).not.toContain(file2);
    expect(diff2).not.toContain(file1);
    // Both sandboxes exist independently
    expect(sandboxExists(t1.id)).toBe(true);
    expect(sandboxExists(t2.id)).toBe(true);
  });

  function seedPkgs(dir: string, n = 5): void {
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i++) mkdirSync(join(dir, `pkg-${i}`), { recursive: true });
  }

  it("deps leak through shared node_modules fails the run and reverts the base", async () => {
    // Create node_modules in the base workdir so linkDeps will link it
    seedPkgs(join(workdir, "node_modules"));
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "LEAK.txt";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    // The leaked file should have been reverted from the base
    expect(existsSync(join(workdir, "node_modules", "LEAK.txt"))).toBe(false);
  });

  it("vitest cache write to node_modules/.vite during work does not fail the run", async () => {
    mkdirSync(join(workdir, "node_modules", ".vite", "vitest"), { recursive: true });
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps cache write");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = ".vite/vitest/results.json";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");
    expect(output?.chunk).not.toContain("DEPS-LEAK");
    expect(existsSync(join(workdir, "node_modules", ".vite", "vitest", "results.json"))).toBe(true);
  });

  it("write to node_modules/<package>/index.js during work still fails the run", async () => {
    seedPkgs(join(workdir, "node_modules"));
    mkdirSync(join(workdir, "node_modules", ".vite"), { recursive: true });
    const pkg = join(workdir, "node_modules", "some-pkg");
    mkdirSync(pkg, { recursive: true });
    // backdate so the new child file deterministically bumps the dir mtime past the baseline
    const past = new Date(Date.now() - 60_000);
    utimesSync(pkg, past, past);

    const { actorId, ticket } = await seedTicket("Deps package write");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "some-pkg/index.js";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(output?.chunk).toContain("some-pkg");
    expect(output?.chunk).not.toContain(".vite");
  });

  it("deps leak in app/node_modules without frontendDeps prints the setting hint", async () => {
    seedPkgs(join(workdir, "app", "node_modules"));
    writeFileSync(join(workdir, "app", "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test app deps");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "../app/node_modules/LEAK.txt";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(output?.chunk).toContain("Hint: a frontend build needs forge.frontendDeps set to true");
  });

  it("deps leak in app/node_modules WITH frontendDeps omits the setting hint", async () => {
    seedPkgs(join(workdir, "app", "node_modules"));
    writeFileSync(join(workdir, "app", "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test app deps enabled");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_ABS = join(workdir, "app", "node_modules", "LEAK.txt");

    await withSetting("forge.frontendDeps", "true", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("failed");
      expect(output?.chunk).toContain("DEPS-LEAK");
      expect(output?.chunk).not.toContain("Hint: a frontend build needs forge.frontendDeps set to true");
    });
  });

  it("deps leak in ROOT node_modules without frontendDeps does NOT print the hint", async () => {
    // ROOT leak with frontendDeps unset
    seedPkgs(join(workdir, "node_modules"));
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak test root");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_DEPS = "LEAK2.txt";

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(output?.chunk).not.toContain("Hint: a frontend build needs forge.frontendDeps set to true");
  });

  it("per-project forge.depsDirs: deps leak in site/node_modules fails the run", async () => {
    seedPkgs(join(workdir, "site", "node_modules"));
    writeFileSync(join(workdir, "site", "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak site");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_ABS = join(workdir, "site", "node_modules", "LEAK.txt");

    await withSetting(`forge.depsDirs.${ticket.projectId}`, JSON.stringify(["node_modules", "site/node_modules"]), async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("failed");
      expect(output?.chunk).toContain("DEPS-LEAK");
      expect(output?.chunk).toContain("LEAK.txt");
    });
  });

  it("sandbox escape WIP-commits the sandbox edits before failing", async () => {
    const { actorId, ticket } = await seedTicket("Escape WIP commit");
    const sensitive = join(counterDir, "server.mjs");
    writeFileSync(sensitive, "GOOD\n");
    setScript("plan,work,review-pass", true); // FAKE_WRITE=1 -> forge-made.txt in sandbox
    process.env.FAKE_WRITE_ABS = sensitive;     // escape -> sentinel fires

    await withSetting("forge.sensitivePaths", JSON.stringify([sensitive]), async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("failed");
      expect(output?.chunk).toContain("SANDBOX-ESCAPE");
      // the escaped write was reverted
      expect(readFileSync(sensitive, "utf-8")).toBe("GOOD\n");
    });
    // the work-stage edits survive as a commit on the sandbox branch
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);
  });

  it("empty base node_modules at work start fails with deps_missing", async () => {
    mkdirSync(join(workdir, "node_modules"), { recursive: true });
    const { actorId, ticket } = await seedTicket("Empty base node_modules");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect((await waitForPersistedRun(runId)).cause).toBe("deps_missing");
    expect(sandboxExists(ticket.id)).toBe(false);
  });

  it("deps leak WIP-commits the sandbox edits before failing", async () => {
    seedPkgs(join(workdir, "node_modules"));
    writeFileSync(join(workdir, "node_modules", "marker.txt"), "base\n");

    const { actorId, ticket } = await seedTicket("Deps leak WIP commit");
    setScript("plan,work,review-pass", true); // FAKE_WRITE=1 -> forge-made.txt in sandbox
    process.env.FAKE_WRITE_DEPS = "LEAK.txt";  // leak -> sentinel fires

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("failed");
    expect(output?.chunk).toContain("DEPS-LEAK");
    expect(existsSync(join(workdir, "node_modules", "LEAK.txt"))).toBe(false); // reverted
    // the work-stage edits survive as a commit on the sandbox branch
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);
  });

  it("promote conflict end-to-end: second promote fails, names file, sandbox intact", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Promote conflict 1");
    const { actorId: a2, ticket: t2 } = await seedTicket("Promote conflict 2");

    // Both edit the same file but with different content to cause a real conflict.
    // FAKE_WRITE_PATH writes generic content, so we manually diverge them post-run.
    setScript("plan,work,review-pass", true);
    const r1 = await startPipeline(a1, relayConfig(), {
      ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(r1.runId);

    // Reset counter for the second run
    if (existsSync(counterFile)) rmSync(counterFile);
    setScript("plan,work,review-pass", true);
    const r2 = await startPipeline(a2, relayConfig(), {
      ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(r2.runId);

    expect(getRunOutput(r1.runId, 0)?.status).toBe("passed");
    expect(getRunOutput(r2.runId, 0)?.status).toBe("passed");

    // Both sandboxes have forge-made.txt with same content. Create a conflict by
    // making them edit the same LINE of the same file with different content.
    const sandbox1 = join(sandboxRoot, t1.id);
    const sandbox2 = join(sandboxRoot, t2.id);
    const g1 = (...a: string[]) => execFileSync("git", a, { cwd: sandbox1, encoding: "utf-8" });
    const g2 = (...a: string[]) => execFileSync("git", a, { cwd: sandbox2, encoding: "utf-8" });

    writeFileSync(join(sandbox1, "readme.md"), "version A\n");
    g1("add", "-A");
    g1("commit", "-m", "conflict A");

    writeFileSync(join(sandbox2, "readme.md"), "version B\n");
    g2("add", "-A");
    g2("commit", "-m", "conflict B");

    // First promote succeeds
    await promoteSandbox(workdir, t1.id, t1.title);
    expect(sandboxExists(t1.id)).toBe(false);

    // Second promote conflicts
    let err: any;
    try { await promoteSandbox(workdir, t2.id, t2.title); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.message).toContain("readme.md");
    expect(err.message).toContain("conflicts with the base");
    // Second sandbox is still intact
    expect(sandboxExists(t2.id)).toBe(true);
  });

  it("gate BLOCK forces VERDICT: FAIL even when the model says PASS", async () => {
    const { actorId, ticket } = await seedTicket("Gate block forces fail");
    // Write a stray file not in plan (triggers file-set block)
    process.env.FAKE_WRITE_PATH = "target.txt";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    // Run settles rejected despite the model's PASS
    expect(output?.status).toBe("rejected");
    expect(output?.chunk).toContain("=== FORGE gate ===");
    expect(output?.chunk).toContain("AUTOMATIC BLOCK");
    expect(output?.chunk).toContain("target.txt");

    // The review comment ends with VERDICT: FAIL (forced by gate)
    const comments = await listComments(ticket.id);
    const review = comments.filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("[forge: mechanical gate BLOCK");
    expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);

    // Ticket bounced to planned
    expect((await getTicket(ticket.id)).status).toBe("planned");

    const row = await waitForPersistedRun(runId);
    expect(row.cause).toBe("gate");
    expect(row.causeDetail).toContain("reviewer passed; forced by gate");
    expect(row.causeDetail).toContain("target.txt");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.rejectionReason).toContain("reviewer passed; forced by gate");
    expect(item?.rejectionReason).not.toContain("looks good");
  });

  it("gate clean: model PASS is respected, ticket stays in review", async () => {
    const { actorId, ticket } = await seedTicket("Gate clean path");
    // No stray files - plan mentions the same file the agent writes
    await updateTicket(actorId, ticket.id, ticket.version, { body: "Write forge-made.txt" });
    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");

    // No AUTOMATIC BLOCK in output
    expect(output?.chunk).not.toContain("AUTOMATIC BLOCK");

    // Review comment contains PASS without forced FAIL
    const comments = await listComments(ticket.id);
    const review = comments.filter((c) => c.kind === "review").pop();
    expect(review?.body).not.toContain("[forge: mechanical gate BLOCK");
    expect(review?.body).toContain("VERDICT: PASS");

    // Ticket stays in review awaiting promote
    expect((await getTicket(ticket.id)).status).toBe("review");
  });

  it("rejected run exposes a one-sentence rejectionReason in the runs API", async () => {
    const { actorId, ticket } = await seedTicket("Rejection reason surfaces");
    setScript("plan,work,review-fail-reason", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const runs = await listRunsWithHistory();
    const item = runs.find((r) => r.id === runId);
    expect(item?.status).toBe("rejected");
    expect(item?.rejectionReason).toBe("The widget crashes on empty input.");
  });

  it("settled run exposes per-stage duration breakdown in the runs API", async () => {
    const { actorId, ticket } = await seedTicket("Stage durations");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const runs = await listRunsWithHistory();
    const item = runs.find((r) => r.id === runId);
    expect(item?.status).toBe("passed");
    expect(item?.stageDurationsMs?.plan).toBeGreaterThan(0);
    expect(item?.stageDurationsMs?.work).toBeGreaterThan(0);
    expect(item?.stageDurationsMs?.review).toBeGreaterThan(0);
    expect(item?.stageDurationsMs?.checks).toBeUndefined();
  });

  it("checks duration is recorded on the run and surfaced in stageDurationsMs", async () => {
    const { actorId, ticket } = await seedTicket("Checks duration recorded");
    const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
    writeFileSync(join(workdir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
    writeFileSync(join(workdir, "typecheck.js"), `console.log("ok"); process.exit(0);`);
    g("add", "-A");
    g("commit", "-m", "add check");

    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const runs = await listRunsWithHistory();
    const item = runs.find((r) => r.id === runId);
    expect(item?.status).toBe("passed");
    expect(item?.checksDurationMs).toBeGreaterThanOrEqual(0);
    expect(item?.stageDurationsMs?.checks).toBeGreaterThanOrEqual(0);
    const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("[forge: checks passed]");
    expect(review?.body).toContain("$ npm run typecheck\nexit 0");
    expect(review?.body).not.toContain("exit 1");
  });

  it("a ticket edited during the plan stage still moves through the pipeline", async () => {
    const { actorId, ticket } = await seedTicket("Edited mid-run");
    setScript("slow,work,review-pass", true); // "slow" plans after a 2s delay
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    // Edit the title while the planner is still running: bumps the version the
    // pipeline read at start.
    await updateTicket(actorId, ticket.id, ticket.version, { title: "Edited mid-run (renamed)" });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const fresh = await getTicket(ticket.id);
    expect(fresh.status).toBe("review");
    expect(fresh.title).toBe("Edited mid-run (renamed)");
  });

  it("a ticket closed during the plan stage fails the run and stays closed", async () => {
    const { actorId, ticket } = await seedTicket("Closed mid-run");
    setScript("slow,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await updateTicket(actorId, ticket.id, ticket.version, { status: "closed" });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("closed");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.failureReason).toBe("pipeline error: ticket was closed during the run");
  });

  it("an agent's MCP status change during a run is refused and the pipeline still reaches review", async () => {
    const { actorId, ticket } = await seedTicket("Agent MCP status refused");
    setScript("slow,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const client = await connectedClient();
    try {
      const fresh = await getTicket(ticket.id);
      const res: any = await client.callTool({
        name: "update_ticket",
        arguments: { id: ticket.id, expectedVersion: fresh.version, status: "closed" },
      });
      expect(res.isError).toBe(true);
      expect(res.content?.[0]?.text).toMatch(/active Forge run/);

      const renameRes: any = await client.callTool({
        name: "update_ticket",
        arguments: { id: ticket.id, expectedVersion: fresh.version, title: "renamed by agent" },
      });
      expect(renameRes.isError).toBeFalsy();

      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("passed");
      const freshAfter = await getTicket(ticket.id);
      expect(freshAfter.status).toBe("review");
      expect(freshAfter.title).toBe("renamed by agent");
      const comments = await listComments(ticket.id);
      expect(comments.some((c) => c.kind === "report")).toBe(true);

      const closedRes: any = await client.callTool({
        name: "update_ticket",
        arguments: { id: ticket.id, expectedVersion: freshAfter.version, status: "closed" },
      });
      expect(closedRes.isError).toBeFalsy();
      expect((await getTicket(ticket.id)).status).toBe("closed");
    } finally {
      await client.close();
    }
  });

  it("the work prompt tells the agent not to change the ticket status", async () => {
    const { actorId, ticket } = await seedTicket("Prompt no-status-change instruction");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("Do not change, close or reopen this ticket");
  });

  it("without a setting the check suites of two runs go one after the other and the queued run is not stall-killed", async () => {
    const { actorId: a1, ticket: t1 } = await seedTicket("Check concurrency 1");
    const { actorId: a2, ticket: t2 } = await seedTicket("Check concurrency 2");

    const counter1 = join(counterDir, "counter1.txt");
    const counter2 = join(counterDir, "counter2.txt");
    const file1 = "run1-output.txt";
    const file2 = "run2-output.txt";

    const config1 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter1,
            FAKE_WRITE_PATH: file1,
            FAKE_WRITE: "1",
          },
        },
      },
    });
    const config2 = (): RelayConfig => ({
      workdir,
      agents: {
        fake: {
          cmd: [process.execPath, FAKE_AGENT, "{prompt}", "--model", "{model}"],
          roles: ["plan", "work", "review"],
          models: [{ name: "fast", tier: "free", quality: 2 }, { name: "smart", tier: "expensive", quality: 5 }],
          env: {
            FAKE_SCRIPT: "plan,work,review-pass",
            FAKE_COUNTER_FILE: counter2,
            FAKE_WRITE_PATH: file2,
            FAKE_WRITE: "1",
          },
        },
      },
    });

    const release = join(counterDir, "release-checks");
    await withSettings({
      "forge.checks": JSON.stringify([`node "${join(__dirname, "fixtures", "check-slow.mjs")}" "${release}"`]),
    }, async () => {
      const origLogRead = logSizeReader.read;
      const origCpuRead = treeCpuReader.read;
      try {
        logSizeReader.read = (logPath) => {
          if (waiter && logPath.includes(waiter)) return 100;
          return origLogRead(logPath);
        };
        treeCpuReader.read = (pid) => origCpuRead(pid);

        const r1 = await startPipeline(a1, config1(), {
          ticketId: t1.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        });
        const r2 = await startPipeline(a2, config2(), {
          ticketId: t2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        });

        let waiter = "";
        for (let i = 0; i < 1000; i++) {
          const out1 = getRunOutput(r1.runId, 0)?.chunk ?? "";
          const out2 = getRunOutput(r2.runId, 0)?.chunk ?? "";
          if (out1.includes("forge: waiting for a check slot (1 ahead)")) { waiter = r1.runId; break; }
          if (out2.includes("forge: waiting for a check slot (1 ahead)")) { waiter = r2.runId; break; }
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(waiter).not.toBe("");

        // The other run holds the slot until the release file exists. The window reaches back to the
        // first sweep, so one sign of life since then is enough, however slow the machine is.
        const firstSweep = Date.now();
        await sweepStalledRuns(firstSweep, 1000);
        await new Promise((r) => setTimeout(r, 1200));
        const now = Date.now();
        const killed = await sweepStalledRuns(now, now - firstSweep - 1);
        writeFileSync(release, "");
        expect(killed).not.toContain(waiter);

        await Promise.all([awaitRun(r1.runId), awaitRun(r2.runId)]);

        expect(getRunOutput(r1.runId, 0)?.status).toBe("passed");
        expect(getRunOutput(r2.runId, 0)?.status).toBe("passed");

        const a = getRunTimings(r1.runId);
        const b = getRunTimings(r2.runId);
        expect(a!.checksEndedAt! <= b!.checksStartedAt! || b!.checksEndedAt! <= a!.checksStartedAt!).toBe(true);
      } finally {
        logSizeReader.read = origLogRead;
        treeCpuReader.read = origCpuRead;
      }
    });
  });

  it("path-scoped check skipped when no changed path matches", async () => {
    const { actorId, ticket } = await seedTicket("Scoped check skip");
    await withSetting("forge.checks", JSON.stringify([{ cmd: `node "${join(__dirname, "fixtures", "check-fail.mjs")}"`, paths: ["mobile/**"] }]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("passed");
      const chunk = output?.chunk ?? "";
      expect(chunk).toContain("=== FORGE checks ===");
      expect(chunk).toContain("skipped (no changed path matches mobile/**)");

      const comments = await listComments(ticket.id);
      const review = comments.find((c) => c.kind === "review")?.body ?? "";
      expect(review).toContain("[forge: checks skipped]");
      expect(review).not.toContain("[forge: checks passed]");
    });
  });
});

// The SSE transport test drives emitEvent directly, so removing the emit from a
// real stage transition was invisible to it (the mutation survived). Pin the
// wiring itself: a live pipeline must publish run.stage and run.settled on the
// bus. Note the bus uses ONE channel ("event") carrying { type, payload }.
describe("forge emits run lifecycle events", () => {
  it("a pipeline publishes run.stage and run.settled on the event bus", async () => {
    const { events } = await import("../src/api/events.js");
    const seen: { type: string; runId?: string }[] = [];
    const onEvent = (e: any) => seen.push({ type: e?.type, runId: e?.payload?.runId });
    events.on("event", onEvent);
    try {
      const { actorId, ticket } = await seedTicket("Emits lifecycle events");
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(seen.some((e) => e.type === "run.stage" && e.runId === runId)).toBe(true);
      expect(seen.some((e) => e.type === "run.settled" && e.runId === runId)).toBe(true);
    } finally {
      events.off("event", onEvent);
    }
  });
});
