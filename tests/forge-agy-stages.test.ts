import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import type { RelayAgent } from "../src/relay/config.js";

const h = vi.hoisted(() => ({ failHook: false }));

// A fake agy: a copy of node named agy (agy.exe on win32) running the stub below. The stub records whether
// .agents/hooks.json holds the firewall entry while it runs, so the hook is checked through the real runAgent path.
const fakeDir = mkdtempSync(join(tmpdir(), "forge-agy-fake-"));
const fakeAgy = join(fakeDir, process.platform === "win32" ? "agy.exe" : "agy");
const stubScript = join(fakeDir, "stub.mjs");
const callsLog = join(fakeDir, "calls.jsonl");
copyFileSync(process.execPath, fakeAgy);
writeFileSync(stubScript,
  `import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";\n` +
  `import { join } from "node:path";\n` +
  `const [mode, log] = process.argv.slice(2);\n` +
  `const f = join(process.cwd(), ".agents", "hooks.json");\n` +
  `const hooked = existsSync(f) && "vibeops-firewall" in JSON.parse(readFileSync(f, "utf8"));\n` +
  `appendFileSync(log, JSON.stringify({ write: mode === "work", hooked }) + "\\n");\n` +
  `if (mode === "work") { writeFileSync(join(process.cwd(), "forge-made.txt"), "v" + Date.now() + "\\n"); process.stdout.write("done"); }\n` +
  `else process.stdout.write("1. do the thing\\nFiles: forge-made.txt\\nACCEPTANCE-TEST: none (fixture)\\nlooks good\\nVERDICT: PASS");\n`);

function calls(): { write: boolean; hooked: boolean }[] {
  if (!existsSync(callsLog)) return [];
  return readFileSync(callsLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { write: boolean; hooked: boolean });
}

vi.mock("../src/relay/dispatch.js", async (orig) => {
  const real = await orig<typeof import("../src/relay/dispatch.js")>();
  const { runAgent: invokeRunAgent } = await import("../src/relay/invoke.js");
  return {
    ...real,
    runAgent: (agent: RelayAgent & { write?: boolean }, prompt: string, workdir: string, onData?: (chunk: string) => void, onSpawn?: (child: import("node:child_process").ChildProcess) => void) =>
      invokeRunAgent(
        { ...agent, cmd: [fakeAgy, stubScript, agent.write ? "work" : "text", callsLog] },
        prompt, workdir, onData, onSpawn,
      ),
  };
});
vi.mock("../src/relay/wall.js", async (orig) => {
  const real = await orig<typeof import("../src/relay/wall.js")>();
  return { ...real, agyFirewallHookCommand: () => { if (h.failHook) throw new Error("hook script missing", { cause: new Error("ENOENT hook.mjs") }); return real.agyFirewallHookCommand(); } };
});

import { startPipeline, awaitRun, getRunOutput } from "../src/forge/runs.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { withSetting } from "./helpers/settings.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";
const __dirname = dirname(fileURLToPath(import.meta.url));

function uniq(p: string) { return `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
async function seedTicket(title: string) {
  const { actor } = await createActor({ name: uniq("agy-actor"), kind: "human", role: "admin" });
  const project = await createProject({ key: uniq("agy-proj"), name: "Forge" });
  const ticket = await createTicket(actor.id, { projectId: project.id, title });
  return { actorId: actor.id, ticket };
}

let workdir: string, sandboxRoot: string;
beforeEach(() => {
  h.failHook = false;
  if (existsSync(callsLog)) unlinkSync(callsLog);
  workdir = mkdtempSync(join(tmpdir(), "forge-agy-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: workdir });
  g("init", "-b", "main"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(workdir, "readme.md"), "base\n");
  g("add", "-A"); g("commit", "-m", "base");
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-agy-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
});
afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
afterAll(() => {
  rmSync(fakeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function config(): RelayConfig {
  return {
    workdir,
    agents: {
      agy: {
        cmd: ["agy", "--model", "{model}", "--dangerously-skip-permissions", "--print-timeout", "30m"],
        roles: ["plan", "work", "review"],
        models: [{ name: "m", tier: "free", quality: 5 }],
      },
    },
  };
}
const names = { planAgent: "agy", workAgent: "agy", reviewAgent: "agy" };

describe("forge agy stages always carry the firewall hook", () => {
  it("plan, work and review all run hooked; no stray hook output", async () => {
    const { actorId, ticket } = await seedTicket("agy all stages");
    const { runId } = await startPipeline(actorId, config(), { ticketId: ticket.id, ...names });
    await awaitRun(runId);
    expect(calls().length).toBeGreaterThanOrEqual(3);
    expect(calls().every((c) => c.hooked)).toBe(true);
    const chunk = getRunOutput(runId, 0)?.chunk ?? "";
    expect(chunk).not.toContain("planner changed files in its read-only copy");
    expect(chunk).not.toContain("pipeline error");
  });

  it("pre-review retry runs hooked", async () => {
    const { actorId, ticket } = await seedTicket("agy retry");
    await withSetting("forge.preReviewCheck", "true", () =>
      withSetting("forge.checks", JSON.stringify([`node "${join(__dirname, "fixtures", "check-fail.mjs")}"`]), async () => {
        const { runId } = await startPipeline(actorId, config(), { ticketId: ticket.id, ...names });
        await awaitRun(runId);
        expect(getRunOutput(runId, 0)?.chunk ?? "").toContain("running local rework retry");
        expect(calls().filter((c) => c.write).length).toBeGreaterThanOrEqual(2);
        expect(calls().length).toBeGreaterThanOrEqual(4);
        expect(calls().every((c) => c.hooked)).toBe(true);
      }));
  });

  it("hook install failure fails the run and agy is never spawned", async () => {
    h.failHook = true;
    const { actorId, ticket } = await seedTicket("agy hook fail");
    const { runId } = await startPipeline(actorId, config(), { ticketId: ticket.id, ...names });
    await awaitRun(runId);
    const out = getRunOutput(runId, 0);
    expect(out?.status).toBe("failed");
    expect(out?.chunk ?? "").toContain("pipeline error: hook script missing");
    expect(out?.chunk ?? "").toContain("cause: ENOENT hook.mjs");
    expect(calls().length).toBe(0);
  });
});
