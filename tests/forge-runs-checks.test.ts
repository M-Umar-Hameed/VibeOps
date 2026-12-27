import { describe, it, expect, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { startPipeline, stopRun, listRunsWithHistory, getRunOutput, getRunTimings, awaitRun, listInterruptedRuns } from "../src/forge/runs.js";
import * as checksMod from "../src/forge/checks.js";
import * as reviewChunksMod from "../src/forge/review-chunks.js";
import { lastVerdict } from "../src/api/forge-routes.js";
import { vibeopsHome } from "../src/runtime/home.js";
import { listComments } from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { withSetting, withSettings } from "./helpers/settings.js";
import { seedTicket, workdir, relayConfig, setScript, waitForStage, waitForFile, waitForPersistedRun } from "./helpers/forge-runs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("checks of a forge run", () => {
  it("failing check forces VERDICT: FAIL even when the reviewer passes", async () => {
    const { actorId, ticket } = await seedTicket("Checks force fail");

    // Extend base repo
    const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
    writeFileSync(join(workdir, "package.json"), JSON.stringify({ scripts: { typecheck: "node typecheck.js" } }));
    writeFileSync(join(workdir, "typecheck.js"), `console.log("TS-FAKE-9999 boom"); process.exit(1);`);
    g("add", "-A");
    g("commit", "-m", "add check");

    setScript("plan,work,review-pass", true);

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    expect(output?.status).toBe("rejected");
    expect(output?.chunk).toContain("=== FORGE checks ===");
    expect(output?.chunk).toContain("exit 1");

    const comments = await listComments(ticket.id);
    const review = comments.filter((c) => c.kind === "review").pop();
    expect(review?.body).toContain("VERDICT: PASS"); // the model's own verdict, preserved verbatim
    expect(review?.body).toContain("check(s) failed");
    expect(review?.body).toContain("TS-FAKE-9999");
    expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/); // forced FAIL wins, at the end

    expect((await getTicket(ticket.id)).status).toBe("planned");

    const row = await waitForPersistedRun(runId);
    expect(row.cause).toBe("checks");
    expect(row.causeDetail).toContain("reviewer passed; forced by checks");
    expect(row.causeDetail).toContain("npm run typecheck");
    const item = (await listRunsWithHistory(ticket.id)).find((r) => r.id === runId);
    expect(item?.rejectionReason).toContain("npm run typecheck");
    expect(item?.rejectionReason).not.toContain("looks good");
  });

  it("checks finish before review starts and the review prompt carries the check tail", async () => {
    const { actorId, ticket } = await seedTicket("Checks before review");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-slow.mjs")}"`]), async () => {
      setScript("plan,work,echo-prompt", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const t = getRunTimings(runId);
      expect(t?.checksStartedAt).toBeDefined();
      expect(t?.checksEndedAt).toBeDefined();
      expect(t?.reviewStartedAt).toBeDefined();
      expect(t!.checksEndedAt!).toBeLessThanOrEqual(t!.reviewStartedAt!);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      const prompt = chunk.slice(chunk.indexOf("PROMPT:"));
      expect(prompt).toContain("CHECKS (project check commands");
      expect(prompt).toContain("check finished");
      expect(prompt).not.toContain("CHECKS RUNNING NOW");
    });
  });

  it("failing check still runs the reviewer with the FAIL line and settles rejected with the check tail", async () => {
    const { actorId, ticket } = await seedTicket("Failing check reviewed");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
      setScript("plan,work,echo-prompt", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const output = getRunOutput(runId, 0);
      expect(output?.status).toBe("rejected");
      const prompt = (output?.chunk ?? "").slice((output?.chunk ?? "").indexOf("PROMPT:"));
      expect(prompt).toContain("TSCHECK-ERROR");
      expect(prompt).toContain("The verdict is already FAIL because of the check output above.");

      const review = (await listComments(ticket.id)).filter((c) => c.kind === "review").pop();
      expect(review?.body).toContain("check(s) failed");
      expect(review?.body).toContain("TSCHECK-ERROR");
      expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
  });

  it("stopping mid-review kills both the review agent and a concurrently running check", async () => {
    const { actorId, ticket } = await seedTicket("Stop mid-review");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-hang.mjs")}"`]), async () => {
      setScript("plan,work,review-hang", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await waitForStage(runId, "review");
      // The check's pid is on disk while it runs, so a boot after a crash can kill it.
      await waitForFile(join(vibeopsHome(), ".vibeops", "runs", `${runId}.log.checks`), 10_000);
      expect(await stopRun(runId)).toBe(true);
      await awaitRun(runId);
      expect(getRunOutput(runId, 0)?.status).toBe("stopped");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).toBe("stopped");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
  });

  it("all checks timed out with reviewer PASS settles failed with cause check_timeout", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 124, timedOut: true, tail: "[forge: check timed out after 60s]" })));
    const { actorId, ticket } = await seedTicket("All checks timeout");
    await withSetting("forge.checks", JSON.stringify(["chk-a", "chk-b"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("check_timeout");

      const comments = await listComments(ticket.id);
      const review = comments.filter((c) => c.kind === "review").pop();
      expect(review?.body).toContain("check(s) timed out (infra)");
      expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);

      const report = comments.filter((c) => c.kind === "report").pop();
      expect(report?.body).toContain("checks timed out: chk-a, chk-b");

      expect(await lastVerdict(ticket.id)).toBe("fail");
      expect((await getTicket(ticket.id)).status).toBe("planned");

      const items = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(items[0]?.resumeMode).toBe("review");
    });
    spy.mockRestore();
  });

  it("mixed check result with real failure and timeout settles rejected", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => [
      { command: cmds[0], code: 1, timedOut: false, tail: "E1" },
      { command: cmds[1], code: 124, timedOut: true, tail: "t" },
    ]);
    const { actorId, ticket } = await seedTicket("Mixed failure");
    await withSetting("forge.checks", JSON.stringify(["chk-a", "chk-b"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("rejected");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
    spy.mockRestore();
  });

  it("second consecutive timeout settles rejected", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 124, timedOut: true, tail: "[forge: check timed out after 60s]" })));
    const { actorId, ticket } = await seedTicket("Second timeout");
    await withSetting("forge.checks", JSON.stringify(["chk-a"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId: runId1 } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId1);
      await waitForPersistedRun(runId1);

      expect(getRunOutput(runId1, 0)?.status).toBe("failed");

      setScript("review-pass", true);
      const { runId: runId2 } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake", resumeStage: "review",
      });
      await awaitRun(runId2);

      expect(getRunOutput(runId2, 0)?.status).toBe("rejected");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
    spy.mockRestore();
  });

  it("check environment failure settles failed with cause environment and bounces without rework", async () => {
    const tail = "'tsc' is not recognized as an internal or external command";
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail })));
    const { actorId, ticket } = await seedTicket("Env failure");
    await withSetting("forge.checks", JSON.stringify(["npm run typecheck"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      expect((await getTicket(ticket.id)).status).toBe("planned");

      const comments = await listComments(ticket.id);
      const review = comments.filter((c) => c.kind === "review").pop();
      expect(review?.body).toContain("environment failure");
      expect(review?.body).toMatch(/VERDICT:\s*FAIL\s*$/);

      const report = comments.filter((c) => c.kind === "report").pop();
      expect(report?.body).toContain(tail);

      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out.match(/=== FORGE work/g)?.length ?? 0).toBe(1);

      const items = await listInterruptedRuns(relayConfig(), ticket.id);
      expect(items[0]?.reason).toMatch(/^environment failure/);
    });
    spy.mockRestore();
  });

  it("real failing check still settles rejected with cause checks", async () => {
    const { actorId, ticket } = await seedTicket("Real check fail");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("rejected");
      expect(persisted.cause).toBe("checks");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
  });

  it("reviewer ENVIRONMENT marker with failing check settles failed with cause environment", async () => {
    const checkSpy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "generic exit 1" })));
    const mergeSpy = vi.spyOn(reviewChunksMod, "mergeReviewVerdicts").mockReturnValue({
      pass: false,
      raw: "ENVIRONMENT: sandbox deps wiped\nVERDICT: FAIL",
    });
    const { actorId, ticket } = await seedTicket("Reviewer env marker");
    await withSetting("forge.checks", JSON.stringify(["chk-a"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      expect((await getTicket(ticket.id)).status).toBe("planned");
    });
    mergeSpy.mockRestore();
    checkSpy.mockRestore();
  });

  it("preflight missing requiredTools settles failed with cause environment before work", async () => {
    const { actorId, ticket } = await seedTicket("Preflight missing tool");
    await withSetting("forge.requiredTools", JSON.stringify(["node_modules/__missing__/bin/x"]), async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).not.toContain("FORGE work step");
      const workIdx = out.indexOf("=== FORGE work");
      expect(workIdx).toBeGreaterThan(-1);
      expect(out.slice(workIdx)).not.toContain("PROMPT:");
    });
  });

  it("pre-review check environment failure skips worker retry", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "'tsc' is not recognized as an internal or external command" })));
    const { actorId, ticket } = await seedTicket("Pre-review env fail");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["npm run typecheck"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      const persisted = await waitForPersistedRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      expect(persisted.cause).toBe("environment");
      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).toContain("skipping worker retry");
      expect(out).not.toContain("(pre-review fix)");
    });
    spy.mockRestore();
  });

  it("a pre-review check that times out starts no repair round", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 124, timedOut: true, tail: "[forge: check timed out after 300s]" })));
    const { actorId, ticket } = await seedTicket("Pre-review timeout");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).toContain("timed out after 300s");
      expect(out).toContain("chk-a");
      expect(out).toContain("skipping worker retry");
      expect(out).not.toContain("(pre-review fix)");
    });
    spy.mockRestore();
  });

  it("the pre-review check uses the project's time limit", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 0, timedOut: false, tail: "" })));
    const { actorId, ticket } = await seedTicket("Pre-review time limit");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]), [`forge.checkTimeoutMs.${ticket.projectId}`]: "120000" }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      expect(spy.mock.calls[0][2]).toBe(120000);
    });
    spy.mockRestore();
  });

  it("a pre-review check that fails still starts a repair round", async () => {
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds) => cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "generic exit 1" })));
    const { actorId, ticket } = await seedTicket("Pre-review real failure");
    await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      const out = getRunOutput(runId, 0)?.chunk ?? "";
      expect(out).toContain("running local rework retry before review");
      expect(out).not.toContain("skipping worker retry");
    });
    spy.mockRestore();
  });

  it("stopping during the pre-review check ends the check and starts no repair round", async () => {
    const state: { child?: ChildProcess } = {};
    const spy = vi.spyOn(checksMod, "runChecks").mockImplementation(async (cmds, _cwd, _t, onSpawn) => {
      const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]);
      state.child = c;
      onSpawn?.(c, cmds[0]);
      await new Promise((r) => c.once("exit", r));
      return cmds.map((command) => ({ command, code: 1, timedOut: false, tail: "killed" }));
    });
    const { actorId, ticket } = await seedTicket("Pre-review stop");
    try {
      await withSettings({ "forge.preReviewCheck": "true", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
        setScript("plan,work,review-pass", true);
        const { runId } = await startPipeline(actorId, relayConfig(), {
          ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
        });
        while (!state.child) await new Promise((r) => setTimeout(r, 20));
        expect(await stopRun(runId)).toBe(true);
        await awaitRun(runId);

        const child = state.child as ChildProcess;
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
        const out = getRunOutput(runId, 0)?.chunk ?? "";
        expect(out).not.toContain("(pre-review fix)");
        expect(getRunOutput(runId, 0)?.status).toBe("stopped");
      });
    } finally {
      state.child?.kill();
      spy.mockRestore();
    }
  });

  it("check timeout setting resolution", async () => {
    const spy = vi.spyOn(checksMod, "runChecks");
    const { actorId, ticket } = await seedTicket("Timeout setting");

    await withSettings({ "forge.checkTimeoutMs": "abc", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(spy.mock.calls[0][2]).toBe(300_000);
    });

    spy.mockClear();
    const { actorId: actorId2, ticket: ticket2 } = await seedTicket("Timeout clamped low");
    await withSettings({ "forge.checkTimeoutMs": "10", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId2, relayConfig(), {
        ticketId: ticket2.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(spy.mock.calls[0][2]).toBe(60_000);
    });

    spy.mockClear();
    const { actorId: actorId3, ticket: ticket3 } = await seedTicket("Timeout clamped high");
    const perProjectKey = `forge.checkTimeoutMs.${ticket3.projectId}`;
    await withSettings({ [perProjectKey]: "99999999", "forge.checkTimeoutMs": "120000", "forge.checks": JSON.stringify(["chk-a"]) }, async () => {
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId3, relayConfig(), {
        ticketId: ticket3.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      expect(spy.mock.calls[0][2]).toBe(3_600_000);
    });

    spy.mockRestore();
  }, 90_000);
});
