import type { ChildProcess } from "node:child_process";
import type { RelayAgent } from "./config.js";
import { runAgent as runAgentCli, type AgentResult } from "./invoke.js";
import { runAgentSdk } from "./invoke-sdk.js";
import { runHttpAgent } from "./http-agent.js";
import { runLoopAgent } from "./loop-agent.js";
import { applyEffort } from "./effort.js";

// The ONE dispatch point. cli call sites in forge/runs.ts import runAgent from
// here unchanged; sdk agents route to the in-loop lane; http and own-loop local
// agents route to the own loop when the call belongs to a stage, else http stays
// one question and one answer. onAbort is only wired by the work stage (sdk has
// no ChildProcess for onSpawn/killTree). model is sdk/http-only: cli agents
// already carry it substituted into cmd by resolveCmd.
// A stage call names its stage (plan, review: agent.stage) or edits (work: agent.write).
const inStage = (agent: RelayAgent) => agent.stage !== undefined || agent.write === true;

export function runAgent(
  agent: RelayAgent, prompt: string, workdir: string,
  onData?: (chunk: string) => void,
  onSpawn?: (child: ChildProcess) => void,
  onAbort?: (abort: () => void) => void,
  model?: string,
  logPath?: string,
): Promise<AgentResult> {
  if (agent.type === "sdk") {
    const { model: m, effort } = applyEffort(agent, "sdk", model, agent.cmd ?? []);
    return runAgentSdk(agent, prompt, workdir, onData, onAbort, m, effort);
  }
  if (agent.type === "http") {
    if (inStage(agent)) return runLoopAgent(agent, prompt, workdir, { model, onData, onAbort, logPath });
    if (!model) return Promise.resolve({ ok: false, output: "[forge: no model saved for this http lane; save at least one model on the lane]" });
    const { model: m, effort } = applyEffort(agent, "http", model, agent.cmd ?? []);
    return runHttpAgent(agent, prompt, m ?? model, onData, effort);
  }
  if (agent.loop === "own" && agent.local && agent.baseUrl) {
    return runLoopAgent(agent, prompt, workdir, { model, onData, onAbort, logPath });
  }
  return runAgentCli(agent, prompt, workdir, onData, onSpawn, logPath);
}
