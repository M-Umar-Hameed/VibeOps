import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { startPipeline, awaitRun, getRunOutput } from "../src/forge/runs.js";
import { diskSpaceReader, sandboxDiffNames } from "../src/forge/sandbox.js";
import { runAgent } from "../src/relay/dispatch.js";
import { loadRelayConfig, type RelayAgent } from "../src/relay/config.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { deleteSetting, setSetting } from "../src/services/settings.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import { saveNote } from "../src/services/notes.js";
import { db } from "../src/db/client.js";
import { forgeRuns } from "../src/db/schema.js";

process.env.EMBED_PROVIDER = "fake";

// Put together from two parts: no string that looks like a real key stands in this file.
const KEY = ["vo-key-lane", "test-0001"].join("-");
const KEY_SETTING = "keyLaneTest.apiKey";
// A key lane needs an https address in relay.json; fetch is redirected to the local server below.
const LANE_HOST = "https://key-lane.test/v1";

function writeSse(
  res: any,
  opts: { content?: string; toolCalls?: { id: string; name: string; args: string }[] },
) {
  res.writeHead(200, { "Content-Type": "text/event-stream", Connection: "close" });
  if (opts.content) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: opts.content } }] })}\n\n`);
  }
  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, index) => {
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args } }] } }],
      })}\n\n`);
    });
  }
  res.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: opts.toolCalls?.length ? "tool_calls" : "stop" }],
  })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "forge-key-lane-base-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  writeFileSync(join(dir, "value.txt"), "old\n");
  g("add", "-A");
  g("commit", "-m", "base");
  return dir;
}

function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

describe("forge pipeline with a key lane (type http) in the own loop", () => {
  let server: Server;
  let base = "";
  let workdir: string;
  let sandboxRoot: string;
  let relayPath: string;
  let prevRelayConfig: string | undefined;
  const realDiskRead = diskSpaceReader.read;
  const realFetch = globalThis.fetch;
  let sawPlanTools: string[] = [];
  let sawReviewTools: string[] = [];
  // Every request to the provider's chat endpoint: the Authorization header and the body.
  let chat: { auth: string | undefined; body: any }[] = [];
  let handler: (body: any, res: any) => void;

  // The lane's config, written as a relay.json would be. Returns the loaded config.
  function writeRelayConfig(models = [{ name: "key-model", tier: "cheap", quality: 3 }]) {
    writeFileSync(relayPath, JSON.stringify({
      workdir,
      agents: {
        or: { type: "http", baseUrl: LANE_HOST, keySetting: KEY_SETTING, roles: ["plan", "work", "review"], models },
      },
    }));
    return loadRelayConfig(relayPath);
  }

  // One provider plays planner, worker and reviewer of a run that passes.
  function wholeRun(body: any, res: any): void {
    const msgs: any[] = body.messages ?? [];
    const userText = String(msgs.find((m) => m.role === "user")?.content ?? "");
    const toolNames = (body.tools ?? []).map((t: any) => t.function.name);
    if (userText.includes("Implement this plan")) {
      if (msgs.some((m) => m.role === "tool")) {
        writeSse(res, { content: "Updated value.txt.\nREPORT: changed value.txt" });
      } else {
        writeSse(res, {
          toolCalls: [{
            id: "w-edit",
            name: "edit_file",
            args: JSON.stringify({ path: "value.txt", edits: [{ old: "old", new: "new" }] }),
          }],
        });
      }
      return;
    }
    if (userText.includes("VERDICT:")) {
      sawReviewTools = toolNames;
      writeSse(res, { content: "Diff updates value.txt as planned.\nVERDICT: PASS" });
      return;
    }
    sawPlanTools = toolNames;
    writeSse(res, { content: "Update value.txt from old to new.\n\nACCEPTANCE-TEST: none (fixture)\nFiles: value.txt" });
  }

  async function runTicket(config: ReturnType<typeof loadRelayConfig>, decision?: string) {
    const { actor } = await createActor({ name: uniq("key-lane-actor"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("key-lane-proj"), name: "KeyLane" });
    if (decision) {
      await saveNote(actor.id, { kind: "decision", body: decision, scope: "project", refId: project.id });
      await saveNote(actor.id, { title: "prompt-lessons", body: `- lesson ${decision}`, scope: "project", refId: project.id });
    }
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Update value.txt" });
    const { runId } = await startPipeline(actor.id, config, {
      ticketId: ticket.id,
      planAgent: "or",
      workAgent: "or",
      reviewAgent: "or",
    });
    await awaitRun(runId);
    const [row] = await db.select().from(forgeRuns).where(eq(forgeRuns.id, runId));
    return { ticket, out: getRunOutput(runId, 0), row };
  }

  beforeEach(async () => {
    workdir = initRepo();
    sandboxRoot = mkdtempSync(join(tmpdir(), "forge-key-lane-sbx-"));
    relayPath = join(mkdtempSync(join(tmpdir(), "forge-key-lane-cfg-")), "relay.json");
    prevRelayConfig = process.env.VIBEOPS_RELAY_CONFIG;
    process.env.VIBEOPS_RELAY_CONFIG = relayPath;
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
    diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });
    sawPlanTools = [];
    sawReviewTools = [];
    chat = [];
    CATALOG_CACHE.clear();
    await setSetting(KEY_SETTING, KEY);

    handler = (_body, res) => writeSse(res, { content: "ok" });
    server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({
          data: [
            { id: "key-model", context_length: 8000, supported_parameters: ["tools"] },
            { id: "vendor/key-model:free", context_length: 8000, supported_parameters: ["tools"] },
            { id: "no-tools-model", context_length: 8000, supported_parameters: ["max_tokens"] },
          ],
        }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(404, { Connection: "close" });
        res.end();
        return;
      }
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw);
        chat.push({ auth: req.headers.authorization, body });
        handler(body, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    vi.spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return realFetch(url.startsWith(LANE_HOST) ? base + url.slice(LANE_HOST.length) : url, init);
    }) as typeof fetch);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevRelayConfig === undefined) delete process.env.VIBEOPS_RELAY_CONFIG;
    else process.env.VIBEOPS_RELAY_CONFIG = prevRelayConfig;
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    diskSpaceReader.read = realDiskRead;
    await deleteSetting(KEY_SETTING);
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("plan, work and review of one ticket with one key lane end in review", async () => {
    handler = wholeRun;
    const { ticket, out } = await runTicket(writeRelayConfig());

    expect(out?.status).toBe("passed");
    expect(sawPlanTools.length).toBeGreaterThan(0);
    expect(sawPlanTools).not.toContain("edit_file");
    expect(sawPlanTools).not.toContain("write_file");
    expect(sawReviewTools).not.toContain("edit_file");
    expect(sawReviewTools).not.toContain("write_file");
    expect(await sandboxDiffNames(workdir, ticket.id)).toContain("value.txt");
    expect(readFileSync(join(sandboxRoot, ticket.id, "value.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("new\n");
    expect(chat.length).toBeGreaterThan(0);
    for (const c of chat) expect(c.auth).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it.each([["key-model", 3], ["vendor/key-model:free", 0]])("the memory goes to every stage of %s: %i of 3", async (name, stages) => {
    handler = wholeRun;
    const mark = `mark${uniq("m").replace(/\W/g, "")}`;
    const { out } = await runTicket(writeRelayConfig([{ name, tier: "cheap", quality: 3 }]), `Update value.txt only by hand ${mark}`);

    expect(out?.status).toBe("passed");
    const first = (word: string) => chat.find((c) => JSON.stringify(c.body.messages).includes(word) && !c.body.messages.some((m: any) => m.role === "tool"));
    const seen = [chat[0], first("Implement this plan"), first("VERDICT:")];
    expect(seen.filter((c) => JSON.stringify(c?.body.messages).includes(mark))).toHaveLength(stages);
    expect(chat.some((c) => JSON.stringify(c.body.messages).includes(`lesson Update value.txt only by hand ${mark}`))).toBe(stages > 0);
    for (const tools of [sawPlanTools, sawReviewTools]) {
      expect(tools).toContain("read_file");
      expect(tools.includes("search_knowledge")).toBe(stages > 0);
    }
  });

  it("no saved key ends the run as a fault of the lane, with a sentence that names the lane", async () => {
    await deleteSetting(KEY_SETTING);
    const { out, row } = await runTicket(writeRelayConfig());

    expect(out?.status).toBe("failed");
    expect(out?.chunk).toContain(`lane "or" has no API key saved. Add it under Settings, AI models (${KEY_SETTING}).`);
    expect(row?.cause).toBe("planner");
    expect(chat).toHaveLength(0);
  });

  it("a model without tools by the catalog ends the run as a fault of the lane", async () => {
    const { out, row } = await runTicket(writeRelayConfig([{ name: "no-tools-model", tier: "cheap", quality: 3 }]));

    expect(out?.status).toBe("failed");
    expect(out?.chunk).toContain('model no-tools-model on lane "or" cannot use tools. Choose another one under Settings, AI models, Agents.');
    expect(row?.cause).toBe("planner");
    expect(chat).toHaveLength(0);
  });

  it("a 401 from the provider ends the run as a fault of the lane, and the key stays out of the text", async () => {
    handler = (_body, res) => {
      res.writeHead(401, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ error: { message: "invalid credentials" } }));
    };
    const { out, row } = await runTicket(writeRelayConfig());

    expect(out?.status).toBe("failed");
    expect(out?.chunk).toContain('lane "or" failed: provider returned 401: invalid credentials');
    expect(row?.cause).toBe("planner");
    expect(row?.causeDetail).toContain("provider returned 401");
    expect(JSON.stringify(out)).not.toContain(KEY);
    expect(row?.causeDetail ?? "").not.toContain(KEY);
  });

  it("a command the wall does not allow is refused, and the stage goes on", async () => {
    handler = (body, res) => {
      if (body.messages.some((m: any) => m.role === "tool")) writeSse(res, { content: "stopped" });
      else writeSse(res, { toolCalls: [{ id: "c-1", name: "run", args: JSON.stringify({ command: "curl http://127.0.0.1:9/" }) }] });
    };
    const lane: RelayAgent = writeRelayConfig().agents.or;
    const res = await runAgent({ ...lane, write: true }, "Run the check.", workdir);

    expect(res.ok).toBe(true);
    const toolMsgs = chat[1].body.messages.filter((m: any) => m.role === "tool");
    expect(String(toolMsgs[toolMsgs.length - 1].content)).toMatch(/refused/);
  });

  it("a call without a stage or write is one question and one answer, with no tools", async () => {
    handler = (_body, res) => {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ choices: [{ message: { content: "A lesson." } }] }));
    };
    const lane: RelayAgent = writeRelayConfig().agents.or;
    const res = await runAgent(lane, "Write one lesson.", workdir, undefined, undefined, undefined, "key-model");

    expect(res).toEqual({ ok: true, output: "A lesson." });
    expect(chat).toHaveLength(1);
    expect(chat[0].body.tools).toBeUndefined();
    expect(chat[0].body.stream).toBe(false);
    expect(chat[0].auth).toBe(`Bearer ${KEY}`);
  });
});
