import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, updateProjectRepo } from "../src/services/projects.js";
import { wallCmd, denyOnlyCmd, DEFAULT_ALLOWED_COMMANDS } from "../src/relay/wall.js";

const SHIPPED = vi.hoisted(() => ({
  claude: ["claude", "--model", "{model}", "-p", "{promptFile}"],
  agy: ["agy", "--model", "{model}", "--dangerously-skip-permissions", "--print-timeout", "30m"],
  agy_local: ["C:/agy/bin/agy.exe", "--model", "{model}", "--dangerously-skip-permissions", "--print-timeout", "30m"],
  codex: ["codex", "exec", "-C", "{workdir}", "--model", "{model}", "{prompt}"],
  kimi: ["kimi", "--model", "{model}", "-p", "{promptFile}"],
  gemini: ["gemini", "--model", "{model}", "prompt", "--", "{prompt}"],
}));

const runAgentMock = vi.fn();
const getSessionMock = vi.fn();
const getMessagesMock = vi.fn();
const appendMessageMock = vi.fn();
const updateMessageMock = vi.fn();

vi.mock("../src/relay/invoke.js", () => ({
  runAgent: (...args: any[]) => runAgentMock(...args),
  substituteCmd: (cmd: string[]) => cmd,
  dropTestHome: () => {},
}));

const mcpRegMock = vi.fn();
vi.mock("../src/relay/doctor.js", async (original) => ({
  ...(await original<typeof import("../src/relay/doctor.js")>()),
  mcpRegistration: (...args: any[]) => mcpRegMock(...args),
}));

// The turn creates the workdir, and "/test-workdir" is not writable on Linux.
vi.mock("../src/relay/config.js", async () => {
  const workdir = (await import("node:path")).join((await import("node:os")).tmpdir(), "vibeops-chat-turns-cli-test");
  return {
  loadRelayConfig: () => ({
    workdir,
    agents: {
      "claude-cli": { cmd: ["claude", "-p", "{promptFile}"], roles: ["work"], mcp: true },
      "mcp-cli": { cmd: ["mcp-cli", "-p", "{promptFile}"], roles: ["work"], mcp: true },
      ...Object.fromEntries(Object.entries(SHIPPED).map(([n, cmd]) => [n, { cmd, roles: ["plan"] }])),
      loose: { cmd: ["claude", "-p", "{promptFile}", "--dangerously-skip-permissions"], roles: ["plan"] },
      "plain-cli": { cmd: ["plain", "{model}"], roles: ["plan", "work"] },
      "optout-cli": { cmd: ["optout", "{model}"], roles: ["plan", "work"], mcp: false },
    },
  }),
  resolveCmd: (agent: any) => agent.cmd,
  };
});

vi.mock("../src/chat/store.js", () => ({
  getSession: (...args: any[]) => getSessionMock(...args),
  getMessages: (...args: any[]) => getMessagesMock(...args),
  appendMessage: (...args: any[]) => appendMessageMock(...args),
  updateSessionRuntime: vi.fn(),
  updateMessage: (...args: any[]) => updateMessageMock(...args),
  rememberSdkSession: vi.fn().mockResolvedValue(undefined),
  programSessionGroup: vi.fn().mockResolvedValue(undefined),
  setProgramSessionGroup: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/services/settings.js", () => ({
  getSetting: vi.fn().mockResolvedValue("terse"),
}));

vi.mock("../src/services/knowledge.js", () => ({
  upsertSourceDoc: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/knowledge/embedder.js", () => ({
  getEmbedder: vi.fn(),
}));

import { runTurn, setChatAgent, CLI_CAPABILITIES, NO_TOOLS_CLAUSE } from "../src/chat/turns.js";
import { recordBrowserCall } from "../src/browser/pending-grants.js";
import { cliSinks } from "../src/chat/proposals.js";
import { readFileSync } from "node:fs";

const saved = () => updateMessageMock.mock.calls.at(-1)![1];
const fakeActor: any = { id: "a1", name: "tester", role: "admin", kind: "human" };
const sdkAgentMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  sdkAgentMock.mockResolvedValue({ ok: true, text: "sdk reply" });
  setChatAgent(sdkAgentMock);
  mcpRegMock.mockResolvedValue({ registered: true, addCommand: "agy mcp add ..." });
  runAgentMock.mockResolvedValue({ ok: true, output: "agent reply" });
  getMessagesMock.mockResolvedValue([
    { role: "user", body: "hello world" },
  ]);
  appendMessageMock.mockResolvedValue({ id: "row" });
});

describe("chat turns CLI lane prompt capability composition", () => {
  it("includes CLI_CAPABILITIES for mcp: true agent lane", async () => {
    getSessionMock.mockResolvedValue({ id: "s1", model: "mcp-cli::default", projectId: null });
    await runTurn(fakeActor, "s1", "hello world", "mcp-cli::default");
    expect(runAgentMock).toHaveBeenCalledTimes(1);
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).toContain(CLI_CAPABILITIES);
    expect(promptArg).toContain("user: hello world");
  });

  it("omits CLI_CAPABILITIES for unwired CLI agent lane", async () => {
    mcpRegMock.mockResolvedValue(undefined);
    getSessionMock.mockResolvedValue({ id: "s2", model: "agy::default", projectId: null });
    await runTurn(fakeActor, "s2", "hello world", "agy::default");
    expect(runAgentMock).toHaveBeenCalledTimes(1);
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).not.toContain(CLI_CAPABILITIES);
    expect(promptArg).toContain("user: hello world");
  });

  it("includes NO_TOOLS_CLAUSE for unwired CLI agent lane", async () => {
    mcpRegMock.mockResolvedValue(undefined);
    getSessionMock.mockResolvedValue({ id: "s3", model: "agy::default", projectId: null });
    await runTurn(fakeActor, "s3", "hello world", "agy::default");
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).toContain(NO_TOOLS_CLAUSE);
  });

  it("omits NO_TOOLS_CLAUSE for mcp: true agent lane", async () => {
    getSessionMock.mockResolvedValue({ id: "s4", model: "mcp-cli::default", projectId: null });
    await runTurn(fakeActor, "s4", "hello world", "mcp-cli::default");
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).not.toContain(NO_TOOLS_CLAUSE);
  });

  const during = async (id: string, model: string) => {
    let seen: any;
    runAgentMock.mockImplementation(async (agent: any) => {
      const at = agent.cmd.indexOf("--mcp-config");
      seen = { agent, sinks: [...cliSinks], file: at < 0 ? undefined : agent.cmd[at + 1] };
      if (seen.file) seen.config = JSON.parse(readFileSync(seen.file, "utf-8"));
      return { ok: true, output: "agent reply" };
    });
    getSessionMock.mockResolvedValue({ id, model, projectId: null });
    await runTurn(fakeActor, id, "hello world", model);
    return seen;
  };

  it("routes a claude lane through the SDK path without calling runAgent", async () => {
    getSessionMock.mockResolvedValue({ id: "c1", model: "claude-cli::default", projectId: null });
    await runTurn(fakeActor, "c1", "hello world", "claude-cli::default");
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(sdkAgentMock).toHaveBeenCalledTimes(1);
    expect(saved().meta.lane).toBe("sdk");
    expect(cliSinks.size).toBe(0);
  });

  it("hands a codex lane the entry, the key in its environment", async () => {
    const { agent, sinks } = await during("c3", "codex::m");
    const [[turn]] = sinks;
    expect(agent.cmd).toContain(`mcp_servers.vibeops.http_headers={'X-VibeOps-Turn'='${turn}'}`);
    expect(agent.cmd.join(" ")).not.toContain(agent.env.VIBEOPS_CHAT_KEY);
  });

  it("does not ask the CLI of a codex lane whether it knows VibeOps", async () => {
    mcpRegMock.mockResolvedValue({ registered: false, addCommand: "" });
    expect((await during("c5", "codex::m")).sinks).toHaveLength(1);
    expect(runAgentMock.mock.calls.at(-1)![1]).toContain(CLI_CAPABILITIES);
    expect(mcpRegMock).not.toHaveBeenCalled();
  });

  it("gives a lane without the tools no sink", async () => {
    mcpRegMock.mockResolvedValue(undefined);
    expect((await during("c4", "plain-cli::default")).sinks).toEqual([]);
  });

  it("drains every browser call recorded mid-turn into the assistant message's toolCalls", async () => {
    getSessionMock.mockResolvedValue({ id: "s5", model: "mcp-cli::default", projectId: null });
    runAgentMock.mockImplementation(async () => {
      recordBrowserCall("s5", { name: "browser_snapshot", summary: "ok" });
      recordBrowserCall("s5", { name: "browser_act", summary: "refused: reason", grantOrigin: "https://x.test" });
      return { ok: true, output: "agent reply" };
    });
    await runTurn(fakeActor, "s5", "hello world", "mcp-cli::default");

    expect(saved().toolCalls).toEqual([
      { name: "browser_snapshot", input: {}, summary: "ok" },
      { name: "browser_act", input: { targetOrigin: "https://x.test" }, summary: "refused: reason", grantOrigin: "https://x.test" },
    ]);
  });

  it("injects NO_TOOLS_CLAUSE (not CLI_CAPABILITIES) when mcp:true lane is unregistered", async () => {
    mcpRegMock.mockResolvedValue({ registered: false, addCommand: "agy mcp add --header \"Authorization: Bearer <key>\" vibeops http://127.0.0.1:8787/mcp" });
    getSessionMock.mockResolvedValue({ id: "s6", model: "agy::m", projectId: null });
    await runTurn(fakeActor, "s6", "hello world", "agy::m");
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).toContain(NO_TOOLS_CLAUSE);
    expect(promptArg).not.toContain(CLI_CAPABILITIES);
  });

  it("shows a tools-unavailable notice with the add command as a failed step, not in the reply", async () => {
    mcpRegMock.mockResolvedValue({ registered: false, addCommand: "agy mcp add vibeops http://127.0.0.1:8787/mcp" });
    getSessionMock.mockResolvedValue({ id: "s7", model: "agy::m", projectId: null });
    await runTurn(fakeActor, "s7", "hello world", "agy::m");
    expect(saved().body).toBe("agent reply");
    expect(saved().meta.steps).toMatchObject([{ name: "mcp", state: "failed", result: "agy mcp add vibeops http://127.0.0.1:8787/mcp" }]);
    expect(saved().meta.steps[0].summary).toContain("no vibeops MCP server registered");
  });

  const inRepo = async (id: string, model: string) => {
    const repo = mkdtempSync(join(tmpdir(), "chat-cli-repo-"));
    const project = await createProject({ key: `cli-${id}-${Date.now()}`, name: `cli repo ${id}` });
    await updateProjectRepo(project.id, repo);
    getSessionMock.mockResolvedValue({ id, model, projectId: project.id });
    await runTurn(fakeActor, id, "hello world", model);
    const [agent, , cwd] = runAgentMock.mock.calls[0];
    expect(agent.write).toBe(false);
    expect(agent.projectId).toBe(project.id);
    return { repo, agent, cwd };
  };

  // The shipped templates (relay/bootstrap-config.ts): what each really starts, with the wall on and off.
  for (const [name, template] of Object.entries(SHIPPED)) {
    if (name === "claude") {
      it("template claude takes the SDK lane in chat", async () => {
        const repo = mkdtempSync(join(tmpdir(), "chat-cli-repo-"));
        const project = await createProject({ key: `cli-${name}-${Date.now()}`, name: `cli repo ${name}` });
        await updateProjectRepo(project.id, repo);
        getSessionMock.mockResolvedValue({ id: name, model: `${name}::m`, projectId: project.id, freedom: "read" });
        await runTurn(fakeActor, name, "hello world", `${name}::m`);
        expect(runAgentMock).not.toHaveBeenCalled();
        expect(sdkAgentMock).toHaveBeenCalledTimes(1);
        expect(saved().meta.lane).toBe("sdk");
      });
      continue;
    }
    it(`template ${name} runs in the project folder only with a read-only mode`, async () => {
      const { repo, agent, cwd } = await inRepo(name, `${name}::m`);
      const readsFolder = name === "codex" || name === "agy" || name === "agy_local";
      expect(cwd).toBe(readsFolder ? repo : join(tmpdir(), "vibeops-chat-turns-cli-test"));
      for (const argv of [wallCmd(agent.cmd, DEFAULT_ALLOWED_COMMANDS, false), denyOnlyCmd(agent.cmd)]) {
        if (name === "codex") {
          expect(argv.slice(0, 6)).toEqual(["codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only"]);
          expect(argv).not.toContain("workspace-write");
        } else {
          expect(argv[0]).toBe(template[0]);
        }
      }
    });
  }

  it("a claude lane without a project runs read-only on the SDK lane", async () => {
    getSessionMock.mockResolvedValue({ id: "np", model: "claude::m", projectId: null, freedom: "read" });
    await runTurn(fakeActor, "np", "hello world", "claude::m");
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(sdkAgentMock).toHaveBeenCalledTimes(1);
    expect(sdkAgentMock.mock.calls[0][0].level).toBe("read");
  });

  it("a claude lane with its own permission flags still uses the SDK lane", async () => {
    const repo = mkdtempSync(join(tmpdir(), "chat-cli-repo-"));
    const project = await createProject({ key: `cli-loose-${Date.now()}`, name: "cli repo loose" });
    await updateProjectRepo(project.id, repo);
    getSessionMock.mockResolvedValue({ id: "loose", model: "loose::m", projectId: project.id, freedom: "read" });
    await runTurn(fakeActor, "loose", "hello world", "loose::m");
    expect(runAgentMock).not.toHaveBeenCalled();
    expect(sdkAgentMock).toHaveBeenCalledTimes(1);
    expect(sdkAgentMock.mock.calls[0][0].level).toBe("read");
  });

  it("keeps a long answer whole", async () => {
    runAgentMock.mockImplementation(async (_a, _p, _d, onData) => {
      onData("x".repeat(200_000));
      return { ok: true, output: "x".repeat(100_000) };
    });
    getSessionMock.mockResolvedValue({ id: "long", model: "plain-cli::default", projectId: null });
    await runTurn(fakeActor, "long", "hello world", "plain-cli::default");
    expect(saved().body).toHaveLength(200_000);
  });

  it("keeps the relay's lines and stderr out of a failed reply", async () => {
    runAgentMock.mockImplementation(async (_a, _p, _d, onData) => {
      const output = "boom on stderr\n[forge: agent could not be started: spawn x ENOENT]\n";
      onData(output);
      return { ok: false, output, stderrTail: "boom on stderr\n", exitCode: 1 };
    });
    getSessionMock.mockResolvedValue({ id: "fail", model: "plain-cli::default", projectId: null });
    await runTurn(fakeActor, "fail", "hello world", "plain-cli::default");
    expect(saved().body).toBe("");
    expect(saved().meta.error).toContain("boom on stderr");
    expect(saved().meta.error).toContain("could not be started");
  });

  it("wires CLI_CAPABILITIES for a lane without mcp whose CLI reports registered", async () => {
    mcpRegMock.mockResolvedValue({ registered: true, addCommand: "plain mcp add ..." });
    getSessionMock.mockResolvedValue({ id: "s8", model: "plain-cli::default", projectId: null });
    await runTurn(fakeActor, "s8", "hello world", "plain-cli::default");
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).toContain(CLI_CAPABILITIES);
    expect(saved().body).not.toContain("[chat:");
  });

  it("falls back to NO_TOOLS_CLAUSE for a lane without mcp whose CLI is uncheckable", async () => {
    mcpRegMock.mockResolvedValue(undefined);
    getSessionMock.mockResolvedValue({ id: "s9", model: "plain-cli::default", projectId: null });
    await runTurn(fakeActor, "s9", "hello world", "plain-cli::default");
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).toContain(NO_TOOLS_CLAUSE);
    expect(saved().body).not.toContain("[chat:");
  });

  it("mcp:false lane gets NO_TOOLS_CLAUSE and no notice, even if the CLI reports registered", async () => {
    mcpRegMock.mockResolvedValue({ registered: true, addCommand: "optout mcp add ..." });
    getSessionMock.mockResolvedValue({ id: "s10", model: "optout-cli::default", projectId: null });
    await runTurn(fakeActor, "s10", "hello world", "optout-cli::default");
    const promptArg = runAgentMock.mock.calls[0][1];
    expect(promptArg).toContain(NO_TOOLS_CLAUSE);
    expect(promptArg).not.toContain(CLI_CAPABILITIES);
    expect(saved().body).not.toContain("[chat:");
  });
});

it("notes the program of a running command line turn on the answer, and removes the note at its end", async () => {
  const metas: any[] = [];
  updateMessageMock.mockImplementation(async (_id: string, patch: any) => { metas.push(structuredClone(patch.meta)); });
  runAgentMock.mockImplementation(async (_a: unknown, _p: unknown, _w: unknown, _d: unknown, onSpawn: (c: unknown) => void) => {
    onSpawn({ pid: 4242 });
    await new Promise((r) => setTimeout(r, 0));
    return { ok: true, output: "agent reply" };
  });
  getSessionMock.mockResolvedValue({ id: "p1", model: "mcp-cli::default", projectId: null });
  await runTurn(fakeActor, "p1", "hello world", "mcp-cli::default");
  expect(metas[0].proc).toEqual({ pid: 4242, at: expect.any(Number) });
  expect(metas.at(-1).proc).toBeUndefined();
});
