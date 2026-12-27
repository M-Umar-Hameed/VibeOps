import { describe, it, expect, vi } from "vitest";
import { existsSync, rmSync, readFileSync } from "node:fs";
import { startPipeline, listRunsWithHistory, getRunOutput, awaitRun } from "../src/forge/runs.js";
import * as acceptanceMod from "../src/forge/acceptance.js";
import { hasCommitsToPromote } from "../src/forge/sandbox.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { updateTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { ConflictError } from "../src/services/errors.js";
import { withSetting } from "./helpers/settings.js";
import { uniq, seedTicket, workdir, relayConfig, setScript, waitForPersistedRun } from "./helpers/forge-runs.js";

describe("plan and work of a forge run", () => {
  it("worker process failure bounces to planned", async () => {
    const { actorId, ticket } = await seedTicket("Exit path");
    setScript("plan,exit");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("worker failed");

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.finishedAt).toBeTruthy();
    expect(persisted.cause).toBe("crash");
    expect(persisted.causeDetail).toBe("worker failed: boom");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.failureReason).toBe("worker failed: boom");
  });

  it("a crashed worker stores the error line as the cause detail", async () => {
    const { actorId, ticket } = await seedTicket("Crash detail");
    setScript("plan,exit");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.cause).toBe("crash");
    expect(persisted.causeDetail).toBe("worker failed: boom");
  });

  it("worker failure with uncommitted work: saves as WIP commit, note in report", async () => {
    const { actorId, ticket } = await seedTicket("Save WIP path");
    setScript("plan,write-then-exit");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // Run failed, ticket bounced to planned (unchanged invariant)
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");

    // WIP commit was created — hasCommitsToPromote returns true
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);

    // Report comment contains both "worker failed" and the saved-work note
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("worker failed");
    expect(report?.body).toContain("uncommitted work was saved to the sandbox branch as a WIP commit");
  });

  it("worker failure with NO work written: no WIP commit, no note", async () => {
    const { actorId, ticket } = await seedTicket("No WIP path");
    setScript("plan,exit"); // exits without writing anything

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("planned");

    // No WIP commit — forgeCommit returned false (clean tree)
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(false);

    // Report has "worker failed" but NOT the saved-work note
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("worker failed");
    expect(report?.body).not.toContain("uncommitted work was saved");
  });

  it("second pipeline on the same ticket rejects with ConflictError", async () => {
    const { actorId, ticket } = await seedTicket("Race path");
    setScript("slow");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await expect(startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    })).rejects.toThrow(ConflictError);

    await awaitRun(runId);
  });

  it("planned ticket skips the plan stage", async () => {
    const { actorId, ticket } = await seedTicket("Skip plan path");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("FAST-PATH skips the plan stage and records fastPath: true", async () => {
    const { actorId, ticket } = await seedTicket("Fast path pass");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE fast path: plan stage skipped, ticket body is the plan ===");
    expect(output?.chunk).toContain("forge: acceptance test not run: plan has no ACCEPTANCE-TEST line");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(0);
    expect(readFileSync(process.env.FAKE_COUNTER_FILE!, "utf8").trim()).toBe("2");
    const rows = await listRunsWithHistory(ticket.id);
    expect(rows[0]?.status).toBe("passed");
    expect(rows[0]?.fastPath).toBe(true);
  });

  it("FAST-PATH settles rejected after one review round with no auto rework", async () => {
    const { actorId, ticket } = await seedTicket("Fast path fail");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt" });
    setScript("work,review-fail", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(readFileSync(process.env.FAKE_COUNTER_FILE!, "utf8").trim()).toBe("2");
    const fresh = await getTicket(ticket.id);
    expect(fresh.status).toBe("planned");
    const rows = await listRunsWithHistory(ticket.id);
    expect(rows[0]?.status).toBe("rejected");
    expect(rows[0]?.fastPath).toBe(true);
  });

  it("FAST-PATH without ALLOW-FILES is refused at startPipeline", async () => {
    const { actorId, ticket } = await seedTicket("Fast path no allow-files");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH" });

    await expect(startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    })).rejects.toThrow(/ALLOW-FILES/);

    expect(existsSync(process.env.FAKE_COUNTER_FILE!)).toBe(false);
    expect(await listRunsWithHistory(ticket.id)).toHaveLength(0);
    const fresh = await getTicket(ticket.id);
    expect(fresh.status).toBe("open");
  });

  it("FAST-PATH: a test file alone is run as the proof, an unreadable line refuses the start", async () => {
    const start = (ticketId: string, actorId: string) => startPipeline(actorId, relayConfig(), { ticketId, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
    const { actorId, ticket } = await seedTicket("Fast path file as proof");
    const bad = await updateTicket(actorId, ticket.id, ticket.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt\nACCEPTANCE-TEST: all tests" });
    await expect(start(ticket.id, actorId)).rejects.toThrow(/ACCEPTANCE-TEST line of the ticket cannot be read/);
    expect(await listRunsWithHistory(ticket.id)).toHaveLength(0);

    const run = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockImplementation(async (_cwd, spec) => ({ command: spec.path, code: spec.name === "" ? 0 : 1, tail: "", timedOut: false }));
    await updateTicket(actorId, ticket.id, bad.version, { body: "do x\nFAST-PATH\nALLOW-FILES: forge-made.txt\nACCEPTANCE-TEST: tests/x.test.ts" });
    setScript("work,work,review-pass", true);
    // The repository names no test program: the setting does.
    const { runId } = await withSetting(`forge.acceptanceRunner.${ticket.projectId}`, "vitest", () => start(ticket.id, actorId).then(async (r) => { await awaitRun(r.runId); return r; }));
    const out = getRunOutput(runId, 0)?.chunk ?? "";
    expect(out).toContain("=== FORGE acceptance test ===");
    expect(out).toContain("ACCEPTANCE-TEST: tests/x.test.ts\n");
    // Green on the old code as well: no proof, so the run may not pass as it is.
    expect(out).toContain("acceptance test passes on the base commit");
    expect(run).toHaveBeenCalled();
  });

  it("a change of tests alone that is green on the old code tells the writer which line the ticket needs", async () => {
    const { actorId, ticket } = await seedTicket("Tests alone");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "write tests\nFAST-PATH\nALLOW-FILES: tests/x.test.ts\nACCEPTANCE-TEST: tests/x.test.ts" });
    vi.spyOn(acceptanceMod, "runAcceptanceTest").mockImplementation(async (_cwd, spec) => ({ command: spec.path, code: 0, tail: "", timedOut: false }));
    setScript("work,work");
    process.env.FAKE_WRITE_PATH = "tests/x.test.ts"; // the only file of the change
    try {
      const { runId } = await withSetting(`forge.acceptanceRunner.${ticket.projectId}`, "vitest", async () => {
        const r = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
        await awaitRun(r.runId);
        return r;
      });
      expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("running one local repair before the verdict");
      const [row] = await listRunsWithHistory(ticket.id);
      expect(row).toMatchObject({ status: "rejected", cause: "acceptance_line" });
      expect(row.causeDetail).toContain('needs the line "ACCEPTANCE-TEST: none (reason)"');
    } finally {
      delete process.env.FAKE_WRITE_PATH;
    }
  });

  it("FAST-PATH file-set gate uses ALLOW-FILES only, ignoring prose paths", async () => {
    const { actorId, ticket } = await seedTicket("Fast path file-set");
    await updateTicket(actorId, ticket.id, ticket.version, {
      body: "do not touch src/other.ts\nFAST-PATH\nALLOW-FILES: forge-made.txt",
    });
    setScript("work,review-pass", true);
    process.env.FAKE_WRITE = "1";
    process.env.FAKE_WRITE_PATH = "src/other.ts";
    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.chunk).toContain("File(s) outside the plan-declared set: src/other.ts");
      const rows = await listRunsWithHistory(ticket.id);
      expect(rows[0]?.status).toBe("rejected");
      expect(rows[0]?.cause).toBe("gate");
    } finally {
      delete process.env.FAKE_WRITE;
      delete process.env.FAKE_WRITE_PATH;
    }
  });

  it("planned ticket whose body changed after its plan re-plans", async () => {
    const { actorId, ticket } = await seedTicket("Body edit re-plans");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "Owner decision: new requirement" });
    await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("planned ticket whose title changed after its plan re-plans", async () => {
    const { actorId, ticket } = await seedTicket("Title edit re-plans");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { title: "Renamed after plan" });
    await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("gate override after a plan does not re-plan", async () => {
    const { actorId, ticket } = await seedTicket("Override no re-plan");
    const { apiKey } = await createActor({ name: uniq("forge-admin"), kind: "human", role: "admin" });
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    // App header: override-gate refuses script calls.
    const res = await app.request(`/forge/tickets/${ticket.id}/override-gate`, { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "X-VibeOps-Client": "app" } });
    expect(res.status).toBe(200);
    expect((await getTicket(ticket.id)).body).toContain("GATE-OVERRIDE: all");
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("re-planning");
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("appending an ALLOW-FILES line does not re-plan", async () => {
    const { actorId, ticket } = await seedTicket("ALLOW-FILES no re-plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { body: "spec before plan\n\nALLOW-FILES: x" });
    await updateTicket(actorId, ticket.id, fresh2.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("re-planning");
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("a null body gaining a directive does not throw or re-plan", async () => {
    const { actorId, ticket } = await seedTicket("Null body directive");
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "GATE-OVERRIDE: all" });
    await updateTicket(actorId, ticket.id, fresh.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");
    expect(output?.chunk).not.toContain("re-planning");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("adding an EVIDENCE line re-plans", async () => {
    const { actorId, ticket } = await seedTicket("EVIDENCE re-plans");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { body: "spec before plan\nEVIDENCE: qa.png" });
    await updateTicket(actorId, ticket.id, fresh2.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("real text changed together with a directive re-plans", async () => {
    const { actorId, ticket } = await seedTicket("Text+directive re-plans");
    const fresh = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec before plan" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    const fresh2 = await updateTicket(actorId, ticket.id, fresh.version, { body: "new requirement\nALLOW-FILES: x" });
    await updateTicket(actorId, ticket.id, fresh2.version, { status: "planned" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("=== FORGE ticket title/body changed since the last plan: re-planning ===");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(2);
  });

  it("planned ticket with no edit since its plan reuses it", async () => {
    const { actorId, ticket } = await seedTicket("No edit reuse");
    const fresh1 = await updateTicket(actorId, ticket.id, ticket.version, { body: "spec written before planning" });
    await addComment(actorId, ticket.id, "seeded plan", "plan");
    await updateTicket(actorId, ticket.id, fresh1.version, { status: "planned" });
    setScript("work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("the plan stage's own spec seed does not force a re-plan", async () => {
    const { actorId, ticket } = await seedTicket("Spec seed no re-plan");
    setScript("plan,work,review-fail", true);

    const { runId: run1 } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(run1);

    const after1 = await getTicket(ticket.id);
    expect(after1.status).toBe("planned");
    expect(after1.body).toBeTruthy();

    setScript("work,review-pass", true);
    const { runId: run2 } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(run2);

    const output2 = getRunOutput(run2, 0);
    expect(output2?.chunk).not.toContain("=== FORGE plan");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
  });

  it("output polling with offset", async () => {
    const { actorId, ticket } = await seedTicket("Polling path");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const full = getRunOutput(runId, 0);
    expect(full?.chunk.length).toBeGreaterThan(0);
    expect(full?.next).toBe(full?.chunk.length);

    const empty = getRunOutput(runId, full!.next);
    expect(empty?.chunk).toBe("");
    expect(empty?.next).toBe(full!.next);
  });

  it("redaction applied to streamed output", async () => {
    const { actorId, ticket } = await seedTicket("Leaky path");
    setScript("leaky");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.chunk).toContain("[redacted]");
    expect(output?.chunk).not.toContain("sk-abcdefghij0123456789");

    // Comments are the durable record: they must be redacted too.
    const comments = await listComments(ticket.id);
    const bodies = comments.map((c) => c.body).join("\n");
    expect(bodies).not.toContain("sk-abcdefghij0123456789");
  });

  it("agent env password is redacted from run output, log file and comments", async () => {
    const { actorId, ticket } = await seedTicket("Env secret leak");
    const config = relayConfig();
    config.agents.fake.env = { DEMO_PASSWORD: "demo-pw-7f3a9c" };
    setScript("env-leak");

    const { runId } = await startPipeline(actorId, config, {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const out = getRunOutput(runId, 0);
    expect(out?.chunk).toContain("[redacted]");
    expect(out?.chunk).not.toContain("demo-pw-7f3a9c");

    const comments = await listComments(ticket.id);
    const bodies = comments.map((c) => c.body).join("\n");
    expect(bodies).not.toContain("demo-pw-7f3a9c");
    expect(bodies).toContain("password=[redacted]");

    const row = await waitForPersistedRun(runId);
    expect(row.logPath).toBeDefined();
    const logContent = readFileSync(row.logPath!, "utf-8");
    expect(logContent).not.toContain("demo-pw-7f3a9c");
    rmSync(row.logPath!, { force: true });
  });
});
