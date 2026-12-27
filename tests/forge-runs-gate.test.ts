import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { startPipeline, getRunOutput, awaitRun, listInterruptedRuns, resolveMinFreeBytes } from "../src/forge/runs.js";
import { sandboxExists, sandboxDiff, hasCommitsToPromote, ensureSandbox, forgeCommit, diskSpaceReader } from "../src/forge/sandbox.js";
import { vibeopsHome } from "../src/runtime/home.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket, updateTicket } from "../src/services/tickets.js";
import { addComment, listComments } from "../src/services/comments.js";
import { getTicket } from "../src/services/history.js";
import { withSetting } from "./helpers/settings.js";
import { ConflictError } from "../src/services/errors.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";
import { uniq, seedTicket, workdir, sandboxRoot, counterDir, counterFile, relayConfig, setScript, waitForPersistedRun } from "./helpers/forge-runs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("read-only stage views", () => {
  let cwdOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
  });
  afterEach(() => {
    delete process.env.FAKE_CWD_OUT;
    delete process.env.FAKE_WRITE_PLAN;
    delete process.env.FAKE_WRITE_REVIEW;
  });

  function stageDirs(): Record<string, string> {
    const dirs: Record<string, string> = {};
    for (const line of readFileSync(cwdOut, "utf-8").trim().split("\n")) {
      const [mode, dir] = line.split("\t");
      dirs[mode] = dir.trim();
    }
    return dirs;
  }

  it("plan and review run in views under the sandbox root, work in the ticket sandbox", async () => {
    const { actorId, ticket } = await seedTicket("Views");
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const dirs = stageDirs();
    const views = join(realpathSync(sandboxRoot), "views");
    expect(dirs.plan.startsWith(views)).toBe(true);
    expect(dirs["review-pass"].startsWith(views)).toBe(true);
    expect(dirs.work.startsWith(views)).toBe(false);
    expect(existsSync(dirs.plan)).toBe(false);
    expect(existsSync(dirs["review-pass"])).toBe(false);
  });

  it("a planner that writes files gets a warning and the file never reaches the work commit", async () => {
    const { actorId, ticket } = await seedTicket("Plan scribble");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_PLAN = "1";
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const out = getRunOutput(runId, 0);
    expect(out?.status).toBe("passed");
    expect(out?.chunk).toContain("[forge: planner changed files in its read-only copy; discarded: plan-scribble.txt]");
    expect(await sandboxDiff(workdir, ticket.id)).not.toContain("plan-scribble.txt");
    expect(existsSync(join(workdir, "plan-scribble.txt"))).toBe(false);
  });

  it("a reviewer that writes files fails the run", async () => {
    const { actorId, ticket } = await seedTicket("Review scribble");
    setScript("plan,work,review-pass", true);
    process.env.FAKE_WRITE_REVIEW = "1";
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report");
    expect(reports.some((c) =>
      c.body.includes("reviewer changed files in its read-only copy") && c.body.includes("review-scribble.txt"),
    )).toBe(true);

    await waitForPersistedRun(runId);
    const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
    expect(item?.resumeMode).toBe("review");
  });

  it("a worker that writes nothing settles failed with cause no_changes and spawns neither checks nor review", async () => {
    const { actorId, ticket } = await seedTicket("No changes");
    await withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
      setScript("plan,work,review-pass");
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      expect(getRunOutput(runId, 0)?.status).toBe("failed");
      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).not.toContain("=== FORGE review");
      expect(chunk).not.toContain("=== FORGE checks ===");
      expect((await waitForPersistedRun(runId)).cause).toBe("no_changes");
      expect((await getTicket(ticket.id)).status).toBe("planned");
      const reports = (await listComments(ticket.id)).filter((c) => c.kind === "report");
      expect(reports.some((c) => c.body.includes("no changes: work stage produced no diff") && c.body.includes("REPORT: changed x"))).toBe(true);
      expect(await hasCommitsToPromote(workdir, ticket.id)).toBe(false);
    });
  });

  it("an EXPORT-TO run that writes only .forge/out still reaches review", async () => {
    const exportTarget = mkdtempSync(join(tmpdir(), "forge-runs-export-"));
    try {
      const { actorId, ticket } = await seedTicket("EXPORT-TO no commit");
      const t = await getTicket(ticket.id);
      await updateTicket(actorId, ticket.id, t.version, { body: `spec\nEXPORT-TO: ${exportTarget}` });

      process.env.FAKE_WRITE_PATH = ".forge/out/x.txt";
      setScript("plan,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      const chunk = getRunOutput(runId, 0)?.chunk ?? "";
      expect(chunk).toContain("=== FORGE review");
      const persisted = await waitForPersistedRun(runId);
      expect(persisted.cause).not.toBe("no_changes");
    } finally {
      rmSync(exportTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("a second plan is told which files the branch already changes", async () => {
    const { actorId, ticket } = await seedTicket("Second plan names branch files");
    await ensureSandbox(workdir, ticket.id);
    writeFileSync(join(sandboxRoot, ticket.id, "result.txt"), "first pass");
    await forgeCommit(ticket.id, "first work");

    setScript("echo-prompt");
    const withBranch = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(withBranch.runId);
    const chunk = getRunOutput(withBranch.runId, 0)?.chunk ?? "";
    expect(chunk).toContain("result.txt");
    expect(chunk).toContain("must list each of them that stays");

    const { actorId: actor2, ticket: fresh } = await seedTicket("Plan on a clean branch");
    await ensureSandbox(workdir, fresh.id);
    setScript("echo-prompt");
    const clean = await startPipeline(actor2, relayConfig(), {
      ticketId: fresh.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(clean.runId);
    expect(getRunOutput(clean.runId, 0)?.chunk ?? "").not.toContain("already changes");
  });

  // Seeds a planned ticket whose sandbox branch already holds one unreviewed commit (result.txt).
  async function seedReworkBranch(title: string) {
    const { actorId, ticket } = await seedTicket(title);
    await ensureSandbox(workdir, ticket.id);
    writeFileSync(join(sandboxRoot, ticket.id, "result.txt"), "first pass");
    await forgeCommit(ticket.id, "first work");
    const t = await getTicket(ticket.id);
    await addComment(actorId, ticket.id, "The plan\nFiles: result.txt", "plan");
    await updateTicket(actorId, ticket.id, t.version, { status: "planned" });
    return { actorId, ticket };
  }

  it("rework on a branch with an unreviewed commit and an empty work stage reaches review", async () => {
    const { actorId, ticket } = await seedReworkBranch("Rework unreviewed commit");

    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("=== FORGE work made no new change; reviewing the existing branch work ===");
    expect(chunk).toContain("=== FORGE review");
    expect((await waitForPersistedRun(runId)).cause).not.toBe("no_changes");
  });

  it("rework on a branch whose HEAD already has a later admin PASS settles no_changes", async () => {
    const { actorId, ticket } = await seedReworkBranch("Rework already passed");
    await addComment(actorId, ticket.id, "ok\nVERDICT: PASS", "review");

    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).not.toContain("=== FORGE review");
    expect(chunk).not.toContain("reviewing the existing branch work");
    expect((await waitForPersistedRun(runId)).cause).toBe("no_changes");
  });

  it("rework where the latest admin PASS predates the HEAD commit reaches review", async () => {
    const { actorId, ticket } = await seedReworkBranch("Rework stale pass");
    // PASS first, then a commit whose committer date is an hour ahead: the PASS is older than HEAD.
    await addComment(actorId, ticket.id, "ok\nVERDICT: PASS", "review");
    writeFileSync(join(sandboxRoot, ticket.id, "result.txt"), "second pass");
    const sbx = join(sandboxRoot, ticket.id);
    execFileSync("git", ["add", "-A"], { cwd: sbx });
    execFileSync("git", ["-c", "user.email=forge@vibeops.local", "-c", "user.name=VibeOps Forge",
      "commit", "-m", "second work"], {
      cwd: sbx,
      env: { ...process.env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 3600} +0000` },
    });

    setScript("work,review-pass");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("=== FORGE review");
    expect((await waitForPersistedRun(runId)).cause).not.toBe("no_changes");
  });
});

describe("empty agent output", () => {
  it("an empty plan fails the run and leaves the ticket open with no plan saved", async () => {
    const { actorId, ticket } = await seedTicket("Empty plan");
    setScript("empty");
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
    expect((await getTicket(ticket.id)).status).toBe("open");
    expect((await listComments(ticket.id)).filter((c) => c.kind === "plan")).toHaveLength(0);
  });

  it("a planned ticket with no saved plan is planned again instead of reusing nothing", async () => {
    const { actorId, ticket } = await seedTicket("No saved plan");
    await updateTicket(actorId, ticket.id, ticket.version, { status: "planned" });
    setScript("plan,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    const plans = (await listComments(ticket.id)).filter((c) => c.kind === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0].body.trim().length).toBeGreaterThan(0);
  });

  it("an empty review settles failed (reviewer unreachable), not rejected", async () => {
    const { actorId, ticket } = await seedTicket("Empty review");
    setScript("plan,work,empty", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    expect(getRunOutput(runId, 0)?.status).toBe("failed");
  });
});

describe("gate directives in planner output", () => {
  it("are not seeded into the ticket spec", async () => {
    const { actorId, ticket } = await seedTicket("Directive in plan");
    setScript("plan-directive,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const fresh = await getTicket(ticket.id);
    expect(fresh.body).toContain("do the thing");
    expect(fresh.body).not.toMatch(/GATE-OVERRIDE|ALLOW-FILES/);
    const plan = (await listComments(ticket.id)).find((c) => c.kind === "plan");
    expect(plan?.body).toContain("GATE-OVERRIDE: all"); // the plan comment is the verbatim record
  });
});

describe("plan comments from member keys", () => {
  it("are ignored: the admin plan stays the declared file set for the gate", async () => {
    const { actorId, ticket } = await seedTicket("Member plan comment");
    setScript("plan,work,review-fail", true);
    const first = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(first.runId);
    expect((await getTicket(ticket.id)).status).toBe("planned");

    const { actor: member } = await createActor({ name: uniq("member-planner"), kind: "agent" });
    await addComment(member.id, ticket.id, "1. do the thing\nFiles: forge-made.txt, stray-file.txt", "plan");

    writeFileSync(counterFile, "0");
    setScript("work,review-pass", true);
    process.env.FAKE_WRITE_STRAY = "1";
    try {
      const second = await startPipeline(actorId, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(second.runId);
      expect(getRunOutput(second.runId, 0)?.status).toBe("rejected");
      const review = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "review");
      expect(review?.body).toContain("File(s) outside the plan-declared set: stray-file.txt");
    } finally {
      delete process.env.FAKE_WRITE_STRAY;
    }
  });
});

describe("forge evidence and EXPORT-TO end to end", () => {
  it("operator evidence e2e: copies files, lists in plan/work/review prompts, and refuses forbidden paths", async () => {
    const qa = mkdtempSync(join(tmpdir(), "forge-qa-"));
    const forbidden = join(vibeopsHome(), ".vibeops", "config.json");
    try {
      writeFileSync(join(qa, "confirmed.txt"), "confirmed steps\n");
      writeFileSync(join(qa, "qa-result.json"), '{"status":"failed"}\n');

      const { actor } = await createActor({ name: uniq("forge-admin"), kind: "human", role: "admin" });
      const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
      const ticket = await createTicket(actor.id, {
        projectId: project.id,
        title: "Operator Evidence E2E",
        body: `spec\nEVIDENCE: ${qa}\nEVIDENCE: ${forbidden}`,
      });

      process.env.FAKE_WRITE_PATH = "forge-made.txt";
      setScript("plan,echo-prompt");

      const cfg = relayConfig();
      cfg.agents.fake.skillAllowlist = ["none"];
      const { runId } = await startPipeline(actor.id, cfg, {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);
      await waitForPersistedRun(runId);

      const output = getRunOutput(runId, 0);
      const chunk = output?.chunk ?? "";

      const prefix = `.forge/operator-evidence/1-${basename(qa)}`;
      expect(chunk).toContain(`${prefix}/confirmed.txt`);
      expect(chunk).toContain(`${prefix}/qa-result.json`);
      expect(chunk).toContain("before changing code");
      expect(chunk).toContain("when judging the acceptance criteria");
      expect(chunk).toContain(`forge: EVIDENCE refused: ${forbidden}`);
      expect(chunk).toContain("forge: operator evidence: 2 file(s) copied");

      const comments = await listComments(ticket.id);
      expect(comments.find((c) => c.body.includes("reviewer changed files"))).toBeUndefined();
      expect(comments.find((c) => c.body.includes("planner changed files"))).toBeUndefined();
    } finally {
      rmSync(qa, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("evidence end to end: copies evidence, lists in review prompt, and does not trip stray check", async () => {
    const exportTarget = mkdtempSync(join(tmpdir(), "forge-runs-export-"));
    const reviewLsFile = join(tmpdir(), `forge-review-ls-${Date.now()}.txt`);
    try {
      const { actor } = await createActor({ name: uniq("forge-admin"), kind: "human", role: "admin" });
      const project = await createProject({ key: uniq("forge-proj"), name: "Forge" });
      const ticket = await createTicket(actor.id, {
        projectId: project.id,
        title: "Evidence E2E",
        body: `human spec\nEXPORT-TO: ${exportTarget}`,
      });

      const sbx = await ensureSandbox(workdir, ticket.id);
      mkdirSync(join(sbx, ".forge", "out"), { recursive: true });
      writeFileSync(join(sbx, ".forge", "out", "post.txt"), "post\n");

      process.env.FAKE_WRITE_PATH = ".forge/evidence/shot.png";
      process.env.FAKE_REVIEW_LS = reviewLsFile;
      setScript("plan,echo-prompt");

      const { runId } = await startPipeline(actor.id, relayConfig(), {
        ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
      });
      await awaitRun(runId);

      await waitForPersistedRun(runId);
      const comments = await listComments(ticket.id);
      const bouncedComment = comments.find((c) => c.body.includes("reviewer changed files"));
      expect(bouncedComment).toBeUndefined();

      const output = getRunOutput(runId, 0);
      const chunk = output?.chunk ?? "";
      expect(chunk).toContain("Evidence images, open each with Read: .forge/evidence/shot.png");
      expect(chunk).toContain("EXPORT OUTPUTS");
      expect(chunk).toContain(".forge/out/");

      expect(existsSync(reviewLsFile)).toBe(true);
      expect(readFileSync(reviewLsFile, "utf-8").trim()).toBe("shot.png");
    } finally {
      rmSync(exportTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      try { rmSync(reviewLsFile, { force: true }); } catch {}
    }
  });

  it("ticket without EXPORT-TO: work prompt does not contain .forge/out/", async () => {
    const { actorId, ticket } = await seedTicket("No export ticket");
    await updateTicket(actorId, ticket.id, ticket.version, { body: "human spec without export" });
    setScript("plan,echo-prompt");

    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);

    const output = getRunOutput(runId, 0);
    const chunk = output?.chunk ?? "";
    expect(chunk).not.toContain(".forge/out/");
  });
});

describe("sandbox disk guard", () => {
  const MB = 1024 * 1024;

  describe("resolveMinFreeBytes", () => {
    it("defaults to 2048 MB", () => {
      expect(resolveMinFreeBytes(null)).toBe(2048 * MB);
      expect(resolveMinFreeBytes("abc")).toBe(2048 * MB);
      expect(resolveMinFreeBytes("0")).toBe(2048 * MB);
      expect(resolveMinFreeBytes("-5")).toBe(2048 * MB);
    });

    it("parses valid numeric setting", () => {
      expect(resolveMinFreeBytes("100")).toBe(100 * MB);
    });
  });

  it("startPipeline refuses with ConflictError and creates no run when the sandbox volume is low", async () => {
    const { actorId, ticket } = await seedTicket("Disk full start");
    diskSpaceReader.read = () => ({ freeBytes: 100 * MB, totalBytes: 1000 * MB });
    await expect(startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" })).rejects.toThrow(ConflictError);
    await expect(startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" })).rejects.toThrow(/disk full/);
    const rows = await db.select().from(forgeRuns).where(eq(forgeRuns.ticketId, ticket.id));
    expect(rows.length).toBe(0);
    expect((await getTicket(ticket.id)).status).toBe("open");
  });

  it("DiskFullError mid-pipeline settles failed with cause disk_full and is not resumable", async () => {
    const { actorId, ticket } = await seedTicket("Disk full mid");
    setScript("plan,work,review-pass", true);
    let calls = 0;
    diskSpaceReader.read = () => ({ freeBytes: ++calls === 1 ? 1e12 : 100 * MB, totalBytes: 2e12 });
    const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
    await awaitRun(runId);
    const row = await waitForPersistedRun(runId);
    expect(row.status).toBe("failed");
    expect(row.cause).toBe("disk_full");
    expect(row.causeDetail).toMatch(/disk full/);
    const [item] = await listInterruptedRuns(relayConfig(), ticket.id);
    expect(item.resumable).toBe(false);
    expect(item.resumeMode).toBe(null);
    expect(item.reason).toBe("disk full on the sandbox volume; free space, then start again");
    expect(sandboxExists(ticket.id)).toBe(false);
  });
});

describe("missing planned files retry", () => {
  let cwdOut: string, promptOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    promptOut = join(counterDir, "prompt.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
    process.env.FAKE_PROMPT_OUT = promptOut;
  });
  afterEach(() => {
    delete process.env.FAKE_CWD_OUT;
    delete process.env.FAKE_PROMPT_OUT;
  });
  const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

  it("retries once before review when the first pass skips a planned file", async () => {
    const { actorId, ticket } = await seedTicket("Missing planned file");
    setScript("plan-files,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("forge: planned file(s) not changed: tests/missing.test.ts; running one local retry before review");
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    // FAKE_PROMPT_OUT keeps the last work prompt = the retry prompt
    expect(readFileSync(promptOut, "utf-8")).toContain("your diff does not change them: tests/missing.test.ts");
    expect(chunk.indexOf("planned file(s) not changed")).toBeLessThan(chunk.indexOf("=== FORGE review"));
    expect(modes()).toContain("review-pass");
  });

  it("the second pass for missing files knows the report of the first one", async () => {
    const { actorId, ticket } = await seedTicket("Second pass knows first report");
    setScript("plan-files,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const retryPrompt = readFileSync(promptOut, "utf-8");
    expect(retryPrompt).toMatch(/<UNTRUSTED label="first-pass-report">[\s\S]*REPORT: changed x[\s\S]*<\/UNTRUSTED>/);
    expect(retryPrompt).toContain("A file may stay unchanged when the report of the first pass gives a reason for that or when a rule of the ticket forbids the change");
    expect(retryPrompt).toContain("Never undo what the first pass took back on purpose.");
  });

  it("the reviewer and the ticket also get the report of the second pass", async () => {
    const { actorId, ticket } = await seedTicket("Report of the second pass");
    process.env.FAKE_PROMPT_MODE = "review-pass";
    try {
      setScript("plan-files,work,work,review-pass", true);
      const { runId } = await startPipeline(actorId, relayConfig(), { ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" });
      await awaitRun(runId);
      const both = /REPORT: changed x[\s\S]*the worker ran once more \(missing-files\) and reports:\][\s\S]*REPORT: changed x/;
      expect(readFileSync(promptOut, "utf-8")).toMatch(both);
      expect((await listComments(ticket.id)).find((c) => c.kind === "report")?.body).toMatch(both);
    } finally {
      delete process.env.FAKE_PROMPT_MODE;
    }
  });

  it("no retry when every planned file changed", async () => {
    const { actorId, ticket } = await seedTicket("All planned files changed");
    setScript("plan-files-ok,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.chunk ?? "").not.toContain("planned file(s) not changed");
    expect(modes().filter((m) => m === "work")).toHaveLength(1);
    expect(modes()).toContain("review-pass");
  });
});

describe("outside files retry", () => {
  let cwdOut: string, promptOut: string;
  beforeEach(() => {
    cwdOut = join(counterDir, "cwd.txt");
    promptOut = join(counterDir, "prompt.txt");
    process.env.FAKE_CWD_OUT = cwdOut;
    process.env.FAKE_PROMPT_OUT = promptOut;
  });
  afterEach(() => {
    delete process.env.FAKE_CWD_OUT;
    delete process.env.FAKE_PROMPT_OUT;
    delete process.env.FAKE_OUTSIDE;
  });
  const modes = () => readFileSync(cwdOut, "utf-8").trim().split("\n").map((l) => l.split("\t")[0]);

  it("all taken back: reaches review with two work calls", async () => {
    const { actorId, ticket } = await seedTicket("Outside file reverted");
    process.env.FAKE_OUTSIDE = "revert";
    setScript("plan-files-ok,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).toContain("forge: file(s) outside the plan: outside-extra.txt; running one local retry before review");
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    expect(readFileSync(promptOut, "utf-8")).toContain("outside-extra.txt");
    expect(readFileSync(promptOut, "utf-8")).toContain("NEEDS-FILE:");
    expect(modes()).toContain("review-pass");
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
  });

  // A file with a reason now goes to the reviewer; the stops are in forge-asked-files.test.ts.
  it("NEEDS-FILE: a file with a reason reaches review and the reviewer decides", async () => {
    const { actorId, ticket } = await seedTicket("Outside file needed");
    process.env.FAKE_OUTSIDE = "need";
    setScript("plan-files-ok,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(getRunOutput(runId, 0)?.status).toBe("passed");
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    expect(modes()).toContain("review-pass");
  });

  it("still there without a line: review gate blocks as today", async () => {
    const { actorId, ticket } = await seedTicket("Outside file kept");
    process.env.FAKE_OUTSIDE = "keep";
    setScript("plan-files-ok,work,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(modes().filter((m) => m === "work")).toHaveLength(2);
    expect(modes()).toContain("review-pass");
    expect(getRunOutput(runId, 0)?.status).toBe("rejected");
    const review = [...(await listComments(ticket.id))].reverse().find((c) => c.kind === "review");
    expect(review?.body).toContain("File(s) outside the plan-declared set: outside-extra.txt");
  });

  it("no outside files: makes one work call and no retry log", async () => {
    const { actorId, ticket } = await seedTicket("No outside files");
    setScript("plan-files-ok,work,review-pass", true);
    const { runId } = await startPipeline(actorId, relayConfig(), {
      ticketId: ticket.id, planAgent: "fake", workAgent: "fake", reviewAgent: "fake",
    });
    await awaitRun(runId);
    expect(modes().filter((m) => m === "work")).toHaveLength(1);
    expect(getRunOutput(runId, 0)?.chunk ?? "").not.toContain("outside the plan");
    expect(modes()).toContain("review-pass");
  });
});
