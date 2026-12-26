import type { RelayAgent } from "./config.js";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORTS)[number];

const EFFORT_SET: ReadonlySet<string> = new Set(EFFORTS);
const AGY_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"];
const INTERPRETERS = new Set(["node", "python", "python3", "deno", "bun"]);

export const LOCAL_REASONING_BUDGETS: Partial<Record<EffortLevel, number>> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

export const NO_EFFORT_NOTE = "[this model has no effort levels; it ran without one]";

export class EffortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EffortError";
  }
}

export function splitEffort(model?: string): { model?: string; effort?: EffortLevel } {
  if (model === undefined) return {};
  const i = model.lastIndexOf("#");
  if (i === -1) return { model };
  const tail = model.slice(i + 1);
  if (!EFFORT_SET.has(tail)) return { model };
  return { model: model.slice(0, i), effort: tail as EffortLevel };
}

function stripBin(p0: string): string {
  return (p0.replace(/\\/g, "/").split("/").pop() ?? p0).replace(/\.(exe|cmd|bat|mjs|cjs|js|py)$/i, "");
}

// Same binary resolution as applyVerification in src/forge/run-agents.ts.
export function programOf(agent: Pick<RelayAgent, "cmd">, agentName?: string): string {
  const cmd = agent.cmd?.length ? agent.cmd : agentName ? [agentName] : [];
  if (!cmd.length) return "";
  const first = stripBin(cmd[0]);
  return INTERPRETERS.has(first.toLowerCase()) && cmd[1] ? stripBin(cmd[1]) : first;
}

function agyPrefix(model: string): string {
  return model.replace(/-(low|medium|high|xhigh)$/i, "");
}

export function effortLevels(agent: RelayAgent, model?: string, agentName?: string): EffortLevel[] {
  const bare = splitEffort(model).model;
  if (agent.local === true) return ["low", "medium", "high"];
  if (agent.type === "sdk") return [...EFFORTS];
  if (agent.type === "http") return ["low", "medium", "high"];
  const prog = programOf(agent, agentName).toLowerCase();
  if (prog === "claude") return [...EFFORTS];
  if (prog === "codex") return bare && /^(gpt-5|o\d)/i.test(bare) ? ["low", "medium", "high", "xhigh"] : [];
  if (prog === "agy") {
    if (!bare || !agent.models?.length) return [];
    const prefix = agyPrefix(bare);
    const names = new Set(agent.models.map((m) => m.name));
    return AGY_LEVELS.filter((l) => names.has(`${prefix}-${l}`));
  }
  return [];
}

export function applyEffort(
  agent: RelayAgent,
  agentName: string,
  rawModel: string | undefined,
  cmd: string[],
): { cmd: string[]; env?: Record<string, string>; model?: string; effort?: EffortLevel } {
  const { model: bare, effort } = splitEffort(rawModel);
  if (!effort) return { cmd, model: bare };

  const allowed = effortLevels(agent, bare, agentName);
  const label = bare ? `${agentName} / ${bare}` : agentName;
  if (!allowed.length) throw new EffortError(`${label} has no effort levels`);
  if (!allowed.includes(effort)) {
    throw new EffortError(`${label} has no effort level "${effort}" (possible: ${allowed.join(", ")})`);
  }

  // Local lanes carry `#level` inside --model to src/local-llm/adapter.ts.
  if (agent.local === true) return { cmd, model: bare, effort };
  if (agent.type === "sdk") return { cmd, model: bare, effort, env: { CLAUDE_CODE_EFFORT_LEVEL: effort } };
  if (agent.type === "http") return { cmd, model: bare, effort };

  const prog = programOf(agent, agentName).toLowerCase();
  if (prog === "claude") {
    const cleaned: string[] = [];
    for (let i = 0; i < cmd.length; i++) {
      if (cmd[i] === "--effort") { i++; continue; }
      if (cmd[i].startsWith("--effort=")) continue;
      cleaned.push(cmd[i]);
    }
    const insertAt = cleaned.length > 1 && INTERPRETERS.has(stripBin(cleaned[0]).toLowerCase()) ? 2 : 1;
    cleaned.splice(insertAt, 0, "--effort", effort);
    return { cmd: cleaned, model: bare, effort };
  }
  if (prog === "codex") {
    const next = [...cmd];
    const execIdx = next.indexOf("exec");
    if (execIdx !== -1) {
      next.splice(execIdx + 1, 0, "-c", `model_reasoning_effort="${effort}"`);
    } else {
      const insertAt = next.length > 1 && INTERPRETERS.has(stripBin(next[0]).toLowerCase()) ? 2 : 1;
      next.splice(insertAt, 0, "-c", `model_reasoning_effort="${effort}"`);
    }
    return { cmd: next, model: bare, effort };
  }
  if (prog === "agy" && bare) {
    const target = `${agyPrefix(bare)}-${effort}`;
    const next = cmd.map((p) => {
      if (p.includes("{model}")) return p.replaceAll("{model}", target);
      if (p === bare) return target;
      if (p.endsWith(`=${bare}`)) return `${p.slice(0, -bare.length)}${target}`;
      return p;
    });
    return { cmd: next, model: target, effort };
  }
  return { cmd, model: bare, effort };
}

export function isOpenRouterUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

export function effortField(baseUrl: string, effort?: EffortLevel): Record<string, unknown> {
  if (!effort) return {};
  return isOpenRouterUrl(baseUrl)
    ? { reasoning: { effort } }
    : { reasoning_effort: effort };
}

export function isEffortRefusal(status: number, bodyText: string): boolean {
  return status === 400 && /reasoning(?:_effort)?/i.test(bodyText);
}
