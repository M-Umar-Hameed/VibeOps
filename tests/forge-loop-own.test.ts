import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPipeline, awaitRun, getRunOutput } from "../src/forge/runs.js";
import { diskSpaceReader, sandboxDiffNames } from "../src/forge/sandbox.js";
import { createActor } from "../src/services/actors.js";
import { createProject } from "../src/services/projects.js";
import { createTicket } from "../src/services/tickets.js";
import type { RelayConfig } from "../src/relay/config.js";

process.env.EMBED_PROVIDER = "fake";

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
  const dir = mkdtempSync(join(tmpdir(), "forge-loop-own-base-"));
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

describe("forge pipeline with loop: own", () => {
  let server: Server;
  let base = "";
  let workdir: string;
  let sandboxRoot: string;
  const realDiskRead = diskSpaceReader.read;
  let workCallCount = 0;
  let workRetried = false;
  let sawPlanTools: string[] = [];
  let sawReviewTools: string[] = [];

  beforeEach(async () => {
    workCallCount = 0;
    workRetried = false;
    sawPlanTools = [];
    sawReviewTools = [];
    workdir = initRepo();
    sandboxRoot = mkdtempSync(join(tmpdir(), "forge-loop-own-sbx-"));
    process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
    diskSpaceReader.read = () => ({ freeBytes: 1e12, totalBytes: 2e12 });

    server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ data: [{ id: "local-test", context_length: 8000 }] }));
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
        const msgs: any[] = body.messages ?? [];
        const userText = String(msgs.find((m) => m.role === "user")?.content ?? "");
        const toolNames = (body.tools ?? []).map((t: any) => t.function.name);

        if (userText.includes("Implement this plan")) {
          if (userText.startsWith("You made no change in the last attempt.")) {
            workRetried = true;
            if (!msgs.some((m) => m.role === "tool")) {
              writeSse(res, {
                toolCalls: [{
                  id: "w-edit",
                  name: "edit_file",
                  args: JSON.stringify({ path: "value.txt", edits: [{ old: "old", new: "new" }] }),
                }],
              });
            } else {
              writeSse(res, { content: "Updated value.txt.\nREPORT: changed value.txt" });
            }
            return;
          }
          // First work attempt spins in circles for 20 calls so loop-agent restarts once.
          workCallCount++;
          writeSse(res, {
            toolCalls: [{ id: `loop-${workCallCount}`, name: "run", args: JSON.stringify({ command: `echo spin-${workCallCount}` }) }],
          });
          return;
        }

        if (userText.includes("VERDICT:")) {
          sawReviewTools = toolNames;
          writeSse(res, { content: "Diff updates value.txt as planned.\nVERDICT: PASS" });
          return;
        }

        sawPlanTools = toolNames;
        writeSse(res, {
          content: "Update value.txt from old to new.\n\nACCEPTANCE-TEST: none (fixture)\nFiles: value.txt",
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    delete process.env.VIBEOPS_SANDBOX_ROOT;
    diskSpaceReader.read = realDiskRead;
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("runs plan, work (with one restart after circles), and review to passed", async () => {
    const { actor } = await createActor({ name: uniq("loop-own-actor"), kind: "human", role: "admin" });
    const project = await createProject({ key: uniq("loop-own-proj"), name: "LoopOwn" });
    const ticket = await createTicket(actor.id, { projectId: project.id, title: "Update value.txt" });

    const config: RelayConfig = {
      workdir,
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["plan", "work", "review"],
          local: true,
          loop: "own",
          baseUrl: base,
          contextTokens: 8000,
          models: [{ name: "local-test", tier: "free", quality: 3 }],
        },
      },
    };

    const { runId } = await startPipeline(actor.id, config, {
      ticketId: ticket.id,
      planAgent: "loc",
      workAgent: "loc",
      reviewAgent: "loc",
    });
    await awaitRun(runId);

    const out = getRunOutput(runId, 0);
    expect(out?.status).toBe("passed");
    expect(workCallCount).toBe(20);
    expect(workRetried).toBe(true);
    expect(sawPlanTools).not.toContain("edit_file");
    expect(sawPlanTools).not.toContain("write_file");
    expect(sawReviewTools).not.toContain("edit_file");
    expect(sawReviewTools).not.toContain("write_file");
    expect(await sandboxDiffNames(workdir, ticket.id)).toContain("value.txt");
    expect(readFileSync(join(sandboxRoot, ticket.id, "value.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("new\n");
  });
});
