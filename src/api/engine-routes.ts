import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { Hono } from "hono";
import type { Actor } from "../db/schema.js";
import { activeRuns } from "../forge/run-state.js";
import { stopRun } from "../forge/runs.js";
import { enginePort, hasBuiltInEngine, readEngineLane } from "../local-llm/engine-config.js";
import { engine } from "../local-llm/engine.js";
import { addLocalLane, DEFAULT_LOCAL_CONTEXT_TOKENS } from "../relay/local-lane.js";
import { setSetting } from "../services/settings.js";
import { requireAdmin } from "./auth.js";

const PROGRAM_ERROR = "program must be the full path of an existing llama-server or llama-server.exe";
const resumeTickets = new Map<string, Set<string>>();

function readGpuMiB(): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=memory.used", "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const first = (stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
        const n = Number(first);
        resolve(first.length > 0 && Number.isFinite(n) ? n : null);
      },
    );
  });
}

function isExistingGguf(path: unknown): path is string {
  if (typeof path !== "string" || !path.toLowerCase().endsWith(".gguf")) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExistingLlamaServer(path: string): boolean {
  if (!isAbsolute(path) || !/^llama-server(\.exe)?$/i.test(basename(path))) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function registerEngineRoutes(app: Hono<{ Variables: { actor: Actor } }>): void {
  app.get("/local-engine", async (c) => {
    const s = engine.state();
    const gpuMiB = s.status === "ready" || s.status === "busy" ? await readGpuMiB() : null;
    return c.json({
      lane: s.lane,
      status: s.status,
      since: s.since,
      reason: s.reason,
      inFlight: s.inFlight,
      blocked: s.blocked,
      gpuMiB,
      builtIn: hasBuiltInEngine(),
    });
  });

  app.post("/local-engine/lanes", requireAdmin, async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "request body must be a JSON object" }, 400);
    }
    const { path, name } = body;
    if (!isExistingGguf(path)) {
      return c.json({ error: "path must be an existing .gguf file" }, 400);
    }
    const idleMinutes = body.idleMinutes === undefined ? 15 : body.idleMinutes;
    if (
      typeof idleMinutes !== "number" ||
      !Number.isInteger(idleMinutes) ||
      idleMinutes < 1 ||
      idleMinutes > 1440
    ) {
      return c.json({ error: "idleMinutes must be an integer from 1 to 1440" }, 400);
    }
    if (body.program !== undefined && typeof body.program !== "string") {
      return c.json({ error: PROGRAM_ERROR }, 400);
    }
    const program = typeof body.program === "string" && body.program.trim() ? body.program.trim() : undefined;
    if (program !== undefined && !isExistingLlamaServer(program)) {
      return c.json({ error: PROGRAM_ERROR }, 400);
    }
    if (program === undefined && !hasBuiltInEngine()) {
      return c.json({ error: "this installation has no built-in engine: enter the path of llama-server" }, 400);
    }
    const port = await enginePort();
    const r = await addLocalLane({
      name,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: name,
      contextTokens: DEFAULT_LOCAL_CONTEXT_TOKENS,
    });
    if (r.status !== 201) {
      return c.json(r.body, r.status as 400);
    }
    const laneName = r.body.name as string;
    // ponytail: if setSetting throws, surface the 500 rather than adding rollback machinery
    await setSetting(
      "local-engine." + laneName,
      JSON.stringify(
        program
          ? { modelPath: path, idleMinutes, program, args: ["-c", String(DEFAULT_LOCAL_CONTEXT_TOKENS)] }
          : { modelPath: path, idleMinutes },
      ),
    );
    return c.json({ name: laneName }, 201);
  });

  app.post("/local-engine/:name/start", requireAdmin, async (c) => {
    const name = c.req.param("name");
    if (!(await readEngineLane(name))) {
      return c.json({ error: "no model file lane named " + name }, 404);
    }
    void engine.start(name).catch(() => {});
    const tickets = [...(resumeTickets.get(name) ?? [])];
    resumeTickets.delete(name);
    return c.json({ resumeTickets: tickets }, 202);
  });

  app.post("/local-engine/:name/stop", requireAdmin, async (c) => {
    const name = c.req.param("name");
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean } | null;
    const force = body?.force === true;
    const matching = activeRuns().filter(
      (r) => r.agents.plan === name || r.agents.work === name || r.agents.review === name,
    );
    const ids = matching.map((r) => r.id);
    if (!force && ids.length > 0) {
      return c.json({ activeRuns: ids }, 409);
    }
    if (force) {
      const laneTickets = resumeTickets.get(name) ?? new Set<string>();
      resumeTickets.set(name, laneTickets);
      for (const r of matching) {
        await stopRun(r.id, "local_model_stopped");
        laneTickets.add(r.ticketId);
      }
    }
    await engine.stop(name, "stopped by the user", { byUser: true });
    return c.json({ stoppedRuns: ids }, 200);
  });
}
