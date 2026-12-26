import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createActor } from "../src/services/actors.js";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { listComments } from "../src/services/comments.js";
import { app } from "../src/api/app.js";
import { settleAll } from "../src/forge/runs.js";
import { withSetting } from "./helpers/settings.js";

process.env.EMBED_PROVIDER = "fake";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(__dirname, "fixtures", "fake-agent.mjs");
const REFUSED = "Scripts may not promote in this project. Switch it on in the settings of the project, or click Promote in the app.";

function uniq(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-sp-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "readme.md"), "base\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

function authHeader(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

function appHeader(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-VibeOps-Client": "app" };
}

async function seedAdmin(kind: "human" | "agent", label: string) {
  const name = uniq(label);
  const { actor, apiKey } = await createActor({ name, kind, role: "admin" });
  return { actor, apiKey, name };
}

async function seedTicket(projectId?: string) {
  const { actor } = await createActor({ name: uniq("sp-author"), kind: "human" });
  const pid = projectId ?? (await createProject({ key: uniq("sp-proj"), name: "SP" })).id;
  return createTicket(actor.id, { projectId: pid, title: "Script promote ticket" });
}

let workdir: string;
let sandboxRoot: string;
let relayConfigPath: string;
let counterFile: string;
let extraRepos: string[] = [];

beforeEach(() => {
  workdir = initRepo();
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-sp-sbx-"));
  relayConfigPath = join(mkdtempSync(join(tmpdir(), "forge-sp-cfg-")), "relay.json");
  counterFile = join(mkdtempSync(join(tmpdir(), "forge-sp-ctr-")), "counter.txt");
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  process.env.VIBEOPS_RELAY_CONFIG = relayConfigPath;
  writeFileSync(relayConfigPath, JSON.stringify({
    workdir,
    agents: { fake: { cmd: [process.execPath, FAKE_AGENT, "{prompt}"], roles: ["plan", "work", "review"] } },
  }));
});

afterEach(async () => {
  await settleAll();
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  delete process.env.VIBEOPS_RELAY_CONFIG;
  delete process.env.FAKE_SCRIPT;
  delete process.env.FAKE_COUNTER_FILE;
  delete process.env.FAKE_WRITE;
  delete process.env.FAKE_WRITE_PATH;
  for (const dir of [workdir, ...extraRepos]) {
    const wts = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: dir, encoding: "utf8" });
    for (const line of wts.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const wt = line.slice(9).trim();
      if (resolve(wt) === resolve(dir)) continue;
      execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: dir });
    }
  }
  for (const p of [workdir, ...extraRepos, sandboxRoot, dirname(relayConfigPath), dirname(counterFile)]) {
    rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  extraRepos = [];
});

function setScript(steps: string, write = false) {
  writeFileSync(counterFile, "0");
  process.env.FAKE_COUNTER_FILE = counterFile;
  process.env.FAKE_SCRIPT = steps;
  if (write) process.env.FAKE_WRITE = "1";
}

async function runToPassed(headers: Record<string, string>, ticketId: string) {
  setScript("plan,work,review-pass", true);
  const start = await app.request("/forge/pipeline", {
    method: "POST", headers,
    body: JSON.stringify({ ticketId, planAgent: "fake", workAgent: "fake", reviewAgent: "fake" }),
  });
  expect(start.status).toBe(201);
  const { runId } = await start.json();
  let after = 0;
  for (let i = 0; i < 300; i++) {
    const res = await app.request(`/forge/runs/${runId}/output?after=${after}`, { headers });
    const run = await res.json();
    if (run.status !== "running") {
      await new Promise((r) => setTimeout(r, 200));
      return run;
    }
    after = run.next;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("run did not settle");
}

describe("forge script promote", () => {
  it("script promote is refused while the switch is off", async () => {
    const { apiKey } = await seedAdmin("human", "sp-off");
    const ticket = await seedTicket();
    await runToPassed(appHeader(apiKey), ticket.id);

    const res = await app.request(`/forge/tickets/${ticket.id}/promote`, {
      method: "POST", headers: authHeader(apiKey),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: REFUSED });
  });

  it("script promote is allowed while the switch is on and records script actor", async () => {
    const { apiKey, name } = await seedAdmin("human", "sp-on");
    const ticket = await seedTicket();
    await runToPassed(appHeader(apiKey), ticket.id);

    await withSetting(`forge.scriptPromote.${ticket.projectId}`, "true", async () => {
      const res = await app.request(`/forge/tickets/${ticket.id}/promote`, {
        method: "POST", headers: authHeader(apiKey),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).status).toBe("closed");
    });

    const comments = (await listComments(ticket.id)).map((c) => c.body);
    expect(comments.some((b) => b.startsWith("forge: promoted into main") && b.includes(`Promoted by ${name} with a script`))).toBe(true);
  });

  it("app promote is allowed while the switch is off and on, and records app actor", async () => {
    const { apiKey, name } = await seedAdmin("human", "sp-app");
    const t1 = await seedTicket();
    await runToPassed(appHeader(apiKey), t1.id);

    const r1 = await app.request(`/forge/tickets/${t1.id}/promote`, {
      method: "POST", headers: appHeader(apiKey),
    });
    expect(r1.status).toBe(200);
    const c1 = (await listComments(t1.id)).map((c) => c.body);
    expect(c1.some((b) => b.startsWith("forge: promoted into main") && b.includes(`Promoted by ${name} in the app`))).toBe(true);

    const projB = await createProject({ key: uniq("sp-app-b"), name: "App B" });
    const repoB = initRepo();
    extraRepos.push(repoB);
    await updateProjectRepo(projB.id, repoB);
    const t2 = await seedTicket(projB.id);
    await runToPassed(appHeader(apiKey), t2.id);
    await withSetting(`forge.scriptPromote.${t2.projectId}`, "true", async () => {
      const r2 = await app.request(`/forge/tickets/${t2.id}/promote`, {
        method: "POST", headers: appHeader(apiKey),
      });
      expect(r2.status).toBe(200);
    });
    const c2 = (await listComments(t2.id)).map((c) => c.body);
    expect(c2.some((b) => b.startsWith("forge: promoted into main") && b.includes(`Promoted by ${name} in the app`))).toBe(true);
  });

  it("agent key with app header is still treated as a script", async () => {
    const { apiKey, name } = await seedAdmin("agent", "sp-agent");
    const ticket = await seedTicket();
    await runToPassed(appHeader(apiKey), ticket.id);

    const offRes = await app.request(`/forge/tickets/${ticket.id}/promote`, {
      method: "POST", headers: appHeader(apiKey),
    });
    expect(offRes.status).toBe(403);
    expect(await offRes.json()).toEqual({ error: REFUSED });

    await withSetting(`forge.scriptPromote.${ticket.projectId}`, "true", async () => {
      const onRes = await app.request(`/forge/tickets/${ticket.id}/promote`, {
        method: "POST", headers: appHeader(apiKey),
      });
      expect(onRes.status).toBe(200);
    });

    const comments = (await listComments(ticket.id)).map((c) => c.body);
    expect(comments.some((b) => b.includes(`Promoted by ${name} with a script`))).toBe(true);
  });

  it("approve, override-gate, and waive-policy refuse scripts with switch off and on", async () => {
    const { apiKey } = await seedAdmin("human", "sp-gates");
    const { apiKey: agentKey } = await seedAdmin("agent", "sp-gates-agent");
    const ticket = await seedTicket();
    const paths = ["/approve", "/override-gate", "/waive-policy"];

    const checkRefused = async () => {
      for (const hdrs of [authHeader(apiKey), appHeader(agentKey)]) {
        for (const suffix of paths) {
          const res = await app.request(`/forge/tickets/${ticket.id}${suffix}`, {
            method: "POST",
            headers: hdrs,
            body: suffix === "/waive-policy" ? JSON.stringify({ paths: ["vitest.config.ts"] }) : undefined,
          });
          expect(res.status).toBe(403);
          expect(await res.json()).toEqual({ error: REFUSED });
        }
      }
    };

    await checkRefused();
    await withSetting(`forge.scriptPromote.${ticket.projectId}`, "true", checkRefused);
  });

  it("switch of one project does not open another", async () => {
    const { apiKey } = await seedAdmin("human", "sp-iso");
    const projA = await createProject({ key: uniq("sp-a"), name: "Project A" });
    const projB = await createProject({ key: uniq("sp-b"), name: "Project B" });
    const repoB = initRepo();
    extraRepos.push(repoB);
    await updateProjectRepo(projB.id, repoB);
    const tA = await seedTicket(projA.id);
    const tB = await seedTicket(projB.id);
    await runToPassed(appHeader(apiKey), tA.id);
    await runToPassed(appHeader(apiKey), tB.id);

    await withSetting(`forge.scriptPromote.${projA.id}`, "true", async () => {
      const resB = await app.request(`/forge/tickets/${tB.id}/promote`, {
        method: "POST", headers: authHeader(apiKey),
      });
      expect(resB.status).toBe(403);
      expect(await resB.json()).toEqual({ error: REFUSED });

      const resA = await app.request(`/forge/tickets/${tA.id}/promote`, {
        method: "POST", headers: authHeader(apiKey),
      });
      expect(resA.status).toBe(200);
    });
  });

  it("PATCH /settings/forge.scriptPromote.<id> validates and clears on empty, GET /projects/:id/settings returns it", async () => {
    const { apiKey } = await seedAdmin("human", "sp-set");
    const h = appHeader(apiKey);
    const project = await createProject({ key: uniq("sp-s"), name: "S" });

    let res = await app.request(`/settings/forge.scriptPromote.${project.id}`, {
      method: "PATCH", headers: h, body: JSON.stringify({ value: "yes" }),
    });
    expect(res.status).toBe(400);

    res = await app.request(`/settings/forge.scriptPromote.${project.id}`, {
      method: "PATCH", headers: h, body: JSON.stringify({ value: "true" }),
    });
    expect(res.status).toBe(200);
    expect(await (await app.request(`/projects/${project.id}/settings`, { headers: h })).json())
      .toMatchObject({ "forge.scriptPromote": "true" });

    res = await app.request(`/settings/forge.scriptPromote.${project.id}`, {
      method: "PATCH", headers: h, body: JSON.stringify({ value: "" }),
    });
    expect(res.status).toBe(200);
    expect(await (await app.request(`/projects/${project.id}/settings`, { headers: h })).json())
      .not.toHaveProperty("forge.scriptPromote");
  });
});
