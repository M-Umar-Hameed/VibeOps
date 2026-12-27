import { describe, it, expect, vi } from "vitest";
import { existsSync, rmSync, readFileSync } from "node:fs";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { startPipeline, getRunOutput, awaitRun, listInterruptedRuns } from "../src/forge/runs.js";
import { sandboxExists, hasCommitsToPromote } from "../src/forge/sandbox.js";
import { app } from "../src/api/app.js";
import { createActor } from "../src/services/actors.js";
import { updateTicket } from "../src/services/tickets.js";
import * as ticketsSvc from "../src/services/tickets.js";
import * as knowledgeSvc from "../src/services/knowledge.js";
import { listComments } from "../src/services/comments.js";
import * as commentsSvc from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { StaleVersionError } from "../src/services/errors.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import { uniq, parseSseFrames, seedTicket, workdir, relayConfig, setScript, waitForPersistedRun } from "./helpers/forge-runs.js";

describe("forge run manager", () => {
  it("a failed query in a run is reported with the database's reason, not the query", async () => {
    const { actorId, ticket } = await seedTicket("Plan insert fails");
    setScript("plan", true);
    const original = commentsSvc.addComment;
    const spy = vi.spyOn(commentsSvc, "addComment").mockImplementation(async (...args) => {
      if (args[3] === "plan") throw new DrizzleQueryError("insert into comments values ($1)", ["private plan"], new Error("disk full"));
      return original(...args);
    });
    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
      expect((await waitForPersistedRun(runId)).causeDetail).toBe("pipeline error: disk full");
      const seen = [getRunOutput(runId, 0)?.chunk, ...(await listComments(ticket.id)).map((c) => c.body)].join("\n");
      expect(seen.match(/pipeline error: .*/g)).toEqual(["pipeline error: disk full", "pipeline error: disk full"]);
      expect(seen).not.toMatch(/private plan|Failed query/);
    } finally {
      spy.mockRestore();
    }
  });

  it("knowledge search is scoped to the ticket's project", async () => {
    const spy = vi.spyOn(knowledgeSvc, "searchKnowledge");
    const { actorId, ticket } = await seedTicket("Scoped knowledge");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(spy).toHaveBeenCalled();
    for (const call of spy.mock.calls) {
      expect(call[1]).toMatchObject({ projectId: ticket.projectId });
    }
    spy.mockRestore();
  });

  it("empty spec: plan text is written into the ticket body", async () => {
    const { actorId, ticket } = await seedTicket("Spec from plan");
    expect(ticket.body).toBe("");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const finalTicket = await getTicket(ticket.id);
    const comments = await listComments(ticket.id);
    const planComment = comments.find((c) => c.kind === "plan");
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
    expect(finalTicket.body.trim().length).toBeGreaterThan(0);
    expect(finalTicket.body).toBe(planComment!.body); // body === plan output (both redacted res.output)

    expect(getRunOutput(runId, 0)?.chunk).toContain("=== FORGE spec populated from plan ===");
  });

  it("non-empty spec: body is left unchanged", async () => {
    const { actorId, ticket } = await seedTicket("Has a spec");
    const withBody = await updateTicket(actorId, ticket.id, ticket.version, { body: "human spec" });
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect((await getTicket(ticket.id)).body).toBe("human spec");
    expect(getRunOutput(runId, 0)?.chunk).not.toContain("spec populated from plan");
    void withBody;
  });

  it("spec write failure does not fail the run; work stage still executes", async () => {
    const { actorId, ticket } = await seedTicket("Spec write boom");
    setScript("plan,work,review-pass", true);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const realUpdate = ticketsSvc.updateTicket;
    const spy = vi.spyOn(ticketsSvc, "updateTicket").mockImplementation(
      async (actor: string, id: string, ver: number, patch: any) => {
        if (patch.body !== undefined) throw new StaleVersionError(ver, ver + 1); // only the spec write
        return realUpdate(actor, id, ver, patch); // status transitions run normally
      },
    );

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const finalTicket = await getTicket(ticket.id);
      expect(finalTicket.status).toBe("review");       // reached work + review despite spec-write failure
      expect(finalTicket.body).toBe("");               // write was rejected
      const comments = await listComments(ticket.id);
      expect(comments.filter((c) => c.kind === "report")).toHaveLength(1); // work stage executed
    } finally {
      spy.mockRestore();
    }
  });

  it("happy path: PASS leaves ticket in review awaiting promote", async () => {
    const { actorId, ticket } = await seedTicket("Happy path");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const finalTicket = await getTicket(ticket.id);
    expect(finalTicket.status).toBe("review");

    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(1);
    expect(comments.filter((c) => c.kind === "report")).toHaveLength(1);
    const review = comments.filter((c) => c.kind === "review");
    expect(review).toHaveLength(1);
    expect(review[0].body).toContain("VERDICT: PASS");

    expect(sandboxExists(ticket.id)).toBe(true);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("passed");
    expect(output?.chunk).toContain("=== FORGE plan");
    expect(output?.chunk).toContain("=== FORGE work");
    expect(output?.chunk).toContain("=== FORGE review");
    expect(output?.chunk).toContain("=== FORGE checks ===");
    expect(output?.chunk).toContain("ACCEPTANCE-TEST: none (fixture)");

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    expect(persisted.finishedAt).toBeTruthy();
  });

  it("stage stdout is written to the run's logPath and mirrored into run output (S2-A2)", async () => {
    const { actorId, ticket } = await seedTicket("Log file streaming");
    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    expect(row.logPath).toBeTruthy();
    expect(existsSync(row.logPath!)).toBe(true);
    const fileContent = readFileSync(row.logPath!, "utf-8");
    // The log file holds agent stdout; FORGE banners are appended to run.output only.
    expect(fileContent).toContain("do the thing");    // plan agent stdout
    expect(fileContent).toContain("VERDICT: PASS");    // review agent stdout

    // Same bytes reached the in-memory offset API via the tail.
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("do the thing");
    expect(chunk).toContain("VERDICT: PASS");

    rmSync(row.logPath!, { force: true }); // avoid littering a real ~/.vibeops in the postgres lane
  });

  it("SSE stream carries run.stage before run.settled for a real pipeline run", async () => {
    const { actorId, ticket } = await seedTicket("SSE pipeline");
    const { apiKey } = await createActor({ name: uniq("sse-pipe"), kind: "agent" });
    setScript("plan,work,review-pass", true);

    const res = await app.request("/events", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });

    let buf = "";
    const deadline = Date.now() + 25_000;
    const mine = () =>
      parseSseFrames(buf).filter((f) => {
        const d = f.data as { ticketId?: string; id?: string } | undefined;
        return d?.ticketId === ticket.id || d?.id === ticket.id;
      });
    while (Date.now() < deadline) {
      if (mine().some((f) => f.event === "run.settled")) break;
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    await reader.cancel();
    await awaitRun(runId);

    const frames = mine();
    const stageIdx = frames.findIndex((f) => f.event === "run.stage");
    const settledIdx = frames.findIndex((f) => f.event === "run.settled");
    expect(stageIdx).toBeGreaterThanOrEqual(0);            // at least one run.stage
    expect(settledIdx).toBeGreaterThan(stageIdx);          // settled comes after a stage, in order
    expect((frames[settledIdx].data as { status?: string }).status).toBe("passed");
    // Build item 3: updateTicket emits ticket.changed on the same bus.
    expect(frames.some((f) => f.event === "ticket.changed")).toBe(true);
  });

  it("FAIL verdict settles rejected, bounces to planned, sandbox kept", async () => {
    const { actorId, ticket } = await seedTicket("Fail path");
    setScript("plan,work,review-fail", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("rejected");
    expect((await getTicket(ticket.id)).status).toBe("planned");
    expect(sandboxExists(ticket.id)).toBe(true);

    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("rejected");
  });

  it("reviewer transport failure settles failed (not rejected) and records the error", async () => {
    const { actorId, ticket } = await seedTicket("Reviewer unreachable");
    // review stage exits non-zero: the reviewer never returns a verdict. work
    // writes a file (FAKE_WRITE) so a promotable commit exists.
    setScript("plan,work,exit", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    // Could-not-be-reached is infra failure, NOT a rejection.
    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");

    // No phantom rejection: run settles failed (not rejected),
    // and the committed work is intact.
    expect((await getTicket(ticket.id)).status).toBe("planned");
    expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(true);

    // The reviewer's error text is recorded; no FAIL verdict was invented.
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("reviewer failed");
    expect(report?.body).toContain("boom"); // stderr from the fake-agent "exit" mode
  });

  it("after a reviewer transport failure, recovery offers resume-to-review (not a work re-run)", async () => {
    const { actorId, ticket } = await seedTicket("Reviewer unreachable recovery");
    setScript("plan,work,exit", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    await waitForPersistedRun(runId); // listInterruptedRuns reads the DB row

    const items = await listInterruptedRuns(relayConfig());
    const item = items.find((i) => i.ticketId === ticket.id);
    expect(item).toBeDefined();
    expect(item!.resumable).toBe(true);
    expect(item!.hasCommits).toBe(true);
    expect(item!.resumeMode).toBe("review"); // resume to review against the commit, not "work"
  });
});
