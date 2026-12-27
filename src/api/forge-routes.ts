import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Hono } from "hono";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { comments, tickets, type Actor } from "../db/schema.js";
import { loadRelayConfig } from "../relay/config.js";
import { effortLevels, splitEffort } from "../relay/effort.js";
import { relayConfigPath, writeRelayConfig } from "../relay/bootstrap-config.js";
import { addLocalLane, localLaneConfigDir, localLanesRoot, upstreamKeySetting } from "../relay/local-lane.js";
import { engine } from "../local-llm/engine.js";
import { runLocalCheck } from "../relay/local-check.js";
import { findLocalServers } from "../local-llm/found.js";
import { runDoctor } from "../relay/doctor.js";
import { parseVerdict, fenceUntrusted, UNTRUSTED_CLAUSE } from "../relay/prompts.js";
import { startPipeline, resolvePicks, downEngineLanes, composite, listRunsWithHistory, getRunOutput, getSettledRunOutput, stopRun, resolveWorkdir, hasActiveRun, latestRunStatus, reviewDiffPayload, activeStageForTicket, latestRunPolicy, latestRunPolicies, markPolicyWaived, listInterruptedRuns, cleanupMergedSandboxes, parsePair, RUN_STATUSES, type RunListOpts, resolveMinFreeBytes } from "../forge/runs.js";
import { openBlockers, queueStart, takeBack } from "../forge/waiting.js";
import {
  sandboxExists, branchName, currentBranch, sandboxBaseBranch, sandboxDiff, promoteSandbox, discardSandbox, assertTicketId, hasCommitsToPromote, sandboxDiffSummary, sandboxHeadHash, sandboxActivity, sandboxWorkingDiff, withReadOnlyView,
  attachmentsDir, exportOutputs, validateExportPath, workdirDirtyFiles, checkSandboxDisk, sandboxUsage,
  sandboxPath, sandboxDiffNamesNoRenames, sandboxBaseMoved, syncSandboxWithBase,
} from "../forge/sandbox.js";
import { resolveChecks, selectChecks, runChecks, formatChecks, resolveCheckTimeoutMs } from "../forge/checks.js";
import { redactSecrets } from "../forge/redact.js";
import { projectOfFolder, runReview } from "../forge/review-command.js";
import { startJob } from "../services/jobs.js";
import { respondWithJob } from "./job-routes.js";
import { listSkillDir } from "../forge/skills.js";
import { forgeMetrics, findRecurringFailures, workerResults } from "../forge/metrics.js";
import { indexRepoDocs } from "../services/knowledge.js";
import { pickAgents, pairsForRole } from "../forge/router.js";
import { runAgent, killTree } from "../relay/invoke.js";
import { resolveCmd } from "../relay/config.js";
import { createTicket, updateTicket } from "../services/tickets.js";
import { listProjects, normalizePath } from "../services/projects.js";
import { getTicket } from "../services/history.js";
import { parseGateOverrides, parseExportTo } from "../forge/policy.js";
import { addComment, listComments, COMMENT_PAGE } from "../services/comments.js";
import { listActors } from "../services/actors.js";
import { ConflictError, NotFoundError, publicMessage, errorReason } from "../services/errors.js";
import { deleteSetting, getSetting, setSetting } from "../services/settings.js";
import { fetchCatalog } from "../chat/catalog.js";
import { getKnownModelsForAgent } from "../relay/known-models.js";
import { requireAdmin } from "./auth.js";
import { getCandidates, getInUse, getLessons, getProposals, promoteCandidate, rejectCandidate, removeInUse, type LessonEntry } from "../forge/lessons.js";

export { attachmentsDir };

const ATTACH_MAX_BYTES = 10 * 1024 * 1024;
const SEND_BACK_MAX_CHARS = 40_000;
const SHOWN_DIFF = 150_000;
const PROMOTE_CHECKS_NOTE = "forge: the base branch moved since the review, so promote runs the checks on the merged result";

// Magic-byte sniff at the trust boundary — never trust client filename/ext.
function sniffImageExt(buf: Buffer): "png" | "jpg" | "gif" | "webp" | null {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "gif";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

const ATTACHMENT_FILE_RE = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
const ATTACHMENT_CONTENT_TYPE: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AppEnv = { Variables: { actor: Actor } };

function forgeConfig() {
  return loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG);
}

const REWORK_INSTRUCTION =
  "This is a rework pass on an existing sandbox with prior commits. Address ONLY the review " +
  "findings shown above; do not add scope, refactor unrelated code, or re-architect. Keep the diff minimal.";

// Optional agent/model picks for rework/resume. Omitted agents stay "auto" (today's
// behaviour); supplied values get the same shape checks as /forge/pipeline, and
// unknown agent/model names are rejected by startPipeline (caught -> 400).
function agentPicks(body: Record<string, unknown>):
  { error: string } | { planAgent: string; workAgent: string; reviewAgent: string; planModel?: string; workModel?: string; reviewModel?: string } {
  const { planAgent = "auto", workAgent = "auto", reviewAgent = "auto", planModel, workModel, reviewModel } = body;
  for (const [key, val] of Object.entries({ planAgent, workAgent, reviewAgent })) {
    if (typeof val !== "string" || !val) return { error: `${key} must be a non-empty string` };
  }
  for (const [key, val] of Object.entries({ planModel, workModel, reviewModel })) {
    if (val !== undefined && typeof val !== "string") return { error: `${key} must be a string` };
  }
  return { planAgent, workAgent, reviewAgent, planModel, workModel, reviewModel } as { planAgent: string; workAgent: string; reviewAgent: string; planModel?: string; workModel?: string; reviewModel?: string };
}

async function inheritPicks(ticketId: string, body: Record<string, unknown>, statuses: string[]): Promise<Record<string, unknown>> {
  const prev = (await listRunsWithHistory(ticketId)).find((r) => statuses.includes(r.status));
  if (!prev) return body;
  const config = forgeConfig();
  const out = { ...body };
  for (const role of ["plan", "work", "review"] as const) {
    if (body[`${role}Agent`] !== undefined || body[`${role}Model`] !== undefined) continue;
    const { agent, model } = parsePair(prev.agents[role]);
    const { model: bareModel, effort } = splitEffort(model);
    const pair = pairsForRole(config, role).find((p) => p.agent === agent && p.model?.toLowerCase() === bareModel?.toLowerCase());
    if (pair) { out[`${role}Agent`] = pair.agent; out[`${role}Model`] = effort ? `${pair.model ?? ""}#${effort}` : pair.model; }
  }
  return out;
}

const workdirLocks = new Map<string, Promise<unknown>>();

export async function withWorkdirLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (workdirLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  workdirLocks.set(key, tail);
  try { return await run; } finally { if (workdirLocks.get(key) === tail) workdirLocks.delete(key); }
}

// Resolves when no promote holds a lock: the server waits for this before it ends.
export async function promotesIdle(): Promise<void> {
  while (workdirLocks.size) await Promise.all(workdirLocks.values());
}

// The promote gate is a security control: only ADMIN-authored review comments
// count, or any member key could post "VERDICT: PASS" and unlock Promote for
// unreviewed sandbox code. (Forge itself writes reviews as the admin who
// started the run; member relay reviewers still close tickets their own way.)
export async function lastVerdict(ticketId: string): Promise<"pass" | "fail" | null> {
  return [...(await lastVerdicts([ticketId])).values()][0] ?? null;
}

export async function lastVerdicts(ticketIds: string[]): Promise<Map<string, "pass" | "fail">> {
  const admins = (await listActors()).filter((a) => a.role === "admin").map((a) => a.id);
  const reviews: { ticketId: string; createdAt: Date; pass: boolean }[] = [];
  for (let i = 0; i < ticketIds.length; i += COMMENT_PAGE) {
    const ids = ticketIds.slice(i, i + COMMENT_PAGE);
    const rows = await db.selectDistinctOn([comments.ticketId], { ticketId: comments.ticketId, body: comments.body, createdAt: comments.createdAt })
      .from(comments).where(and(inArray(comments.ticketId, ids), eq(comments.kind, "review"), inArray(comments.authorId, admins)))
      .orderBy(comments.ticketId, desc(comments.createdAt), desc(comments.id));
    reviews.push(...rows.map((r) => ({ ticketId: r.ticketId, createdAt: r.createdAt, pass: parseVerdict(r.body).pass })));
  }
  const verdicts = new Map<string, "pass" | "fail">();
  const policies = await latestRunPolicies(reviews.map((r) => r.ticketId));
  for (const review of reviews) {
    // A verdict belongs to the run that produced it. If the latest run started
    // after this review was written, the review is a PREVIOUS run's verdict --
    // show none until the current run produces its own review.
    const policy = policies.get(review.ticketId);
    if (policy && review.createdAt.getTime() < policy.startedAt.getTime()) continue;
    // The sentinel can fire after the reviewer's PASS was stored; that PASS must not unlock promote.
    verdicts.set(review.ticketId, review.pass && policy?.cause !== "sandbox_escape" ? "pass" : "fail");
  }
  return verdicts;
}

// Failed or interrupted promote checks leave the merged base in the sandbox branch, so the branch then looks
// current. The note on the ticket records that checks are still owed, until a newer admin review answers it.
async function promoteChecksOwed(ticketId: string): Promise<boolean> {
  const admins = new Set((await listActors()).filter((a) => a.role === "admin").map((a) => a.id));
  const newest = [...(await listComments(ticketId))].reverse()
    .find((c) => admins.has(c.authorId) && (c.kind === "review" || c.body === PROMOTE_CHECKS_NOTE));
  return newest?.body === PROMOTE_CHECKS_NOTE;
}

export const UNREGISTERED_REVIEW_PATH_ERROR =
  "path is not a registered project or a worktree of one: register it with POST /projects or PATCH /projects/:id (setting repoPath) and try again";

export function registerForgeRoutes(app: Hono<AppEnv>): void {
  app.post("/forge/attachments", requireAdmin, async (c) => {
    const { dataBase64, name } = await c.req.json().catch(() => ({}));
    if (typeof dataBase64 !== "string" || !dataBase64) return c.json({ error: "dataBase64 required" }, 400);
    const buf = Buffer.from(dataBase64, "base64");
    if (buf.length === 0) return c.json({ error: "empty or invalid image data" }, 400);
    if (buf.length > ATTACH_MAX_BYTES) return c.json({ error: "file exceeds 10MB limit" }, 400);
    const ext = sniffImageExt(buf);
    if (!ext) return c.json({ error: "unsupported type; allowed: png, jpg, gif, webp" }, 400);
    const dir = attachmentsDir();
    mkdirSync(dir, { recursive: true });
    const abs = join(dir, `${randomUUID()}.${ext}`);
    writeFileSync(abs, buf);
    // Forward-slash the path so the markdown link stays intact on Windows.
    const alt = ((typeof name === "string" ? name : "").replace(/[[\]()\r\n]/g, "").trim() || "attachment").slice(0, 80);
    return c.json({ path: abs, markdown: `![${alt}](${abs.replace(/\\/g, "/")})` }, 201);
  });

  app.get("/forge/attachments/:file", requireAdmin, async (c) => {
    const file = c.req.param("file");
    const m = file.match(ATTACHMENT_FILE_RE);
    if (!m) return c.notFound();
    const dir = resolve(attachmentsDir());
    const abs = resolve(dir, file);
    if (!abs.startsWith(dir + sep) || !existsSync(abs)) return c.notFound();
    c.header("Content-Type", ATTACHMENT_CONTENT_TYPE[m[1]]);
    return c.body(readFileSync(abs));
  });

  app.get("/forge/agents", requireAdmin, async (c) => {
    // Same contract as /forge/doctor: no file is an empty list, a broken file
    // reports what is wrong with it instead of a bare 500.
    if (!existsSync(relayConfigPath())) return c.json([]);
    let config;
    try {
      config = forgeConfig();
    } catch (e) {
      try {
        const path = relayConfigPath();
        const raw = JSON.parse(readFileSync(path, "utf-8"));
        if (raw && typeof raw === "object" && raw.agents && typeof raw.agents === "object") {
          let repaired = false;
          for (const [, a] of Object.entries(raw.agents as Record<string, any>)) {
            if (a.type === "sdk" && Array.isArray(a.roles) && a.roles.some((r: string) => r !== "work")) {
              a.roles = ["work"];
              repaired = true;
            }
            if (Array.isArray(a.models) && a.models.length === 0) {
              delete a.models;
              repaired = true;
            }
          }
          if (repaired) {
            writeRelayConfig(raw);
            config = forgeConfig();
          }
        }
      } catch {}
      if (!config) {
        return c.json({ error: publicMessage(e) }, 400);
      }
    }
    return c.json(Object.entries(config.agents).map(([name, a]) => {
      let models = a.models ?? [];
      if (models.length === 0) {
        const known = getKnownModelsForAgent(name);
        if (known.length > 0) {
          models = known.map((k) => ({ name: k.id || k.name, tier: k.tier, quality: k.quality }));
        }
      }
      return {
        name,
        roles: a.roles,
        models: models.map((m) => ({ ...m, efforts: effortLevels(a, m.name, name) })),
        type: a.type ?? "cli",
        ...(a.local === true ? { local: true, baseUrl: a.baseUrl } : {}),
      };
    }));
  });

  app.get("/forge/skills", requireAdmin, async (c) => {
    const config = forgeConfig();
    const names = new Set([
      ...listSkillDir(join(homedir(), ".claude", "skills")),
      ...listSkillDir(join(config.workdir, ".claude", "skills")),
    ]);
    return c.json([...names].map((name) => ({ name })));
  });

  app.get("/forge/doctor", requireAdmin, async (c) => {
    const fresh = c.req.query("fresh") === "true";
    // No relay.json yet is an empty list, not a failure. A config that exists
    // but is unreadable returns its real parse/validation message: this is the
    // user's own local file, and a generic "internal error" tells them nothing
    // about what to fix.
    if (!existsSync(relayConfigPath())) return c.json([]);
    let config;
    try {
      config = forgeConfig();
    } catch (e) {
      return c.json({ error: publicMessage(e) }, 400);
    }
    return c.json(await runDoctor(config, { fresh }));
  });

  app.get("/forge/metrics", requireAdmin, async (c) => {
    const projectId = c.req.query("projectId");
    if (projectId !== undefined && projectId !== "" && !UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    const weeksParam = c.req.query("weeks");
    let weeks = 8;
    if (weeksParam !== undefined && weeksParam !== "") {
      if (!/^\d+$/.test(weeksParam)) {
        return c.json({ error: "weeks must be an integer from 1 to 52" }, 400);
      }
      weeks = Number(weeksParam);
      if (weeks < 1 || weeks > 52) {
        return c.json({ error: "weeks must be an integer from 1 to 52" }, 400);
      }
    }
    return c.json(await forgeMetrics({ projectId: projectId || undefined, weeks }));
  });

  app.get("/forge/results", requireAdmin, async (c) => {
    const projectId = c.req.query("projectId");
    if (projectId !== undefined && projectId !== "" && !UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    const daysParam = c.req.query("days");
    let days = 30;
    if (daysParam !== undefined && daysParam !== "") {
      if (!/^\d+$/.test(daysParam)) {
        return c.json({ error: "days must be an integer from 1 to 365" }, 400);
      }
      days = Number(daysParam);
      if (days < 1 || days > 365) {
        return c.json({ error: "days must be an integer from 1 to 365" }, 400);
      }
    }
    return c.json(await workerResults({ projectId: projectId || undefined, days }));
  });

  app.post("/forge/recurring-failures/file", requireAdmin, async (c) => {
    const projectId = c.req.query("projectId") ?? "";
    if (!UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    const groups = await findRecurringFailures(projectId);
    const filed: { key: string; ticketId: string; title: string }[] = [];
    const skipped: { key: string; ticketId: string }[] = [];
    const actorId = c.get("actor").id;

    // ponytail: no lock, so two concurrent calls could double-file. The upgrade path is a unique sourceKey.
    for (const group of groups) {
      const title = `Recurring forge failure: ${group.key}`;
      const [existing] = await db
        .select({ id: tickets.id })
        .from(tickets)
        .where(and(eq(tickets.projectId, projectId), eq(tickets.title, title), ne(tickets.status, "closed")))
        .limit(1);

      if (existing) {
        skipped.push({ key: group.key, ticketId: existing.id });
        continue;
      }

      const exampleLines = group.ticketIds.map((id) => `- /tickets/${id}`).join("\n");
      const body = `${group.count} failed or rejected forge runs in the last 7 days (threshold 3).\n\nExample tickets:\n${exampleLines}`;
      const created = await createTicket(actorId, { projectId, title, body });
      filed.push({ key: group.key, ticketId: created.id, title });
    }

    return c.json({ filed, skipped });
  });

  const proposalView = (e: LessonEntry, index: number) => ({
    index,
    text: e.text,
    seen: e.n,
    auto: e.u !== undefined ? e.u : null,
    remark: e.x === "nohelp" ? "did not help" : e.x ?? null,
  });
  const inUseView = (e: LessonEntry, index: number) => ({
    index,
    text: e.text,
    seenAgain: e.a,
    auto: e.u !== undefined ? e.u : null,
  });

  app.get("/forge/lessons/candidates", requireAdmin, async (c) => {
    const projectId = c.req.query("projectId") ?? "";
    if (!UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    const [proposals, inUse, live] = await Promise.all([getProposals(projectId), getInUse(projectId), getLessons(projectId)]);
    return c.json({
      candidates: proposals.map((e) => e.text),
      live,
      proposals: proposals.map(proposalView),
      inUse: inUse.map(inUseView),
    });
  });

  app.get("/forge/lessons/overview", requireAdmin, async (c) => {
    const projectId = c.req.query("projectId") || undefined;
    if (projectId && !UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    const allProjects = await listProjects();
    const targetProjects = projectId ? allProjects.filter((p) => p.id === projectId) : allProjects;
    const rows = await Promise.all(targetProjects.map(async (p) => {
      const [proposals, inUse] = await Promise.all([getProposals(p.id), getInUse(p.id)]);
      return {
        projectId: p.id,
        projectName: p.name,
        proposals: proposals.map(proposalView),
        inUse: inUse.map(inUseView),
      };
    }));
    return c.json(rows);
  });

  app.post("/forge/lessons/promote", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null) as { projectId?: string; index?: unknown; line?: string; text?: string } | null;
    const projectId = body?.projectId ?? "";
    if (!UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    if (typeof body?.index !== "number" || !Number.isInteger(body.index) || body.index < 0) {
      return c.json({ error: "index must be a non-negative integer" }, 400);
    }
    const line = typeof body.line === "string" ? body.line : undefined;
    const text = typeof body.text === "string" ? body.text : undefined;
    const result = await promoteCandidate(c.get("actor").id, projectId, body.index, line, text);
    return c.json(result);
  });

  app.post("/forge/lessons/reject", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null) as { projectId?: string; index?: unknown; line?: string } | null;
    const projectId = body?.projectId ?? "";
    if (!UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    if (typeof body?.index !== "number" || !Number.isInteger(body.index) || body.index < 0) {
      return c.json({ error: "index must be a non-negative integer" }, 400);
    }
    const line = typeof body.line === "string" ? body.line : undefined;
    const result = await rejectCandidate(c.get("actor").id, projectId, body.index, line);
    return c.json(result);
  });

  app.post("/forge/lessons/remove", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => null) as { projectId?: string; index?: unknown; line?: string } | null;
    const projectId = body?.projectId ?? "";
    if (!UUID.test(projectId)) {
      return c.json({ error: "projectId must be a uuid" }, 400);
    }
    if (typeof body?.index !== "number" || !Number.isInteger(body.index) || body.index < 0) {
      return c.json({ error: "index must be a non-negative integer" }, 400);
    }
    const line = typeof body.line === "string" ? body.line : undefined;
    const result = await removeInUse(c.get("actor").id, projectId, body.index, line);
    return c.json(result);
  });

  app.post("/forge/review", requireAdmin, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    for (const k of ["path", "base", "task", "model"] as const) {
      if (body[k] !== undefined && typeof body[k] !== "string") {
        return c.json({ error: `${k} must be a string` }, 400);
      }
    }
    if (body.noModel !== undefined && typeof body.noModel !== "boolean") {
      return c.json({ error: "noModel must be a boolean" }, 400);
    }
    const allowed = new Set<string>();
    let defaultWorkdir: string | undefined;
    if (existsSync(relayConfigPath())) {
      try {
        defaultWorkdir = forgeConfig().workdir;
        allowed.add(normalizePath(resolve(defaultWorkdir)));
      } catch { /* no valid relay config */ }
    }
    for (const p of await listProjects()) {
      if (p.repoPath) allowed.add(normalizePath(resolve(p.repoPath)));
    }
    const rawPath = (body.path as string | undefined) ?? defaultWorkdir;
    if (!rawPath) return c.json({ error: "path required" }, 400);
    const target = resolve(rawPath);
    const norm = normalizePath(target);
    if (!allowed.has(norm) && !(await projectOfFolder(target))) {
      return c.json({ error: UNREGISTERED_REVIEW_PATH_ERROR }, 400);
    }
    const started = startJob(
      "forge-review",
      `forge-review:${norm}`,
      "Review change",
      (ctx) => runReview({
        path: target,
        base: body.base as string | undefined,
        task: body.task as string | undefined,
        model: body.model as string | undefined,
        noModel: body.noModel as boolean | undefined,
        signal: ctx.signal,
        onPhase: (phase) => ctx.progress({ phase }),
      }),
      { cancellable: true },
    );
    if (started.existing) {
      return c.json({ error: "A review of this folder is running already. Wait for it or cancel it." }, 409);
    }
    return respondWithJob(c, started);
  });

  app.get("/forge/auto-picks", requireAdmin, async (c) => {
    const ticketId = c.req.query("ticketId") ?? "";
    if (!UUID.test(ticketId)) return c.json({ error: "ticketId required" }, 400);
    await getTicket(ticketId);
    if (!existsSync(relayConfigPath())) return c.json({});
    try {
      const p = await resolvePicks(forgeConfig(), { ticketId, planAgent: "auto", workAgent: "auto", reviewAgent: "auto" });
      return c.json({ plan: composite(p.planPick), work: composite(p.workPick), review: composite(p.reviewPick) });
    } catch (e) {
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.post("/forge/pipeline", requireAdmin, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { ticketId, planAgent, workAgent, reviewAgent, extraPrompt, planModel, workModel, reviewModel, force, operatorNotes, effort, runAnyway } = body;
    if (typeof ticketId !== "string" || !ticketId) return c.json({ error: "ticketId required" }, 400);
    if (!UUID.test(ticketId)) return c.json({ error: "ticketId must be a uuid" }, 400);
    if (typeof planAgent !== "string" || !planAgent) return c.json({ error: "planAgent required" }, 400);
    if (typeof workAgent !== "string" || !workAgent) return c.json({ error: "workAgent required" }, 400);
    if (typeof reviewAgent !== "string" || !reviewAgent) return c.json({ error: "reviewAgent required" }, 400);
    if (extraPrompt !== undefined && typeof extraPrompt !== "string") {
      return c.json({ error: "extraPrompt must be a string" }, 400);
    }
    if (operatorNotes !== undefined && typeof operatorNotes !== "string") {
      return c.json({ error: "operatorNotes must be a string" }, 400);
    }
    if (runAnyway !== undefined && typeof runAnyway !== "boolean") {
      return c.json({ error: "runAnyway must be a boolean" }, 400);
    }
    for (const [key, val] of Object.entries({ planModel, workModel, reviewModel })) {
      if (val !== undefined && typeof val !== "string") return c.json({ error: `${key} must be a string` }, 400);
    }

    if (effort !== undefined && !["quick", "standard", "max"].includes(effort)) {
      return c.json({ error: 'effort must be "quick", "standard", or "max"' }, 400);
    }

    try {
      // The reviewer must know the instructions of the owner, or it refuses work that follows them.
      const notes = [extraPrompt?.trim() && `The planner and the worker got these instructions:\n${extraPrompt.trim()}`, operatorNotes].filter(Boolean).join("\n\n");
      const startOpts = {
        planAgent, workAgent, reviewAgent, extraPrompt, planModel, workModel, reviewModel, force, operatorNotes: notes || undefined, effort,
      };
      if (!runAnyway) {
        const waitsFor = await openBlockers(ticketId);
        if (waitsFor.length) {
          await queueStart(c.get("actor").id, ticketId, startOpts);
          return c.json({ waiting: true, waitsFor, runId: null }, 202);
        }
      }
      const { runId, doctorWarnings } = await startPipeline(c.get("actor").id, forgeConfig(), {
        ticketId, ...startOpts,
      });
      return c.json({ runId, doctorWarnings }, 201);
    } catch (e) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.get("/forge/runs", requireAdmin, async (c) => {
    const q = c.req.query();
    const opts: RunListOpts = {};
    if (q.limit !== undefined) {
      const n = Number(q.limit);
      if (!Number.isInteger(n) || n < 1 || n > 200) return c.json({ error: "limit must be an integer 1..200" }, 400);
      opts.limit = n;
    }
    if (q.before !== undefined) {
      if (Number.isNaN(Date.parse(q.before))) return c.json({ error: "before must be an ISO timestamp" }, 400);
      opts.before = { startedAt: new Date(q.before).toISOString(), id: q.beforeId || undefined };
    }
    if (q.status !== undefined) {
      if (!(RUN_STATUSES as readonly string[]).includes(q.status)) return c.json({ error: `status must be one of ${RUN_STATUSES.join(", ")}` }, 400);
      opts.status = q.status as RunListOpts["status"];
    }
    if (q.projectId !== undefined) {
      if (!UUID.test(q.projectId)) return c.json({ error: "projectId must be a uuid" }, 400);
      opts.projectId = q.projectId;
    }
    if (q.ticketId && !UUID.test(q.ticketId)) return c.json({ error: "ticketId must be a uuid" }, 400);
    if (q.summary === "1") opts.summary = true;
    return c.json(await listRunsWithHistory(q.ticketId || undefined, opts));
  });

  app.get("/forge/recovery", requireAdmin, async (c) => {
    return c.json({ interrupted: await listInterruptedRuns(forgeConfig()) });
  });

  app.get("/forge/runs/:id/output", requireAdmin, async (c) => {
    const after = Number(c.req.query("after")) || 0;
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "run not found" }, 404);
    const out = getRunOutput(id, after) ?? await getSettledRunOutput(id, after);
    if (!out) return c.json({ error: "run not found" }, 404);
    return c.json(out);
  });

  app.post("/forge/runs/:id/stop", requireAdmin, async (c) =>
    c.json({ stopped: await stopRun(c.req.param("id")) }));

  // Non-UUID ids are rejected by assertTicketId deep in sandbox.ts; surface
  // that as 400 instead of a generic 500.
  app.use("/forge/tickets/:id/*", async (c, next) => {
    try {
      assertTicketId(c.req.param("id"));
    } catch {
      return c.json({ error: "invalid ticket id" }, 400);
    }
    await next();
  });

  app.delete("/forge/tickets/:id/waiting", requireAdmin, async (c) => {
    const removed = await takeBack(c.req.param("id"));
    return c.json({ removed });
  });

  app.get("/forge/tickets/:id/sandbox", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    const policy = await latestRunPolicy(ticketId);
    const protectedViolation = policy && policy.paths.length && !policy.waived ? policy.paths : undefined;
    return c.json({
      exists: sandboxExists(ticketId),
      branch: branchName(ticketId),
      lastVerdict: await lastVerdict(ticketId),
      ...(protectedViolation ? { protectedViolation } : {}),
    });
  });

  app.get("/forge/tickets/:id/sandbox/activity", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    if (!sandboxExists(ticketId)) return c.json({ error: "no sandbox for ticket" }, 404);
    const ticket = await getTicket(ticketId);
    const workdir = await resolveWorkdir(ticket.projectId, forgeConfig());
    const activity = await sandboxActivity(workdir, ticketId);
    return c.json({ stage: activeStageForTicket(ticketId) ?? "review", ...activity });
  });

  app.post("/forge/tickets/:id/resume", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    const config = forgeConfig();
    const item = (await listInterruptedRuns(config, ticketId))[0];
    const ticket = await getTicket(ticketId);
    // No interrupted run recorded: fall back to a normal open/planned start.
    if (item && !item.resumable) return c.json({ error: item.reason }, 409);
    const body = (await c.req.json().catch(() => null)) ?? {};
    const picks = agentPicks(await inheritPicks(ticketId, body, ["interrupted", "failed", "stopped"]));
    if ("error" in picks) return c.json({ error: picks.error }, 400);
    const operatorNotes = typeof body.operatorNotes === "string" ? body.operatorNotes : undefined;
    const requestedStage = typeof body.resumeStage === "string" && ["plan", "work", "review"].includes(body.resumeStage)
      ? (body.resumeStage as any)
      : undefined;
    // A crashed run leaves the ticket in_progress with its latest run interrupted;
    // the interrupted row proves nothing is running (an active run would report
    // "running" and be newer). Recover it like a planned ticket: resumeStage "work"
    // reuses the existing plan and re-runs work with prior review findings, and is
    // the only resumeStage startPipeline accepts for an in_progress ticket. rework's
    // rejected-only guard stays separate.
    const interruptedInProgress = ticket.status === "in_progress"
      && (await latestRunStatus(ticketId)) === "interrupted";
    const resumeStage = requestedStage
      ?? (interruptedInProgress ? "work"
      : item?.resumeMode === "review" ? "review"
      : item?.resumeMode === "work" ? "work" : undefined);
    if (!resumeStage && ticket.status !== "open" && ticket.status !== "planned") {
      return c.json({ error: "ticket must be open or planned to resume" }, 409);
    }
    try {
      const { runId, doctorWarnings } = await startPipeline(c.get("actor").id, config, {
        ticketId, ...picks, operatorNotes, resumeStage,
      });
      return c.json({ runId, doctorWarnings }, 201);
    } catch (e) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.get("/forge/tickets/:id/diff", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    if (!sandboxExists(ticketId)) return c.json({ error: "no sandbox for ticket" }, 404);
    const ticket = await getTicket(ticketId);
    const workdir = await resolveWorkdir(ticket.projectId, forgeConfig());
    const diff = c.req.query("worktree") === "true"
      ? await sandboxWorkingDiff(workdir, ticketId)
      : await sandboxDiff(workdir, ticketId);
    // The page draws every line. What it does not get is said there, because a person decides by this view.
    return c.json({ diff: diff.slice(0, SHOWN_DIFF), ...(diff.length > SHOWN_DIFF ? { cut: diff.length - SHOWN_DIFF } : {}) });
  });

  app.post("/forge/tickets/:id/explain-diff", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    const fresh = c.req.query("fresh") === "true";
    if (!sandboxExists(ticketId)) return c.json({ error: "no sandbox for ticket" }, 404);

    const ticket = await getTicket(ticketId);
    const config = forgeConfig();
    const workdir = await resolveWorkdir(ticket.projectId, config);
    const hash = await sandboxHeadHash(workdir, ticketId);
    const tag = `[hash:${hash}]`;

    if (!fresh) {
      const comments = await listComments(ticketId);
      const cached = comments.find(com => com.kind === "diff-summary" && com.body.includes(tag));
      if (cached) {
        return c.json({ summary: cached.body.replace(tag, "").trim() });
      }
    }

    const diff = await sandboxDiff(workdir, ticketId);
    const stat = await sandboxDiffSummary(workdir, ticketId);
    const payload = reviewDiffPayload(diff, stat);
    
    const pick = pickAgents(config, "cheapest-first", await downEngineLanes(config)).review;
    const agentDef = config.agents[pick.agent];
    if (!agentDef) return c.json({ error: "no review agent configured" }, 500);

    const agent = { ...agentDef, cmd: resolveCmd(agentDef, pick.model) };
    const prompt = `Summarize this diff for a non-programmer: what changed, where, and why it matters. No jargon, max 10 bullet-free sentences.\n\n${fenceUntrusted("diff", payload)}${UNTRUSTED_CLAUSE}`;
    
    // A closed tab or cancelled request must not leave the agent running until its timeout.
    const signal = c.req.raw.signal;
    const killOnAbort = (child: ChildProcess) => {
      if (signal.aborted) void killTree(child);
      else signal.addEventListener("abort", () => void killTree(child), { once: true });
    };
    const { result: res } = await withReadOnlyView(workdir, ticketId, "explain", branchName(ticketId), (view) => runAgent(agent, prompt, view, undefined, killOnAbort));
    if (!res.ok) return c.json({ error: "agent failed to explain diff" }, 500);

    const summary = res.output;
    await addComment(c.get("actor").id, ticketId, `${tag}\n${summary}`, "diff-summary");

    return c.json({ summary });
  });

  const SCRIPT_REFUSED = "Scripts may not promote in this project. Switch it on in the settings of the project, or click Promote in the app.";
  // The header is a rule for honest scripts and a record, not a wall: a program
  // running as the same user can send it too. Agent keys are always scripts.
  const isScript = (c: { req: { header: (name: string) => string | undefined }; get: (name: "actor") => { kind: string } }) =>
    c.req.header("X-VibeOps-Client") !== "app" || c.get("actor").kind === "agent";
  const scriptPromoteOn = async (projectId: string) =>
    (await getSetting(`forge.scriptPromote.${projectId}`)) === "true";

  // Human override for a wrong or missing model verdict: the calling ADMIN
  // records their own passing review, which is exactly what the promote gate
  // trusts. Deliberate that this is a human action in the UI, not automation.
  app.post("/forge/tickets/:id/approve", requireAdmin, async (c) => {
    if (isScript(c)) return c.json({ error: SCRIPT_REFUSED }, 403);
    const ticketId = c.req.param("id");
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    if (!sandboxExists(ticketId)) return c.json({ error: "no sandbox for ticket" }, 404);
    const actor = c.get("actor");
    await addComment(actor.id, ticketId,
      `Override approval by ${actor.name} after manual inspection of the sandbox diff.\n\nVERDICT: PASS`,
      "review");
    const policy = await latestRunPolicy(ticketId);
    const protectedViolation = policy && policy.paths.length && !policy.waived ? policy.paths : undefined;
    return c.json({
      lastVerdict: await lastVerdict(ticketId),
      ...(protectedViolation ? { protectedViolation } : {}),
    });
  });

  app.post("/forge/tickets/:id/promote", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    const script = isScript(c);
    const actor = c.get("actor");
    if (script && !(await scriptPromoteOn((await getTicket(ticketId)).projectId))) {
      return c.json({ error: SCRIPT_REFUSED }, 403);
    }
    const into: unknown = (await c.req.json().catch(() => null))?.into;
    const gate = async () => {
      if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
      const policy = await latestRunPolicy(ticketId);
      if (policy && policy.paths.length && !policy.waived) {
        return c.json({
          error: `protected-path policy violation must be waived before promoting: ${policy.paths.join(", ")}`,
          paths: policy.paths,
        }, 409);
      }
      const verdict = await lastVerdict(ticketId);
      if (!sandboxExists(ticketId) || verdict !== "pass") {
        return c.json({ error: "sandbox must exist and have a passing review before promoting" }, 409);
      }
      const repo = await resolveWorkdir((await getTicket(ticketId)).projectId, forgeConfig());
      const base = await sandboxBaseBranch(repo, ticketId);
      const current = await currentBranch(repo);
      if (base && base !== current && !(current && into === current)) {
        const hint = current ? `, or promote with into: "${current}"` : "";
        return c.json({ error: `reviewed on ${base}, but the repository is on ${current ?? "no branch"}: switch back${hint}`, base, current }, 409);
      }
      return null;
    };
    const blocked = await gate();
    if (blocked) return blocked;
    const ticket = await getTicket(ticketId);
    const workdir = await resolveWorkdir(ticket.projectId, forgeConfig());
    const lockKey = process.platform === "win32" ? resolve(workdir).toLowerCase() : resolve(workdir);
    const entries = resolveChecks(await getSetting(`forge.checks.${ticket.projectId}`), sandboxPath(ticketId), await getSetting("forge.checks"));
    const { run } = selectChecks(entries, await sandboxDiffNamesNoRenames(workdir, ticketId));
    const dirtyAnswer = async () => {
      const dirty = await workdirDirtyFiles(workdir);
      return dirty.length
        ? c.json({ error: `workdir has uncommitted changes; commit or stash before promoting: ${dirty.join(", ")}`, files: dirty }, 409)
        : null;
    };
    const promote = () => withWorkdirLock(lockKey, async () => {
      const again = await gate();
      if (again) return again;
      if (!(await hasCommitsToPromote(workdir, ticketId))) {
        return c.json({ error: "sandbox has no commits to promote" }, 409);
      }
      const dirty = await dirtyAnswer();
      if (dirty) return dirty;
      // Another promote or a commit can land while this one waits for the lock or runs its checks.
      if (run.length > 0 && await sandboxBaseMoved(workdir, ticketId)) {
        return c.json({ error: "the base branch moved while this promote was in progress; promote again" }, 409);
      }
      const exportTo = parseExportTo(ticket.body ?? "");
      if (exportTo) {
        let dest: string;
        try { dest = validateExportPath(exportTo, workdir); }
        catch (e) { return c.json({ error: `EXPORT-TO refused: ${(e as Error).message}` }, 409); }
        const n = exportOutputs(ticketId, dest);
        await addComment(c.get("actor").id, ticketId, `forge: exported ${n} file(s) from .forge/out to ${dest}`, "comment");
      }
      // Default: discard the sandbox once the merge lands (reclaims the worktree +
      // any frontendDeps node_modules copy). Set forge.discardOnPromote=false to keep
      // the tree for debugging a promote.
      const discardAfter = (await getSetting("forge.discardOnPromote")) !== "false";
      // Reorder for the lost-close race: write the DB effects (promote comment + close)
      // BEFORE the merge. The merge is the only step that rewrites workdir files, which
      // restarts the dev file-watcher and can kill everything after it. DB writes are
      // cheap and cannot trigger a restart, so they land first.
      const target = await currentBranch(workdir);
      const by = `Promoted by ${actor.name} ${script ? "with a script" : "in the app"}`;
      await addComment(actor.id, ticketId, target ? `forge: promoted into ${target}\n${by}` : `forge: promoted\n${by}`, "comment");
      const beforeMerge = await getTicket(ticketId);
      const updated = await updateTicket(c.get("actor").id, ticketId, beforeMerge.version, { status: "closed" });
      try {
        // Merge only. The post-merge sandbox discard is a SEPARATE step below with its own
        // failure handling: a discard-time fault (e.g. Windows EBUSY worktree lock) must not
        // masquerade as a merge failure and wrongly reopen a ticket whose code already landed.
        await promoteSandbox(workdir, ticketId, ticket.title, false);
      } catch (e) {
        // Merge failed after we already closed the ticket. A closed ticket whose code
        // never landed is worse than the race, so compensate: bounce it back to review
        // with a comment naming the failure, then surface the error (onError -> 409).
        const closed = await getTicket(ticketId);
        await addComment(c.get("actor").id, ticketId,
          `forge: promote merge failed, ticket reopened to review — ${(e as Error).message}`, "comment");
        await updateTicket(c.get("actor").id, ticketId, closed.version, { status: "review" });
        throw e instanceof ConflictError ? e : new ConflictError(publicMessage(e));
      }
      // Merge landed — the code is on the base branch and the ticket stays CLOSED. Discarding
      // the sandbox is best-effort cleanup; on Windows an EBUSY lock (e.g. a test runner still
      // holding the worktree) can make it fail. That is NOT a promote failure: WARN and leave
      // the ticket closed. The leftover sandbox is reclaimable via /forge/sandboxes/cleanup;
      // a wrongly-reopened ticket is not self-correcting.
      if (discardAfter) {
        try {
          await discardSandbox(workdir, ticketId);
        } catch (e) {
          console.warn(`forge: ${ticketId} merged but sandbox ${branchName(ticketId)} cleanup failed: ${(e as Error).message}`);
        }
      }
      // Repo files just changed on disk (sandbox merged into the project repo); refresh the
      // doc index so stale README/CLAUDE/AGENTS text stops feeding plan/work prompts. Only this
      // project. Non-blocking, swallow failures — matches the first-time index at runs.ts:316.
      indexRepoDocs(ticket.projectId)
        .catch((e) => console.warn(`repo re-index after promote failed: ${errorReason(e)}`));
      return c.json(updated);
    });
    if (run.length === 0 || !((await sandboxBaseMoved(workdir, ticketId)) || (await promoteChecksOwed(ticketId)))) return promote();
    const dirty = await dirtyAnswer();
    if (dirty) return dirty;
    const actorId = c.get("actor").id;
    const timeoutMs = resolveCheckTimeoutMs(await getSetting(`forge.checkTimeoutMs.${ticket.projectId}`), await getSetting("forge.checkTimeoutMs"));
    // ponytail: takes no slot of forge.maxConcurrentChecks; acquireCheckSlot needs a pipeline run.
    return respondWithJob(c, startJob("forge-promote", `forge-promote:${ticketId}`, `Promote ${ticket.title}`, async (job) => {
      const block = async (reason: string, detail = "") => {
        await addComment(actorId, ticketId, redactSecrets(`forge: promote blocked, ${reason}${detail}`), "comment");
        throw new ConflictError(`promote blocked: ${reason}`);
      };
      await addComment(actorId, ticketId, PROMOTE_CHECKS_NOTE, "comment");
      const sync = await syncSandboxWithBase(workdir, ticketId);
      if (sync.state === "conflict" || sync.state === "unknown") {
        await block(`base moved and merge into sandbox failed: ${(sync.files ?? []).join(", ") || "merge-tree failed"}`);
      }
      job.progress({ phase: "checks" });
      const results = await runChecks(run, sandboxPath(ticketId), timeoutMs);
      const failed = results.filter((r) => r.code !== 0 || r.timedOut);
      if (failed.length) {
        await block(`checks failed after merging the moved base: ${failed.map((r) => r.command).join(", ")}`, `\n${formatChecks(results)}`);
      }
      job.progress({ phase: "merge" });
      const res = await promote();
      const body = await res.json();
      if (!res.ok) throw new ConflictError(body.error);
      return body;
    }, { cancellable: false }));
  });

  app.post("/forge/tickets/:id/export", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    const verdict = await lastVerdict(ticketId);
    if (!sandboxExists(ticketId) || verdict !== "pass") {
      return c.json({ error: "sandbox must exist and have a passing review before exporting" }, 409);
    }
    const ticket = await getTicket(ticketId);
    const exportTo = parseExportTo(ticket.body ?? "");
    if (!exportTo) {
      return c.json({ error: "ticket body has no EXPORT-TO line" }, 409);
    }
    const workdir = await resolveWorkdir(ticket.projectId, forgeConfig());
    let dest: string;
    try {
      dest = validateExportPath(exportTo, workdir);
    } catch (e) {
      return c.json({ error: `EXPORT-TO refused: ${(e as Error).message}` }, 400);
    }
    const n = exportOutputs(ticketId, dest);
    if (n === 0) {
      return c.json({ error: "sandbox has no .forge/out outputs" }, 409);
    }
    await addComment(c.get("actor").id, ticketId, `forge: exported ${n} file(s) from .forge/out to ${dest}`, "comment");
    return c.json({ exported: n, to: dest });
  });

  // A protected-path violation is a durable fact on the run row; a normal Approve
  // cannot clear it. Waiving requires the caller to name the EXACT offending paths
  // (proof they saw them) and is recorded as an audited, actor-attributed comment.
  app.post("/forge/tickets/:id/waive-policy", requireAdmin, async (c) => {
    if (isScript(c)) return c.json({ error: SCRIPT_REFUSED }, 403);
    const ticketId = c.req.param("id");
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    const { paths } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) {
      return c.json({ error: "paths must be a string array" }, 400);
    }
    const policy = await latestRunPolicy(ticketId);
    if (!policy || !policy.paths.length || policy.waived) {
      return c.json({ error: "no active policy violation to waive" }, 400);
    }
    const want = new Set(policy.paths);
    const got = new Set(paths.map((p) => p.trim()).filter(Boolean));
    const exact = want.size === got.size && [...want].every((p) => got.has(p));
    if (!exact) {
      return c.json({ error: `paths must match the recorded violation exactly: ${policy.paths.join(", ")}`, paths: policy.paths }, 400);
    }
    await markPolicyWaived(policy.runId);
    const actor = c.get("actor");
    await addComment(actor.id, ticketId,
      `Policy waiver by ${actor.name} for protected paths:\n${policy.paths.map((p) => `  - ${p}`).join("\n")}\n\nThese files control how the project is built or tested.`,
      "comment");
    return c.json({ waived: policy.paths });
  });

  // Sticky gate override: the secret and citation checks scan committed branch
  // history, so a rework can never clear them and the operator loops forever on
  // the same rejection. Writing GATE-OVERRIDE into the ticket body downgrades
  // every gate block to a warning on this and all later runs. Audited and
  // actor-attributed, and visible in the ticket body itself.
  app.post("/forge/tickets/:id/override-gate", requireAdmin, async (c) => {
    if (isScript(c)) return c.json({ error: SCRIPT_REFUSED }, 403);
    const ticketId = c.req.param("id");
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    const ticket = await getTicket(ticketId);
    const body = ticket.body ?? "";
    if (parseGateOverrides(body).has("all")) return c.json({ overridden: true });
    const actor = c.get("actor");
    const updated = await updateTicket(actor.id, ticketId, ticket.version, {
      body: `${body}${body.endsWith("\n") || !body ? "" : "\n"}\nGATE-OVERRIDE: all\n`,
    });
    await addComment(actor.id, ticketId,
      `Gate override by ${actor.name}: every mechanical gate block on this work order is downgraded to a warning for this and all later runs.`,
      "comment");
    return c.json({ overridden: true, version: updated.version });
  });

  app.post("/forge/tickets/:id/discard", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    if (!sandboxExists(ticketId)) return c.json({ error: "no sandbox for ticket" }, 404);
    const ticket = await getTicket(ticketId);
    const workdir = await resolveWorkdir(ticket.projectId, forgeConfig());
    await discardSandbox(workdir, ticketId);
    await addComment(c.get("actor").id, ticketId, "forge: sandbox discarded", "comment");
    let updated = ticket;
    if (updated.status === "review") {
      updated = await updateTicket(c.get("actor").id, ticketId, updated.version, { status: "planned" });
    }
    return c.json(updated);
  });

  // Continue = rework: resume a REJECTED ticket in its existing sandbox. Skips
  // plan (planned status => planRegenerated is false), reuses the sandbox and
  // its commits, and the pipeline's resume-to-work path injects the last review
  // verbatim as prior-review-findings. extraPrompt pins scope to the findings.
  app.post("/forge/tickets/:id/rework", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    if ((await latestRunStatus(ticketId)) !== "rejected") {
      return c.json({ error: "no rejected run to rework: Continue is only available after a review rejection" }, 409);
    }
    if (!sandboxExists(ticketId)) {
      return c.json({ error: "no sandbox to rework: the rejected run's sandbox is gone; start a new run instead" }, 409);
    }
    const body = (await c.req.json().catch(() => null)) ?? {};
    const picks = agentPicks(await inheritPicks(ticketId, body, ["rejected"]));
    if ("error" in picks) return c.json({ error: picks.error }, 400);
    try {
      const { runId, doctorWarnings } = await startPipeline(c.get("actor").id, forgeConfig(), {
        ticketId, ...picks,
        resumeStage: "work", extraPrompt: REWORK_INSTRUCTION,
      });
      return c.json({ runId, doctorWarnings }, 201);
    } catch (e) {
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  // Send a PASSED ticket back to work with checkpoint findings (a human or the
  // controller found a defect after review passed). The findings are posted as a
  // review comment ending in VERDICT: FAIL, which is the newest review, so the
  // worker sees it instead of the older PASS. startPipeline's resumeStage "work"
  // needs the ticket in_progress, so it is moved there first and reverted if the
  // start fails.
  app.post("/forge/tickets/:id/send-back", requireAdmin, async (c) => {
    const ticketId = c.req.param("id");
    const actor = c.get("actor");
    const body = (await c.req.json().catch(() => null)) ?? {};
    const findings = body.findings;
    if (typeof findings !== "string" || !findings.trim() || findings.length > SEND_BACK_MAX_CHARS) {
      return c.json({ error: `findings must be a non-empty string of at most ${SEND_BACK_MAX_CHARS} characters` }, 400);
    }
    const picks = agentPicks(await inheritPicks(ticketId, body, ["rejected", "passed"]));
    if ("error" in picks) return c.json({ error: picks.error }, 400);
    if (await hasActiveRun(ticketId)) return c.json({ error: "run in progress for this ticket" }, 409);
    if (!sandboxExists(ticketId)) {
      return c.json({ error: "no sandbox to rework: the rejected run's sandbox is gone; start a new run instead" }, 409);
    }
    const lastLine = findings.trimEnd().split("\n").pop() ?? "";
    const text = /^\s*VERDICT:\s*FAIL\s*$/i.test(lastLine) ? findings : `${findings}\n\nVERDICT: FAIL`;
    await addComment(actor.id, ticketId, text, "review");
    let ticket = await getTicket(ticketId);
    const prevStatus = ticket.status;
    if (prevStatus !== "in_progress") ticket = await updateTicket(actor.id, ticketId, ticket.version, { status: "in_progress" });
    try {
      const { runId, doctorWarnings } = await startPipeline(actor.id, forgeConfig(), {
        ticketId, ...picks,
        resumeStage: "work",
        extraPrompt: `${REWORK_INSTRUCTION}\nThe newest review is a checkpoint FAIL that supersedes any earlier PASS.`,
        operatorNotes: `This round was sent back with these points. They are its scope: the report need not repeat ticket points that are not named here.\n${findings}`,
      });
      return c.json({ runId, doctorWarnings }, 201);
    } catch (e) {
      if (prevStatus !== "in_progress") await updateTicket(actor.id, ticketId, ticket.version, { status: prevStatus }).catch(() => {});
      if (e instanceof ConflictError || e instanceof NotFoundError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }
  });

  app.post("/forge/sandboxes/cleanup", requireAdmin, async (c) => {
    const result = await cleanupMergedSandboxes(forgeConfig());
    return c.json(result);
  });

  app.get("/forge/sandboxes/usage", requireAdmin, async (c) => {
    const minFreeBytes = resolveMinFreeBytes(await getSetting("forge.minFreeDiskMb"));
    const { root, freeBytes, totalBytes } = checkSandboxDisk(minFreeBytes);
    const sandboxes = await sandboxUsage();
    return c.json({ root, freeBytes, totalBytes, minFreeBytes, sandboxes });
  });

  app.patch("/relay/agents/:name", requireAdmin, async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json().catch(() => ({}));
    const { roles, models, ...extra } = body;
    
    if (Object.keys(extra).length > 0) return c.json({ error: "extra fields not allowed" }, 400);

    if (roles !== undefined) {
      if (!Array.isArray(roles)) return c.json({ error: "roles must be a non-empty array" }, 400);
      const validRoles = ["plan", "work", "review"];
      if (!roles.every(r => validRoles.includes(r))) return c.json({ error: "invalid role" }, 400);
    }

    if (models !== undefined) {
      if (!Array.isArray(models)) return c.json({ error: "models must be an array" }, 400);
      for (const m of models) {
        if (!m || typeof m !== "object") return c.json({ error: "invalid model" }, 400);
        if (typeof m.name !== "string" || !m.name) return c.json({ error: "model name required" }, 400);
        if (!["free", "cheap", "expensive"].includes(m.tier)) return c.json({ error: "invalid model tier" }, 400);
        if (!Number.isInteger(m.quality) || m.quality < 1 || m.quality > 5) return c.json({ error: "invalid model quality" }, 400);
      }
    }

    const configPath = process.env.VIBEOPS_RELAY_CONFIG ?? join(homedir(), ".vibeops", "relay.json");
    let raw: string;
    try {
      raw = readFileSync(configPath, "utf-8");
    } catch {
      return c.json({ error: "relay.json not found" }, 404);
    }

    let cfg: Record<string, any>;
    try {
      cfg = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid relay.json" }, 500);
    }

    // Own-property check: agents["__proto__"] resolves to Object.prototype
    // (truthy), and assigning through it would pollute every object.
    if (!cfg.agents || !Object.prototype.hasOwnProperty.call(cfg.agents, name)) {
      return c.json({ error: "agent not found" }, 404);
    }

    // sdk lanes are work-only in Phase 1. loadRelayConfig enforces that on
    // read, so writing plan/review here does not fail now -- it makes the file
    // unloadable, and every relay route 500s until someone hand-edits it back.
    // An http lane may save roles: [] (no stage runs there until a role is picked).
    const isHttp = cfg.agents[name].type === "http";
    const isSdk = cfg.agents[name].type === "sdk";
    if (roles !== undefined) {
      if (isSdk && roles.some((r: string) => r !== "work")) {
        return c.json({ error: `relay config agent "${name}" of type sdk can only have the "work" role in Phase 1` }, 400);
      } else if (roles.length === 0 && !isHttp) {
        return c.json({ error: "roles must be a non-empty array" }, 400);
      }
    }

    if (roles !== undefined) cfg.agents[name].roles = roles;
    // loadRelayConfig rejects a present-but-empty models array on the next load
    // (models must be a non-empty array if present) -- so an empty save must
    // drop the key entirely, not write [].
    if (models !== undefined) {
      if (models.length === 0) delete cfg.agents[name].models;
      else cfg.agents[name].models = models;
    }

    // Heal any other agents in cfg.agents that might have legacy corrupted sdk roles or empty models
    for (const [k, a] of Object.entries(cfg.agents as Record<string, any>)) {
      if (k !== name && a && typeof a === "object") {
        if (a.type === "sdk" && Array.isArray(a.roles) && a.roles.some((r: string) => r !== "work")) {
          a.roles = ["work"];
        }
        if (Array.isArray(a.models) && a.models.length === 0) {
          delete a.models;
        }
      }
    }

    // Final gate. The per-field checks above are a second copy of the rules in
    // config.ts, and a copy drifts: this is how an sdk lane got plan/review and
    // made the file unloadable. Whatever slips through, the write itself is
    // checked against the reader, so drift becomes a 400 instead of a brick.
    try {
      writeRelayConfig(cfg);
    } catch (e) {
      if (e instanceof ConflictError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }

    return c.json({ name, roles: cfg.agents[name].roles, models: cfg.agents[name].models ?? [] });
  });

  app.post("/relay/agents/local", requireAdmin, async (c) => {
    const r = await addLocalLane(await c.req.json().catch(() => null));
    return c.json(r.body, r.status as 201);
  });

  app.get("/relay/agents/local/found", requireAdmin, async (c) => {
    let agents: Record<string, { baseUrl?: string; models?: { name: string }[] }> = {};
    try { agents = forgeConfig().agents; } catch {}
    const lanes = Object.entries(agents).map(([name, a]) => ({ name, baseUrl: a.baseUrl, model: a.models?.[0]?.name }));
    return c.json({ servers: await findLocalServers({ lanes }) });
  });

  app.delete("/relay/agents/local/:name", requireAdmin, async (c) => {
    const name = c.req.param("name");
    const configPath = relayConfigPath();
    let raw: string;
    try {
      raw = readFileSync(configPath, "utf-8");
    } catch {
      return c.json({ error: "relay.json not found" }, 404);
    }

    let cfg: Record<string, any>;
    try {
      cfg = JSON.parse(raw);
    } catch {
      return c.json({ error: "invalid relay.json" }, 500);
    }

    if (!cfg.agents || !Object.prototype.hasOwnProperty.call(cfg.agents, name)) {
      return c.json({ error: "agent not found" }, 404);
    }
    if (cfg.agents[name]?.local !== true) {
      return c.json({ error: "not a local lane" }, 400);
    }

    const keySetting = cfg.agents[name]?.keySetting;
    delete cfg.agents[name];

    try {
      writeRelayConfig(cfg);
    } catch (e) {
      if (e instanceof ConflictError) throw e;
      return c.json({ error: publicMessage(e) }, 400);
    }

    if (keySetting === upstreamKeySetting(name)) {
      await deleteSetting(keySetting);
    }

    const root = resolve(localLanesRoot());
    const laneDir = resolve(dirname(localLaneConfigDir(name)));
    const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const rel = relative(norm(root), norm(laneDir));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      try { rmSync(laneDir, { recursive: true, force: true }); } catch {}
    }

    const s = engine.state();
    if (s.lane === name && s.status !== "off") {
      await engine.stop(name, "lane removed");
    }
    await deleteSetting("local-engine." + name);
    await deleteSetting("forge.localCheck." + name);

    return c.json({ name }, 200);
  });

  app.post("/relay/agents/local/:name/check", requireAdmin, async (c) => {
    const name = c.req.param("name");
    const config = forgeConfig();
    const agent = Object.prototype.hasOwnProperty.call(config.agents, name)
      ? config.agents[name]
      : undefined;
    if (!agent) return c.json({ error: "agent not found" }, 404);
    if (agent.local !== true) return c.json({ error: "not a local lane" }, 400);

    const upstreamKey = agent.keySetting ? (await getSetting(agent.keySetting)) ?? undefined : undefined;
    // ponytail: fakes the loopback env for in-process app.request; the upgrade is a real fetch to localServerUrl().
    const result = await runLocalCheck(name, agent, (p, init) =>
      app.request(p, init, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }),
    { projectDir: config.workdir, upstreamKey });
    await setSetting(
      "forge.localCheck." + name,
      JSON.stringify({ ok: result.ok, at: new Date().toISOString(), steps: result.steps }),
    );
    return c.json(result, 200);
  });

  app.get("/relay/agents/:name/catalog", requireAdmin, async (c) => {
    const name = c.req.param("name");
    const config = forgeConfig();
    const agent = config.agents[name];
    if (!agent) return c.json({ error: "agent not found" }, 404);
    if (agent.type !== "http" || !agent.baseUrl || !agent.keySetting) {
      return c.json({ error: "not an http lane" }, 400);
    }
    const key = await getSetting(agent.keySetting);
    if (!key) return c.json({ models: [], reason: "no api key saved" });
    return c.json({ models: await fetchCatalog(agent.baseUrl, key) });
  });
}
