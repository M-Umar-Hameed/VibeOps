import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { startPipeline, stopRun, getRunOutput, awaitRun, listInterruptedRuns, resolvePicks } from "../src/forge/runs.js";
import { engine } from "../src/local-llm/engine.js";
import { bounce, type Run } from "../src/forge/run-state.js";
import * as acceptanceMod from "../src/forge/acceptance.js";
import * as sandboxMod from "../src/forge/sandbox.js";
import { sandboxPath } from "../src/forge/sandbox.js";
import { updateTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import * as commentsSvc from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { withSetting } from "./helpers/settings.js";
import type { RelayConfig } from "../src/relay/config.js";
import { seedTicket, workdir, sandboxRoot, counterDir, relayConfig, setScript, waitForPersistedRun } from "./helpers/forge-runs.js";

describe("protected paths named in the plan", () => {
  let cwdOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
    // The gate starts only in a project that names its test program.
    writeFileSync(join(workdir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
    execFileSync("git", ["add", "-A"], { cwd: workdir });
    execFileSync("git", ["commit", "-m", "package"], { cwd: workdir });
  });
  afterEach(() => {
    delete process.env.FAKE_PROMPT_OUT;
    delete process.env.FAKE_PROMPT_MODE;
    delete process.env.FAKE_CWD_OUT;
  });
  const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

  it("bounces before the work stage when the plan names a protected path", async () => {
    const { actorId, ticket } = await seedTicket("Protected path in plan");
    setScript("plan-protected,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("protected_paths");
    expect(persisted.causeDetail).toContain("package.json");
    expect(modes()).not.toContain("work");
    const report = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "report");
    expect(report?.body).toContain("ALLOW-PROTECTED: package.json");
  });

  it("bounces at plan time with cause no_acceptance_test when plan has no ACCEPTANCE-TEST line", async () => {
    const { actorId, ticket } = await seedTicket("No acceptance test in plan");
    setScript("plan-no-acceptance,plan-no-acceptance,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("no_acceptance_test");
    expect(modes()).not.toContain("work");
    const comments = await listComments(ticket.id);
    expect(comments.filter((c) => c.kind === "plan")).toHaveLength(0);
    expect((await getTicket(ticket.id)).status).toBe("open");
  });

  it("an invalid acceptance line gets one correction round", async () => {
    const { actorId, ticket } = await seedTicket("Invalid acceptance line");
    setScript("plan-bad-acceptance,plan-files-ok,work,review-pass", true);
    const promptOut = join(counterDir, "plan-prompt.txt");
    process.env.FAKE_PROMPT_OUT = promptOut;
    process.env.FAKE_PROMPT_MODE = "plan-files-ok";
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.cause).not.toBe("no_acceptance_test");
    expect(modes().slice(0, 3)).toEqual(["plan-bad-acceptance", "plan-files-ok", "work"]);
    expect(modes()).toContain("review-pass");
    const planComments = (await listComments(ticket.id)).filter((c) => c.kind === "plan");
    expect(planComments).toHaveLength(1);
    expect(planComments[0].body).not.toContain("it's");
    // The second planner gets the rejected plan, so it corrects one line and does not plan again.
    expect(readFileSync(promptOut, "utf-8")).toContain("ACCEPTANCE-TEST: tests/a.test.ts::it's broken");
  });

  it("the acceptance line of the ticket saves the correction round", async () => {
    const { actorId, ticket } = await seedTicket("Ticket acceptance line");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "spec\nACCEPTANCE-TEST: none (only a test is added)" });
    setScript("plan-no-acceptance,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("passed");
    expect(modes().slice(0, 2)).toEqual(["plan-no-acceptance", "work"]);
    const planComments = (await listComments(ticket.id)).filter((c) => c.kind === "plan");
    expect(planComments[0].body).toContain("ACCEPTANCE-TEST: none (only a test is added)");
    expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("forge: the ticket's own line counts, not the plan's: ACCEPTANCE-TEST: none\n");
  });

  it("a second invalid acceptance line fails the run", async () => {
    const { actorId, ticket } = await seedTicket("Second invalid acceptance line");
    setScript("plan-bad-acceptance,plan-bad-acceptance,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.status).toBe("failed");
    expect(persisted.cause).toBe("no_acceptance_test");
    expect(modes().filter((m) => m.startsWith("plan"))).toHaveLength(2);
    expect(modes()).not.toContain("work");
    expect((await listComments(ticket.id)).filter((c) => c.kind === "plan")).toHaveLength(0);
  });

  it("rejects with cause acceptance_test when the acceptance test passes on base", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance test passes on base");
    await addComment(
      actorId,
      ticket.id,
      "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing",
      "plan",
    );
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue({
      command: "npx vitest run",
      code: 0,
      tail: "",
      timedOut: false,
    });
    setScript("work,work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);

      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(modes()).toEqual(["work", "work"]);
      const reviewComments = (await listComments(ticket.id)).filter((c) => c.kind === "review");
      expect(reviewComments).toHaveLength(1);
      expect(reviewComments[0].body).toMatch(/VERDICT: FAIL$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("acceptance test passing on base triggers one repair and passes when fixed", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance repair fixes the test");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false });
    setScript("work,echo-prompt,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("passed");
      expect(modes()).toEqual(["work", "echo-prompt", "review-pass"]);
      expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("does not prove the change");
      const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report").map((c) => c.body.includes("the worker ran once more (acceptance)"));
      expect(reports).toEqual([false, true]);
    } finally {
      spy.mockRestore();
    }
  });

  it("base red (no report) and branch green reaches review with both results in CHECKS", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance base red branch green");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockRejectedValueOnce(new acceptanceMod.AcceptanceReportMissing())
      .mockResolvedValueOnce({ command: "npx vitest run", code: 0, tail: "", timedOut: false });
    setScript("work,echo-prompt", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain("PROMPT:");
      expect(chunk).toContain("CHECKS (project check commands");
      expect(chunk).toContain("base: exit 1");
      expect(chunk).toContain("branch: exit 0");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).not.toBe("acceptance_test");
      expect(persisted.cause).not.toBe("acceptance_timeout");
    } finally {
      spy.mockRestore();
    }
  });

  it("branch fails gives cause acceptance_test", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance branch fails");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "boom", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "boom", timedOut: false });
    setScript("work,work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(modes()).toEqual(["work", "work"]);
      const reviewComments = (await listComments(ticket.id)).filter((c) => c.kind === "review");
      expect(reviewComments).toHaveLength(1);
      expect(reviewComments[0].body).toMatch(/VERDICT: FAIL$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("branch timeout gives cause acceptance_timeout without a review round", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance branch times out");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockResolvedValueOnce({ command: "npx vitest run", code: 1, tail: "", timedOut: false })
      .mockResolvedValueOnce({ command: "npx vitest run", code: 124, tail: "[forge: check timed out after 300s]", timedOut: true });
    setScript("work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_timeout");
      expect(persisted.causeDetail).toBe("acceptance test timed out on the work branch");
      expect(modes()).toEqual(["work"]);
      const reviewComments = (await listComments(ticket.id)).filter((c) => c.kind === "review");
      expect(reviewComments).toHaveLength(1);
      expect(reviewComments[0].body).toMatch(/VERDICT: FAIL$/);
    } finally {
      spy.mockRestore();
    }
  });

  it("environment outcome gives cause environment, no rejected status and no review round", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance database crash");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue({
      command: "npx vitest run",
      code: 1,
      tail: "RuntimeError: Aborted(). Build with -sASSERTIONS for more info.",
      timedOut: false,
    });
    setScript("work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      expect(modes()).toEqual(["work"]);
      expect((await getTicket(ticket.id)).status).toBe("planned");
      const comments = await listComments(ticket.id);
      expect(comments.filter((c) => c.kind === "review")).toHaveLength(0);
      expect(comments.at(-1)?.body).toContain("environment failure - not a code failure; fix the sandbox, then Resume");
      const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(item).toMatchObject({ runId, resumable: true, resumeMode: "review", hasCommits: true });
    } finally {
      spy.mockRestore();
    }
  });

  const crash = { command: "npx vitest run", code: 1, tail: "RuntimeError: Aborted(). Build with -sASSERTIONS for more info.", timedOut: false };
  const red = { command: "npx vitest run", code: 1, tail: "boom", timedOut: false };
  const green = { command: "npx vitest run", code: 0, tail: "", timedOut: false };
  const picks = { planAgent: "fake", workAgent: "fake", reviewAgent: "fake" };

  async function endedInEnvironment(title: string) {
    const seeded = await seedTicket(title);
    await addComment(seeded.actorId, seeded.ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(seeded.actorId, seeded.ticket.id, seeded.ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue(crash);
    setScript("work,review-pass", true);
    const { runId } = await startPipeline(seeded.actorId, relayConfig(), { ticketId: seeded.ticket.id, ...picks });
    expect((await waitForPersistedRun(runId)).cause).toBe("environment");
    spy.mockReset();
    return { ...seeded, spy };
  }

  it("resume to review runs the acceptance test", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume rejects");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(red);
    const agentCalls = modes().length;
    setScript("review-pass", true);

    try {
      const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(item.reason).toContain("the sandbox branch has commits");
      expect(item.reason).toContain("runs the acceptance test and the review again");
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(spy).toHaveBeenCalledTimes(2);
      expect(modes()).toHaveLength(agentCalls);
    } finally {
      spy.mockRestore();
    }
  });

  it("resume after an environment failure passes the acceptance text to the reviewer", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume passes");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    setScript("echo-prompt", true);
    writeFileSync(join(sandboxPath(ticket.id), "left-over.txt"), "x\n");

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      const prompt = chunk.slice(chunk.indexOf("PROMPT:"));
      expect(prompt).toContain("ACCEPTANCE-TEST: tests/a.test.ts::does the thing\nbase: exit 1 (red expected)\nbranch: exit 0");
      expect(prompt).not.toContain("forge: environment failure");
      expect(chunk).toContain("forge: committed before the acceptance test: left-over.txt\n");
    } finally {
      spy.mockRestore();
    }
  });

  it("resume to review hands the reviewer the newest worker failure, not an older report", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume worker failure");
    await addComment(actorId, ticket.id, "forge: worker failed\n\nnewest-worker-output", "report");
    await addComment(actorId, ticket.id, "forge: environment failure: later\n\nenvironment-bounce-output", "report");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    setScript("echo-prompt", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      const prompt = chunk.slice(chunk.indexOf("PROMPT:"));
      expect(prompt).toContain("newest-worker-output");
      expect(prompt).not.toContain("environment-bounce-output");
    } finally {
      spy.mockRestore();
    }
  });

  it("a stop during the acceptance test on resume settles stopped without a review round", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume stopped");
    let runId = "";
    spy.mockImplementation(async () => {
      await stopRun(runId);
      throw new Error("runner exited with code 143");
    });
    const agentCalls = modes().length;
    setScript("review-pass", true);

    try {
      ({ runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" }));
      expect((await waitForPersistedRun(runId)).status).toBe("stopped");
      expect(modes()).toHaveLength(agentCalls);
      expect(getRunOutput(runId, 0)?.chunk).not.toContain("=== FORGE review");
    } finally {
      spy.mockRestore();
    }
  });

  it("resume repairs a cut-off base run and tests on the current base, then sets review", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance resume sandbox");
    const sbx = join(sandboxRoot, ticket.id);
    rmSync(join(sbx, "forge-made.txt"));
    mkdirSync(join(sbx, ".forge", "tmp"), { recursive: true });
    writeFileSync(join(sbx, ".forge", "tmp", "base-source.json"), JSON.stringify(["forge-made.txt"]));
    writeFileSync(join(workdir, "base-fix.txt"), "fix\n");
    execFileSync("git", ["add", "base-fix.txt"], { cwd: workdir });
    execFileSync("git", ["commit", "-m", "base fix"], { cwd: workdir });
    const seen: boolean[] = [];
    spy.mockImplementation(async (cwd) => {
      seen.push(existsSync(join(cwd, "base-fix.txt")));
      return seen.length === 1 ? red : green;
    });
    setScript("review-pass", false);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      expect(seen).toEqual([true, true]);
      expect((await getTicket(ticket.id)).status).toBe("review");
      expect(existsSync(join(sbx, "forge-made.txt"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("the base run does not lose an uncommitted edit", async () => {
    const { actorId, ticket, spy } = await endedInEnvironment("Acceptance uncommitted edit");
    const file = join(sandboxRoot, ticket.id, "forge-made.txt");
    writeFileSync(file, "uncommitted edit\n");
    spy.mockResolvedValueOnce(red).mockResolvedValueOnce(green);
    setScript("review-pass", false);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks, resumeStage: "review" });
      await awaitRun(runId);
      expect(readFileSync(file, "utf-8")).toContain("uncommitted edit");
    } finally {
      spy.mockRestore();
    }
  });

  it("an error while reporting a failed acceptance test does not go on to review", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance report error");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValue(red);
    const original = commentsSvc.addComment;
    const comment = vi.spyOn(commentsSvc, "addComment").mockImplementation(async (...args) => {
      if (args[3] === "review") throw new Error("comment store down");
      return original(...args);
    });
    setScript("work,work,review-pass", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.status).toBe("failed");
      expect(persisted.cause).toBe("pipeline_error");
      expect(modes()).toEqual(["work", "work"]);
    } finally {
      comment.mockRestore();
      spy.mockRestore();
    }
  });

  it("runner exit 2 logs the skip line and still reaches review", async () => {
    const { actorId, ticket } = await seedTicket("Acceptance exit 2 skipped");
    await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing", "plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    const spy = vi.spyOn(acceptanceMod, "runAcceptanceTest")
      .mockRejectedValueOnce(new Error("runner exited with code 2"));
    setScript("work,echo-prompt", true);

    try {
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain("[forge: acceptance gate skipped (runner exited with code 2)]");
      expect(chunk).toContain("ACCEPTANCE-TEST: not run (runner exited with code 2)");
      expect(chunk).toContain("PROMPT:");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).not.toBe("acceptance_test");
      expect(persisted.cause).not.toBe("acceptance_timeout");
    } finally {
      spy.mockRestore();
    }
  });

  it("ALLOW-PROTECTED in the ticket body lets the planned protected path proceed to work", async () => {
    const { actorId, ticket } = await seedTicket("Protected path in plan allowed");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "x\nALLOW-PROTECTED: package.json" });
    setScript("plan-protected,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(modes()).toContain("work");
    expect((await waitForPersistedRun(runId)).cause).not.toBe("protected_paths");
  });

  it("bounces a step plan whose earlier Files line names a protected path", async () => {
    const { actorId, ticket } = await seedTicket("Protected path in step plan");
    setScript("plan-protected-step,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    const persisted = await waitForPersistedRun(runId);
    expect(persisted.cause).toBe("protected_paths");
    expect(persisted.causeDetail).toBe("tsconfig.json");
    expect(modes()).not.toContain("work");
  });

  describe("whole acceptance file", () => {
    const fail = (title: string, path = "tests/a.test.ts") => ({ path, title, fullName: title, message: `${title} broke` });
    const three = { failed: [fail("first"), fail("second"), fail("third")], passed: 8 };
    const plan = "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::does the thing";
    const start = async (name: string) => {
      const { actorId, ticket } = await seedTicket(name);
      await addComment(actorId, ticket.id, plan, "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      return { actorId, ticket };
    };

    it("one repair with the failing names, then passes", async () => {
      const { actorId, ticket } = await start("Whole file repaired");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
        .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests")
        .mockResolvedValueOnce(three).mockResolvedValueOnce(three).mockResolvedValue({ failed: [], passed: 11 });
      setScript("work,echo-prompt,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(modes()).toEqual(["work", "echo-prompt", "review-pass"]);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("3 other tests fail on the work branch: first and 2 more");
        expect(chunk).toContain("whole file: 11 passed");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("still red after the repair is rejected with cause acceptance_test", async () => {
      const { actorId, ticket } = await start("Whole file still red");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
        .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue(three);
      setScript("work,work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("rejected");
        expect(persisted.cause).toBe("acceptance_test");
        expect(persisted.causeDetail).toBe("3 other tests fail on the work branch: first and 2 more");
        expect(modes()).toEqual(["work", "work"]);
        const reviews = (await listComments(ticket.id)).filter((c) => c.kind === "review");
        expect(reviews).toHaveLength(1);
        expect(reviews[0].body).toMatch(/VERDICT: FAIL$/);
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("a conflict that comes up while the tests run is resolved in the same run, and the tests run again", async () => {
      const { actorId, ticket } = await start("Base moves during the tests");
      process.env.FAKE_WRITE_PATH = "forge-made.txt";
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
        .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      let moved = false;
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async () => {
        if (!moved) {
          moved = true;
          writeFileSync(join(workdir, "forge-made.txt"), "from another ticket\n");
          execFileSync("git", ["add", "-A"], { cwd: workdir });
          execFileSync("git", ["commit", "-m", "another ticket landed"], { cwd: workdir });
        }
        return { failed: [], passed: 5 };
      });
      setScript("work,work,review-pass");
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(modes()).toEqual(["work", "work", "review-pass"]);
        expect(acc).toHaveBeenCalledTimes(4);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("forge: base conflict in forge-made.txt");
        expect(readFileSync(join(sandboxPath(ticket.id), "forge-made.txt"), "utf8")).not.toContain("<<<<<<<");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("a test that passes in a second run costs no round", async () => {
      const { actorId, ticket } = await start("Whole file flaky");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests")
        .mockResolvedValueOnce({ failed: [fail("slow one")], passed: 8 }).mockResolvedValue({ failed: [], passed: 9 });
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        expect((await waitForPersistedRun(runId)).status).toBe("passed");
        expect(modes()).toEqual(["work", "review-pass"]);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("passed in a second run: slow one");
        expect(chunk).toContain("whole file: 8 passed, 1 only in a second run");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("a title put together at run time in a file that stayed as it was is judged by the old code", async () => {
      const { actorId, ticket } = await start("Whole file made title");
      mkdirSync(join(workdir, "tests"));
      writeFileSync(join(workdir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
      writeFileSync(join(workdir, "tests", "made.test.ts"), 'for (const k of ["a"]) it(`works for ${k}`, () => { void "forge-made.txt"; });\n');
      execFileSync("git", ["add", "-A"], { cwd: workdir });
      execFileSync("git", ["commit", "-m", "old test"], { cwd: workdir });
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (_cwd, paths) =>
        paths.includes("tests/made.test.ts") ? { failed: [fail("works for a", "tests/made.test.ts")], passed: 0 } : { failed: [], passed: 5 });
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        expect((await waitForPersistedRun(runId)).status).toBe("passed");
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("already red before: works for a");
        expect(chunk).toContain("related tests: 1 files, 0 passed, 1 already red before");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("a title made at run time in a file the worker changed is judged by the old file on the old code", async () => {
      const { actorId, ticket } = await seedTicket("Whole file made title in a changed file");
      await addComment(actorId, ticket.id, plan.replace("forge-made.txt", "tests/made.test.ts"), "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      mkdirSync(join(workdir, "tests"));
      writeFileSync(join(workdir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
      writeFileSync(join(workdir, "tests", "made.test.ts"), 'for (const k of ["a"]) it(`works for ${k}`, () => {});\n');
      execFileSync("git", ["add", "-A"], { cwd: workdir });
      execFileSync("git", ["commit", "-m", "old test"], { cwd: workdir });
      process.env.FAKE_WRITE_PATH = "tests/made.test.ts";
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest")
        .mockResolvedValueOnce(red).mockResolvedValueOnce(green).mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const seen: string[] = [];
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (cwd, paths) => {
        if (!paths.includes("tests/made.test.ts")) return { failed: [], passed: 5 };
        const text = readFileSync(join(cwd, "tests", "made.test.ts"), "utf8");
        seen.push(text.includes("works for") ? "old file" : "changed file");
        return { failed: [fail("works for a", "tests/made.test.ts"), ...(text.includes("works for") ? [] : [fail("works for new", "tests/made.test.ts")])], passed: 0 };
      });
      setScript("work,work,review-pass");
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(seen.slice(0, 3)).toEqual(["changed file", "changed file", "old file"]);
        expect(chunk).toContain("already red before: works for a");
        expect(chunk).toContain("1 other test fails on the work branch: works for new");
        expect(persisted.cause).toBe("acceptance_test");
        expect(readFileSync(join(sandboxPath(ticket.id), "tests", "made.test.ts"), "utf8")).toContain("edited by fake agent");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("a test that was red before is only logged", async () => {
      const { actorId, ticket } = await start("Whole file red before");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const old = { failed: [fail("old red", "tests/b.test.ts")], passed: 3 };
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue(old);
      const original = sandboxMod.git;
      const show = vi.spyOn(sandboxMod, "git").mockImplementation(async (cwd, ...args) =>
        args[0] === "show" ? { code: 0, out: 'it("old red", () => {});' } : original(cwd, ...args));
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(modes()).toEqual(["work", "review-pass"]);
        expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("already red before: old red");
      } finally {
        show.mockRestore();
        whole.mockRestore();
        acc.mockRestore();
      }
    });

    it("without an acceptance test a broken old test is repaired once, then refused", async () => {
      const { actorId, ticket } = await seedTicket("None plan still red");
      await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: none (nothing to prove)", "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      // An old test that names the file the worker writes, in a package that runs vitest.
      mkdirSync(join(workdir, "tests"));
      writeFileSync(join(workdir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
      writeFileSync(join(workdir, "tests", "old.test.ts"), 'it("old", () => { void "forge-made.txt"; });\n');
      execFileSync("git", ["add", "-A"], { cwd: workdir });
      execFileSync("git", ["commit", "-m", "old test"], { cwd: workdir });
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue(three);
      setScript("work,echo-prompt,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("rejected");
        expect(persisted.cause).toBe("acceptance_test");
        expect(persisted.causeDetail).toBe("3 other tests fail on the work branch: first and 2 more");
        expect(modes()).toEqual(["work", "echo-prompt"]);
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        // The old test is in the base, so only the related run finds it.
        expect(chunk).toContain("related tests: 3 failed: first; second; third");
        expect(chunk).not.toContain("the acceptance test must still fail on the old code");
        const reviews = (await listComments(ticket.id)).filter((c) => c.kind === "review");
        expect(reviews).toHaveLength(1);
        expect(reviews[0].body).toContain("ACCEPTANCE-TEST: none (nothing to prove)\nrelated tests: 3 failed: first; second; third");
        expect(reviews[0].body).toMatch(/VERDICT: FAIL$/);
      } finally {
        whole.mockRestore();
      }
    });

    // Replaces the package.json of the base: the repository then names the given test program, or none.
    const nameRunner = (scripts: Record<string, string>, files: Record<string, string> = {}) => {
      writeFileSync(join(workdir, "package.json"), JSON.stringify({ scripts }));
      for (const [p, text] of Object.entries(files)) writeFileSync(join(workdir, p), text);
      execFileSync("git", ["add", "-A"], { cwd: workdir });
      execFileSync("git", ["commit", "-m", "runner"], { cwd: workdir });
    };

    it("with node --test in a script, a broken old test is repaired once, then refused (nothing mocked)", async () => {
      const { actorId, ticket } = await seedTicket("Node runner old test red");
      await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: none (nothing to prove)", "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      nameRunner({ test: "node --test" }, {
        "old.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\n// forge-made.txt\ntest("old", () => { assert.equal(existsSync(new URL("./forge-made.txt", import.meta.url)), false); });\n',
      });
      setScript("work,echo-prompt,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
      const persisted = await waitForPersistedRun(runId, 60_000);
      expect(persisted.status).toBe("rejected");
      expect(persisted.cause).toBe("acceptance_test");
      expect(persisted.causeDetail).toBe("1 other test fails on the work branch: old");
      expect(modes()).toEqual(["work", "echo-prompt"]);
      expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("related tests: 1 failed: old");
    }, 90_000);

    it("a project that names no test program logs that and reaches the review", async () => {
      const { actorId, ticket } = await seedTicket("No runner named");
      await addComment(actorId, ticket.id, "1. do the thing\nTouches: forge-made.txt\nACCEPTANCE-TEST: tests/a.test.ts::x", "plan");
      await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
      nameRunner({ test: "jest" });
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest");
      setScript("work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
      expect((await waitForPersistedRun(runId)).status).toBe("passed");
      expect(modes()).toEqual(["work", "review-pass"]);
      expect(acc).not.toHaveBeenCalled();
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain('forge: acceptance test not run: this project names neither vitest nor "node --test"');
      expect(chunk).toContain('ACCEPTANCE-TEST: not run (this project names neither vitest nor "node --test")');
    });

    it("a file without a result does not take those of the others with it", async () => {
      const { actorId, ticket } = await start("Whole file partly timed out");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const extra = vi.spyOn(acceptanceMod, "extraTestPaths").mockReturnValue(["tests/slow.test.ts"]);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockImplementation(async (_cwd, paths) =>
        paths.includes("tests/slow.test.ts") ? { failed: [], passed: 0, why: "timed out" } : { failed: [], passed: 7 });
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        expect((await waitForPersistedRun(runId)).status).toBe("passed");
        const chunk = getRunOutput(runId, 0)?.chunk ?? "";
        expect(chunk).toContain("whole file: 7 passed; no result (timed out): tests/slow.test.ts");
        expect(chunk).toMatch(/^> tests of tests\/slow\.test\.ts$/m);
        expect(chunk).toMatch(/^> tests\/a\.test\.ts::does the thing on the old code$/m);
      } finally {
        whole.mockRestore();
        extra.mockRestore();
        acc.mockRestore();
      }
    });

    it("a time out of the extra run never rejects", async () => {
      const { actorId, ticket } = await start("Whole file timed out");
      const acc = vi.spyOn(acceptanceMod, "runAcceptanceTest").mockResolvedValueOnce(red).mockResolvedValueOnce(green);
      const whole = vi.spyOn(acceptanceMod, "failingTests").mockResolvedValue({ failed: [], passed: 0, why: "timed out" });
      setScript("work,review-pass", true);
      try {
        const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, ...picks });
        const persisted = await waitForPersistedRun(runId);
        expect(persisted.status).toBe("passed");
        expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("whole file: not run (timed out)");
      } finally {
        whole.mockRestore();
        acc.mockRestore();
      }
    });
  });
});

describe("bounce status reset", () => {
  it("bounce resets in_progress ticket to planned when addComment throws", async () => {
    const { actorId, ticket } = await seedTicket("Bounce in_progress comment throws");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "in_progress" });
    const run = { ticketId: ticket.id } as unknown as Run;
    const spy = vi.spyOn(commentsSvc, "addComment").mockRejectedValue(new Error("events insert failed"));

    try {
      await expect(bounce(run, actorId, "boom", "out")).resolves.toBeUndefined();
      expect((await getTicket(ticket.id)).status).toBe("planned");
    } finally {
      spy.mockRestore();
    }
  });

  it("bounce resets review ticket to planned when addComment succeeds", async () => {
    const { actorId, ticket } = await seedTicket("Bounce review comment succeeds");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "review" });
    const run = { ticketId: ticket.id } as unknown as Run;

    await expect(bounce(run, actorId, "boom", "out")).resolves.toBeUndefined();
    expect((await getTicket(ticket.id)).status).toBe("planned");
    const comments = await listComments(ticket.id);
    const reports = comments.filter((c) => c.kind === "report");
    expect(reports).toHaveLength(1);
    expect(reports[0].body).toContain("forge: boom");
  });
});

describe("auto routing skips engine lanes that cannot run", () => {
  const cfg: RelayConfig = { workdir: ".", agents: {
    eng: { cmd: ["eng"], roles: ["plan", "work", "review"], models: [{ name: "m", tier: "free", quality: 5 }] },
    cloud: { cmd: ["cloud"], roles: ["plan", "work", "review"], models: [{ name: "n", tier: "cheap", quality: 3 }] },
  } };
  const opts = { ticketId: "00000000-0000-0000-0000-000000000000", planAgent: "auto", workAgent: "auto", reviewAgent: "auto", effort: "quick" as const };
  const lane = JSON.stringify({ modelPath: "C:/m.gguf" });
  let dir: string;
  let prior: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "engine-dir-"));
    prior = process.env.VIBEOPS_ENGINE_DIR;
    process.env.VIBEOPS_ENGINE_DIR = dir;
  });
  afterEach(() => {
    if (prior === undefined) delete process.env.VIBEOPS_ENGINE_DIR;
    else process.env.VIBEOPS_ENGINE_DIR = prior;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("skips the lane when the engine is not installed, explicit picks still get it", async () => {
    await withSetting("local-engine.eng", lane, async () => {
      expect((await resolvePicks(cfg, opts)).workPick.agent).toBe("cloud");
      expect((await resolvePicks(cfg, { ...opts, workAgent: "eng", workModel: "m" })).workPick).toEqual({ agent: "eng", model: "m" });
    });
  });

  it("skips the lane when its engine is blocked, keeps it when installed and unblocked", async () => {
    writeFileSync(join(dir, "gate.mjs"), "");
    await withSetting("local-engine.eng", lane, async () => {
      expect((await resolvePicks(cfg, opts)).workPick.agent).toBe("eng");
      const spy = vi.spyOn(engine, "state").mockReturnValue({ ...engine.state(), blocked: "eng" });
      try {
        expect((await resolvePicks(cfg, opts)).workPick.agent).toBe("cloud");
      } finally {
        spy.mockRestore();
      }
    });
  });
});
