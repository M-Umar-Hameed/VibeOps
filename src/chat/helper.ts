import type { EffortLevel } from "../relay/effort.js";
import type { LoopTool } from "./file-tools.js";
import type { ToolDef } from "./http-lane.js";
import { runAgentLoop } from "./loop.js";

export const HELPER_MAX_ROUNDS = 30;
export const HELPER_RESULT_CAP = 6_000;
const API_HELPER_LIMIT = 3;

export type HelperRecord = (
  name: string,
  input: unknown,
  parent?: number,
) => {
  id: number | undefined;
  done: (d: { state: "ok" | "failed"; summary: string; result?: string }) => void;
};

export type HelperDeps = {
  baseUrl: string;
  apiKey: string;
  model: string;
  effort?: EffortLevel;
  local?: boolean;
  maxTokens?: number;
  system: string;
  contextTokens: number;
  signal?: AbortSignal;
  fileTools: (readingOnly: boolean) => LoopTool[];
  extraTools: ToolDef[];
  record: HelperRecord;
};

// Local servers serve one request at a time, so serialize helper loops across turns.
let localChain: Promise<void> = Promise.resolve();

function withLocalSlot<T>(fn: () => Promise<T>): Promise<T> {
  const run = localChain.then(fn, fn);
  localChain = run.then(() => undefined, () => undefined);
  return run;
}

let apiActive = 0;
const apiWaiters: (() => void)[] = [];

async function withApiSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (apiActive >= API_HELPER_LIMIT) {
    await new Promise<void>((resolve) => apiWaiters.push(resolve));
  }
  apiActive++;
  try {
    return await fn();
  } finally {
    apiActive--;
    apiWaiters.shift()?.();
  }
}

export function helperTool(deps: HelperDeps): ToolDef {
  return {
    name: "helper",
    description: "Run a focused sub-agent with an empty history (at most 30 rounds) and get its final text (at most 6,000 chars).",
    parallel: true,
    parameters: {
      type: "object",
      properties: {
        task: { type: "string" },
        reading_only: { type: "boolean" },
      },
      required: ["task"],
    },
    async run(args) {
      const a = args as { task?: unknown; reading_only?: unknown } | null;
      const task = typeof a?.task === "string" ? a.task.trim() : "";
      if (!task) return "helper needs {task, reading_only?}";
      const readingOnly = a?.reading_only === true;
      const step = deps.record("helper", readingOnly ? { task, reading_only: true } : { task }, undefined);
      const acquire = deps.local ? withLocalSlot : withApiSlot;

      return acquire(async () => {
        if (deps.signal?.aborted) {
          step.done({ state: "failed", summary: "stopped", result: "helper stopped" });
          return "helper stopped";
        }
        const res = await runAgentLoop({
          baseUrl: deps.baseUrl,
          apiKey: deps.apiKey,
          model: deps.model,
          effort: deps.effort,
          local: deps.local,
          maxTokens: deps.maxTokens,
          system: deps.system,
          messages: [{ role: "user", content: task }],
          tools: deps.fileTools(readingOnly),
          extraTools: deps.extraTools.filter((t) => t.name !== "helper"),
          contextTokens: deps.contextTokens,
          maxRounds: HELPER_MAX_ROUNDS,
          noProgressGuard: false,
          signal: deps.signal,
          onData: () => {},
          onStep: (n, i) => deps.record(n, i, step.id).done,
        });
        if (res.ended === "stopped" || deps.signal?.aborted) {
          step.done({ state: "failed", summary: "stopped", result: "helper stopped" });
          return "helper stopped";
        }
        if (!res.ok) {
          const msg = `helper failed: ${res.error || res.ended}`;
          step.done({ state: "failed", summary: msg.slice(0, 120), result: msg });
          return msg;
        }
        const out = res.text.slice(0, HELPER_RESULT_CAP);
        step.done({ state: "ok", summary: out.split("\n")[0].slice(0, 120) || "done", result: out });
        return out;
      });
    },
  };
}
