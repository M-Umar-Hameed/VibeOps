import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { db } from "../src/db/client.js";
import { projects } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import * as configMod from "../src/relay/config.js";
import * as store from "../src/chat/store.js";
import { runTurn, setChatAgent } from "../src/chat/turns.js";
import { runChatTurn } from "../src/chat/agent.js";
import { CATALOG_CACHE } from "../src/chat/catalog.js";
import { chatSkillIndex, chatSkills, inlineSkills, skillReadTool } from "../src/chat/skills.js";
import { SKILL_INDEX_CAP, type SkillMeta } from "../src/forge/skills.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function makeSkill(root: string, name: string, description: string, body: string) {
  const dir = path.join(root, ".claude", "skills", name);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
  return file;
}

function writeSse(res: any, opts: { content?: string; toolCalls?: { id: string; name: string; args: string }[] }) {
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

describe("chat skills", () => {
  let server: Server;
  let base: string;
  let round = 0;
  let bodies: any[] = [];
  let handler: (round: number, body: any, res: any) => void = () => {};
  const tempDirs: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };

  beforeEach(async () => {
    round = 0;
    bodies = [];
    CATALOG_CACHE.clear();
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => {
        if (req.method === "GET" && req.url?.includes("/models")) {
          res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
          res.end(JSON.stringify({ data: [{ id: "local-test", context_length: 16000 }] }));
          return;
        }
        if (req.method === "GET") {
          res.writeHead(404, { Connection: "close" });
          res.end();
          return;
        }
        round++;
        const body = raw ? JSON.parse(raw) : {};
        bodies.push(body);
        handler(round, body, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    setChatAgent(runChatTurn);
    await new Promise((r) => server.close(r));
    vi.restoreAllMocks();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("formats the index with cap and keeps the best-fitting skills over the cap", () => {
    const dir = track(mkdtempSync(path.join(tmpdir(), "chat-skills-cap-")));
    const many: SkillMeta[] = [];
    for (let i = 0; i < 120; i++) {
      const name = i === 99 ? "invoice-export" : `skill-${String(i).padStart(3, "0")}`;
      const desc = i === 99
        ? "Exports billing invoices to CSV reports. Extra details."
        : "General helper utility with extra filler words to exceed the character cap easily.";
      many.push({ name, description: desc, path: path.join(dir, `${name}.md`) });
    }

    const defaultIdx = chatSkillIndex(many, "export invoice billing", 64_000);
    expect(defaultIdx.length).toBeLessThanOrEqual(SKILL_INDEX_CAP);
    expect(defaultIdx).toContain("- invoice-export: Exports billing invoices to CSV reports.");

    const smallIdx = chatSkillIndex(many, "export invoice billing", 16_000);
    expect(smallIdx.length).toBeLessThanOrEqual(4_000);
    expect(smallIdx).toContain("- invoice-export: Exports billing invoices to CSV reports.");
    expect(smallIdx).toContain("Available skills:");
  });

  it("reads a listed skill body and refuses unknown names or paths outside the index", async () => {
    const dir = track(mkdtempSync(path.join(tmpdir(), "chat-skills-read-")));
    makeSkill(dir, "alpha", "Alpha helper.", "Do alpha step one.\nDo alpha step two.");
    const secretFile = path.join(dir, "secret.md");
    writeFileSync(secretFile, "NEVER_SHOW_THIS");

    const skills = chatSkills(dir).filter((s) => s.name === "alpha");
    const tool = skillReadTool(skills);

    expect(await tool.run({ name: "alpha" })).toContain("Do alpha step one.");
    expect(await tool.run({ name: "ALPHA" })).toContain("Do alpha step two.");

    const unknown = await tool.run({ name: "missing" });
    expect(unknown).toContain('unknown skill "missing"');
    expect(unknown).toContain("alpha");

    const outside = await tool.run({ name: secretFile });
    expect(outside).toContain("unknown skill");
    expect(outside).not.toContain("NEVER_SHOW_THIS");

    const inlined = inlineSkills("please use /alpha now", skills);
    expect(inlined).toContain("### Skill: alpha");
    expect(inlined).toContain("Do alpha step one.");
  });

  it("injects the skill index, /name body, and skill_read tool in the HTTP loop", async () => {
    const dir = track(mkdtempSync(path.join(tmpdir(), "chat-skills-http-")));
    makeSkill(dir, "deploy-guide", "Steps to deploy safely.", "DEPLOY_BODY_MARKER");
    makeSkill(dir, "notes-guide", "How to write notes.", "NOTES_BODY_MARKER");

    const [proj] = await db.insert(projects).values({
      key: `S-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: uniq("skills-http"),
      repoPath: dir,
    }).returning();
    const { actor } = await createActor({ name: uniq("skills-actor"), kind: "human" });
    const sess = await store.createSession("skills http", "loc::local-test", proj.id);

    vi.spyOn(configMod, "loadRelayConfig").mockReturnValue({
      workdir: tmpdir(),
      agents: {
        loc: {
          cmd: ["node"],
          roles: ["work"],
          local: true,
          baseUrl: base,
          contextTokens: 16_000,
          models: [{ name: "local-test", tier: "free", quality: 1 }],
        },
      },
    });

    let readBack = "";
    handler = (r, body, res) => {
      if (r === 1) {
        writeSse(res, {
          toolCalls: [{ id: "sr1", name: "skill_read", args: JSON.stringify({ name: "notes-guide" }) }],
        });
      } else {
        readBack = (body.messages ?? []).filter((m: any) => m.role === "tool").at(-1)?.content ?? "";
        writeSse(res, { content: "Got it." });
      }
    };

    await runTurn(actor, sess.id, "Use /deploy-guide here");

    const sys = bodies[0].messages[0].content as string;
    const userMsg = bodies[0].messages.at(-1).content as string;
    expect(sys).toContain("- deploy-guide: Steps to deploy safely.");
    expect(sys).toContain("- notes-guide: How to write notes.");
    // Inlined /name skill bodies now ride in the user message front so system text stays static across chats.
    expect(sys).not.toContain("DEPLOY_BODY_MARKER");
    expect(userMsg).toContain("DEPLOY_BODY_MARKER");
    const toolNames = (bodies[0].tools ?? []).map((t: any) => t.function.name);
    expect(toolNames).toContain("skill_read");
    expect(readBack).toContain("NOTES_BODY_MARKER");
  });

  it("gives the SDK lane the skill index, /name body, and skill_read while keeping settingSources empty", async () => {
    const dir = track(mkdtempSync(path.join(tmpdir(), "chat-skills-sdk-")));
    makeSkill(dir, "audit-check", "Runs audit checklist.", "AUDIT_BODY_MARKER");

    const [proj] = await db.insert(projects).values({
      key: `K-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: uniq("skills-sdk"),
      repoPath: dir,
    }).returning();
    const { actor } = await createActor({ name: uniq("skills-sdk-actor"), kind: "human" });
    const sess = await store.createSession("skills sdk", "sonnet", proj.id, "read");

    let seenPrompt = "";
    let seenUser = "";
    let seenTools: string[] = [];
    let readResult = "";
    setChatAgent(async (params) => {
      seenPrompt = params.systemPrompt ?? "";
      seenUser = params.userBody;
      seenTools = params.tools.map((t) => t.name);
      const sr = params.tools.find((t) => t.name === "skill_read")!;
      const res = await sr.handler({ name: "audit-check" }, {});
      readResult = res.content.map((c: any) => c.text).join("\n");
      return { ok: true, text: "done" };
    });

    await runTurn(actor, sess.id, "Please run /audit-check");

    expect(seenPrompt).toContain("- audit-check: Runs audit checklist.");
    // Inlined /name skill bodies now ride in the user message front so system text stays static across turns.
    expect(seenPrompt).not.toContain("AUDIT_BODY_MARKER");
    expect(seenUser).toContain("AUDIT_BODY_MARKER");
    expect(seenTools).toContain("skill_read");
    expect(readResult).toContain("AUDIT_BODY_MARKER");
    // Ensure settingSources stays empty in agent.ts
    expect(readFileSync("src/chat/agent.ts", "utf8")).toContain("settingSources: []");
  });
});
