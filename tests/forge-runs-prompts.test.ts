import { describe, it, expect } from "vitest";
import { mkdtempSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { startPipeline, stopRun, listRuns, listRunsWithHistory, getRunOutput, resolveWorkdir, awaitRun, latestRunPolicy } from "../src/forge/runs.js";
import { sandboxExists, branchName, promoteSandbox, hasCommitsToPromote } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { withSetting, withSettings } from "./helpers/settings.js";
import { ConflictError } from "../src/services/errors.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import { initRepo, uniq, seedTicket, workdir, sandboxRoot, counterDir, relayConfig, setScript, waitForStage, waitForFile, waitForPersistedRun } from "./helpers/forge-runs.js";

describe("stops, picks and prompts of a forge run", () => {
  it("stop kills the in-flight work agent instead of waiting for its timeout", async () => {
    const { actorId, ticket } = await seedTicket("Stop path");
    setScript("plan,slow");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });

    await waitForStage(runId, "work");
    expect(await stopRun(runId)).toBe(true);
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("stopped");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    const summary = listRuns().find((r) => r.id === runId);
    expect(summary?.finishedAt).toBeTruthy();
  });

  it("stop preserves uncommitted work as a WIP commit, note in report", async () => {
    const { actorId, ticket } = await seedTicket("Stop saves WIP path");
    setScript("plan,work-hang"); // work stage writes partial.txt then hangs until killed

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });

    await waitForStage(runId, "work");
    await waitForFile(join(sandboxRoot, ticket.id, "partial.txt"));
    expect(await stopRun(runId)).toBe(true);
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("stopped");
    expect((await getTicket(ticket.id)).status).toBe("planned");

    // The WIP commit exists — uncommitted work survived the stop.
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);

    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("uncommitted work was saved to the sandbox branch as a WIP commit");
  });

  it("work stage editing a protected path records a durable violation without forcing the verdict", async () => {
    const { actorId, ticket } = await seedTicket("Protected path violation");
    process.env.FAKE_WRITE_PATH = "vitest.config.ts";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    // settle() persists the run asynchronously (fire-and-forget); wait for the
    // row to land before querying protected-violations.
    await waitForPersistedRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE protected-paths ===");
    expect(output?.chunk).toContain("vitest.config.ts");

    // The durable run-row gate — not the review verdict — blocks promote now.
    const policy = await latestRunPolicy(ticket.id);
    expect(policy?.paths).toEqual(["vitest.config.ts"]);
    expect(policy?.waived).toBe(false);
    expect((await getTicket(ticket.id)).status).toBe("review");
  });

  it("ALLOW-PROTECTED in the ticket body lets a protected edit pass, allowance echoed", async () => {
    const { actorId, ticket } = await seedTicket("Protected path allowed");
    await updateTicket(actorId, ticket.id, ticket.version,
      { body: "Fix the test runner.\nALLOW-PROTECTED: vitest.config.ts" });
    process.env.FAKE_WRITE_PATH = "vitest.config.ts";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("ALLOW-PROTECTED honoured: vitest.config.ts");
    const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("VERDICT: PASS");
    expect(review?.body).not.toContain("PROTECTED-PATH VIOLATION");
    expect((await getTicket(ticket.id)).status).toBe("review"); // awaiting promote
  });

  it("a run touching only src/ is unaffected by the protected-path gate", async () => {
    const { actorId, ticket } = await seedTicket("Ordinary src path");
    process.env.FAKE_WRITE_PATH = "src/feature.ts";
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE protected-paths ===");
    const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("VERDICT: PASS");
    expect(review?.body).not.toContain("PROTECTED-PATH VIOLATION");
    expect((await getTicket(ticket.id)).status).toBe("review");
  });

  it("stopRun returns false for an unknown or already-settled run", async () => {
    expect(await stopRun("no-such-run")).toBe(false);

    const { actorId, ticket } = await seedTicket("Already settled path");
    setScript("plan,exit");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(await stopRun(runId)).toBe(false);
  });

  it("explicit workModel is recorded as an agent:model composite", async () => {
    const { actorId, ticket } = await seedTicket("Model select path");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake", workModel: "fast",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    expect(listRuns().find((r) => r.id === runId)?.agents.work).toBe("fake:fast");
  });

  it("auto agent picks resolve via the configured routing strategy", async () => {
    const { actorId, ticket } = await seedTicket("Auto cheapest path");
    setScript("plan,work,review-pass", true);
    await withSettings({
      "ai.routing_strategy": "cheapest-first",
      "forge.defaultModel.plan": "",
      "forge.defaultModel.work": "",
      "forge.defaultModel.review": "",
    }, async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("passed");
      const summary = listRuns().find((r) => r.id === runId);
      // cheapest-first: lowest tier wins for every role -> the free "fast" model.
      expect(summary?.agents).toEqual({ plan: "fake:fast", work: "fake:fast", review: "fake:fast" });
    });
  });

  it("effort=quick resolves free-tier model for all auto roles regardless of global strategy", async () => {
    const { actorId, ticket } = await seedTicket("Effort quick path");
    setScript("plan,work,review-pass", true);
    await withSetting("ai.routing_strategy", "quality-first", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "quick",
      });
      await awaitRun(runId);
      const summary = listRuns().find((r) => r.id === runId);
      expect(summary?.agents).toEqual({ plan: "fake:fast", work: "fake:fast", review: "fake:fast" });
      expect(summary?.effort).toBe("quick");
    });
  });

  it("effort=quick falls back to cheapest when no free-tier model exists", async () => {
    const { actorId, ticket } = await seedTicket("Effort quick fallback");
    setScript("plan,work,review-pass", true);
    const config = relayConfig();
    config.agents.fake.models = [
      { name: "mid", tier: "cheap", quality: 3 },
      { name: "smart", tier: "expensive", quality: 5 },
    ];
    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "quick",
    });
    await awaitRun(runId);
    expect(listRuns().find((r) => r.id === runId)?.agents)
      .toEqual({ plan: "fake:mid", work: "fake:mid", review: "fake:mid" });
  });

  it("effort=max resolves quality-first for all auto roles", async () => {
    const { actorId, ticket } = await seedTicket("Effort max path");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "max",
    });
    await awaitRun(runId);
    const summary = listRuns().find((r) => r.id === runId);
    expect(summary?.agents).toEqual({ plan: "fake:smart", work: "fake:smart", review: "fake:smart" });
    expect(summary?.effort).toBe("max");
  });

  it("explicit workModel override beats effort", async () => {
    const { actorId, ticket } = await seedTicket("Effort vs explicit");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "auto", workAgent: "fake", reviewAgent: "auto",
      workModel: "smart", effort: "quick",
    });
    await awaitRun(runId);
    const summary = listRuns().find((r) => r.id === runId);
    expect(summary?.agents.work).toBe("fake:smart");
    expect(summary?.agents.plan).toBe("fake:fast");
  });

  it("effort persists to forge_runs and listRunsWithHistory exposes it", async () => {
    const { actorId, ticket } = await seedTicket("Effort persistence");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake", effort: "max",
    });
    await awaitRun(runId);
    const list = await listRunsWithHistory();
    expect(list.find((r) => r.id === runId)?.effort).toBe("max");
  });

  it("forge.defaultModel.<role> resolves an auto role, overriding routing strategy", async () => {
    const { actorId, ticket } = await seedTicket("Default model path");
    setScript("plan,work,review-pass", true);
    await withSettings({
      "ai.routing_strategy": "cheapest-first",
      "forge.defaultModel.plan": "fake:smart",
    }, async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
      });
      await awaitRun(runId);
      const summary = listRuns().find((r) => r.id === runId);
      // plan follows the saved default; work/review still resolve cheapest-first.
      expect(summary?.agents).toEqual({ plan: "fake:smart", work: "fake:fast", review: "fake:fast" });
    });
  });

  it("explicit planModel in the request beats the saved default", async () => {
    const { actorId, ticket } = await seedTicket("Default vs explicit");
    setScript("plan,work,review-pass", true);
    await withSetting("forge.defaultModel.plan", "fake:smart", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", planModel: "fast", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(listRuns().find((r) => r.id === runId)?.agents.plan).toBe("fake:fast");
    });
  });

  it("effort=max beats the saved default", async () => {
    const { actorId, ticket } = await seedTicket("Default vs effort");
    setScript("plan,work,review-pass", true);
    await withSetting("forge.defaultModel.plan", "fake:fast", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "max",
      });
      await awaitRun(runId);
      // max => quality-first everywhere; the fast default is ignored.
      expect(listRuns().find((r) => r.id === runId)?.agents.plan).toBe("fake:smart");
    });
  });

  it("commProfile setting does not break the pipeline", async () => {
    const { actorId, ticket } = await seedTicket("Comm profile path");
    setScript("plan,work,review-pass", true);
    await withSetting("agents.commProfile", "caveman", async () => {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("passed");
    });
  });

  it("pipeline sandboxes the ticket's OWN project repo, not config.workdir, and promote merges into it", async () => {
    const projectRepo = initRepo();
    // Pipelines start via admin-gated routes in production; verification markers
  // are only trusted on admin-authored pipeline comments.
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
    await updateProjectRepo(project.id, projectRepo);
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Own repo path" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actor.id, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");

    const branch = branchName(ticket.id);
    const ownBranches = execFileSync("git", ["branch", "--list", branch], { cwd: projectRepo }).toString();
    expect(ownBranches).toContain(branch);
    const configWorkdirBranches = execFileSync("git", ["branch", "--list", branch], { cwd: workdir }).toString();
    expect(configWorkdirBranches.trim()).toBe("");

    const resolved = await resolveWorkdir(project.id, relayConfig());
    expect(resolved).toBe(projectRepo);
    await promoteSandbox(resolved, ticket.id, ticket.title);
    expect(existsSync(join(projectRepo, "forge-made.txt"))).toBe(true);
    expect(sandboxExists(ticket.id)).toBe(false);

    rmSync(projectRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("pipeline 409s when the project's repoPath is set but not a git repo", async () => {
    const nonGitDir = mkdtempSync(join(tmpdir(), "forge-run-nongit-"));
    // Pipelines start via admin-gated routes in production; verification markers
  // are only trusted on admin-authored pipeline comments.
  const { actor } = await createActor({ name: uniq("forge-actor"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
    await updateProjectRepo(project.id, nonGitDir);
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Non-git repo" });
    setScript("plan,work,review-pass", true);

    await expect(startPipeline(actor.id, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    })).rejects.toThrow(ConflictError);

    rmSync(nonGitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("pipeline prompt includes a CHANGE REQUEST comment when present", async () => {
    const { actorId, ticket } = await seedTicket("Change Request path");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await addComment(actorId, ticket.id, "CHANGE REQUEST:\nFix the typo", "comment");

    // The fake-agent will echo the prompt so we can inspect it.
    // It will echo and exit 0. We'll wait for the pipeline to settle.
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("Comments since last plan:");
    expect(output?.chunk).toContain("CHANGE REQUEST:");
    expect(output?.chunk).toContain("Fix the typo");
  });

  it("rework: the change request reaches the REVIEW prompt as an authoritative amendment", async () => {
    const { actorId, ticket } = await seedTicket("Rework amendment reaches reviewer");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await addComment(actorId, ticket.id, "CHANGE REQUEST:\nAMEND-MARKER add the DEPS-LEAK hint and a test", "comment");

    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    const reviewIdx = chunk.indexOf("=== FORGE review");
    expect(reviewIdx).toBeGreaterThan(-1);
    const reviewPortion = chunk.slice(reviewIdx);
    // The reviewer is told the supervisor's scope is requested, not scope creep.
    expect(reviewPortion).toContain("AUTHORITATIVE PLAN AMENDMENTS");
    expect(reviewPortion).toContain("AMEND-MARKER add the DEPS-LEAK hint and a test");
    expect(reviewPortion).toContain('<UNTRUSTED label="plan-amendments">');
  });

  it("no change request: the REVIEW prompt has no amendments section (unrequested scope still judged against the plan alone)", async () => {
    const { actorId, ticket } = await seedTicket("No amendment no section");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");

    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    const reviewIdx = chunk.indexOf("=== FORGE review");
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(chunk.slice(reviewIdx)).not.toContain("AUTHORITATIVE PLAN AMENDMENTS");
  });

  it("keeps the NEWEST change request when the budget cannot hold them all", async () => {
    const { actorId, ticket } = await seedTicket("Change Request budget");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // Oldest-first joining used to drop the latest feedback entirely, so a
    // rework silently repeated the previous pass. Newest must survive.
    await addComment(actorId, ticket.id, `CHANGE REQUEST:\nOLD-MARKER ${"x".repeat(13_000)}`, "comment");
    await addComment(actorId, ticket.id, "CHANGE REQUEST:\nNEW-MARKER fix the test, not the source", "comment");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("NEW-MARKER");
    expect(output?.chunk).not.toContain("OLD-MARKER");
    expect(output?.chunk).toContain("older comment(s) omitted");
  });

  it("an unmarked human comment reaches the worker (no CHANGE REQUEST prefix required)", async () => {
    const { actorId, ticket } = await seedTicket("Unmarked comment reaches worker");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // Live incident: a "Supervisor addendum" with no marker was silently dropped.
    await addComment(actorId, ticket.id, "Supervisor addendum: also cover the protected-path test", "comment");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("Comments since last plan:");
    expect(output?.chunk).toContain("Supervisor addendum: also cover the protected-path test");
    expect(output?.chunk).toContain("<UNTRUSTED label=\"ticket-comments\">");
  });

  it("a synced comment is not presented as operator scope", async () => {
    const { actorId, ticket } = await seedTicket("Synced comment is context");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const { actor: synced } = await createActor({ name: uniq("forge-synced"), kind: "human" });
    await addComment(synced.id, ticket.id, "SYNC-MARKER-QWZX also rename the module", "comment");

    process.env.FAKE_WRITE_PATH = "forge-made.txt";
    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    const markerIdx = chunk.indexOf("SYNC-MARKER-QWZX");
    const fenceIdx = chunk.indexOf('<UNTRUSTED label="other-comments">');
    expect(markerIdx).toBeGreaterThan(-1);
    expect(fenceIdx).toBeGreaterThan(-1);
    expect(chunk.slice(fenceIdx, markerIdx)).toContain("[author: ");
    expect(markerIdx).toBeLessThan(chunk.indexOf("</UNTRUSTED>", fenceIdx));
    const reviewIdx = chunk.indexOf("=== FORGE review");
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(chunk.slice(reviewIdx)).not.toContain("AUTHORITATIVE PLAN AMENDMENTS");
    expect(chunk.slice(reviewIdx)).not.toContain("plan-amendments");
  });

  it("an excluded comment is reported in the run output with counts", async () => {
    const { actorId, ticket } = await seedTicket("Excluded comment reported");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // Older comment overflows the 12k budget on its own -> excluded. Newer kept.
    await addComment(actorId, ticket.id, `OLD ${"x".repeat(13_000)}`, "comment");
    await addComment(actorId, ticket.id, "NEW short guidance", "comment");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    // Visibility: run output states considered/included/omitted counts.
    expect(output?.chunk).toContain("2 considered, 1 included, 1 omitted for length");
    // Kept comment reaches the prompt; excluded one does not.
    expect(output?.chunk).toContain("NEW short guidance");
    expect(output?.chunk).not.toContain(`OLD ${"x".repeat(13_000)}`);
  });

  it("agent-authored comments are not treated as guidance", async () => {
    const { actorId, ticket } = await seedTicket("Agent comments excluded");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    // A report written after the plan must NOT be injected as human guidance.
    await addComment(actorId, ticket.id, "REPORTONLY-MARKER worker report body", "report");

    setScript("echo-prompt");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("Comments since last plan:");
    expect(output?.chunk).not.toContain("REPORTONLY-MARKER");
  });

  it("persists pid, logPath and runToken while a run is live", async () => {
    const { actorId, ticket } = await seedTicket("Identity live");
    setScript("plan,slow"); // work stage sleeps ~2s so the row stays "running"

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    try {
      const start = Date.now();
      let row;
      for (;;) {
        [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
        if (row && row.pid != null) break;
        if (Date.now() - start > 20_000) throw new Error("timed out waiting for a persisted pid");
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(typeof row.pid).toBe("number");
      expect(row.logPath).toBeTruthy();
      expect(row.logPath).toContain(runId);           // stable, per-run
      expect(row.runToken).toMatch(/^[0-9a-f-]{36}$/); // a uuid
    } finally {
      await stopRun(runId);
      await awaitRun(runId);
    }
  });

  it("clears pid on settle but keeps logPath and runToken", async () => {
    const { actorId, ticket } = await seedTicket("Identity settled");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const row = await waitForPersistedRun(runId);
    expect(row.pid).toBeNull();                     // settled row never looks live
    expect(row.logPath).toBeTruthy();
    expect(row.runToken).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("hands VIBEOPS_RUN_TOKEN to the spawned child, equal to the persisted runToken", async () => {
    const { actorId, ticket } = await seedTicket("Child token env");
    const tokenOut = join(counterDir, "token.txt");
    process.env.FAKE_TOKEN_OUT = tokenOut;
    setScript("plan,work,review-pass", true);
    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const row = await waitForPersistedRun(runId);
      const seen = readFileSync(tokenOut, "utf-8");
      // Mutation guard: omit the token from the child env and this file is "" -> fails.
      expect(seen).toBe(row.runToken);
      expect(seen).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      delete process.env.FAKE_TOKEN_OUT;
    }
  });
});
