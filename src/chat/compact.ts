import { mkdirSync } from "node:fs";
import type { ChatMessage, Meta } from "../db/schema.js";
import { loadRelayConfig, resolveCmd } from "../relay/config.js";
import { chooseAccount, allExhaustedResult } from "../relay/accounts.js";
import { splitEffort } from "../relay/effort.js";
import { runAgent } from "../relay/invoke.js";
import { fenceUntrusted } from "../relay/prompts.js";
import { engine, EngineUnavailable } from "../local-llm/engine.js";
import { readEngineLane } from "../local-llm/engine-config.js";
import { getSetting } from "../services/settings.js";
import { ConflictError, NotFoundError, ValidationError, errorReason } from "../services/errors.js";
import { formatRefusal, providerError } from "./http-lane.js";
import { SUMMARY_SYSTEM, summaryPrompt } from "./loop.js";
import { callChatAgent } from "./agent.js";
import { chatHistoryMessages, history, isSdkLane, needsSummary, parseModelRef } from "./roster.js";
import { forgetLoop } from "./loop-memory.js";
import * as store from "./store.js";
import { isRunning } from "./live.js";

export const KEEP_RECENT_CHAT_MESSAGES = 6;
const COMPACT_TIMEOUT_MS = 120_000;

export class CompactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactError";
  }
}

function splitForCompact(all: ChatMessage[]) {
  const activeSummary = [...all].reverse().find((m) => m.meta?.summary);
  const upToIdx = activeSummary ? all.findIndex((m) => m.id === activeSummary.meta!.summary!.upTo) : -1;
  const after = (upToIdx >= 0 ? all.slice(upToIdx + 1) : all).filter((m) => !m.meta?.summary);
  if (after.length <= KEEP_RECENT_CHAT_MESSAGES) return null;
  const toSummarise = after.slice(0, after.length - KEEP_RECENT_CHAT_MESSAGES);
  const last = toSummarise.at(-1)!;
  const count = (activeSummary?.meta?.summary?.count ?? 0) + toSummarise.length;
  const body = [
    ...(activeSummary ? [`user: Summary of the earlier part:\n${activeSummary.body}`] : []),
    ...toSummarise.map((m) => `${m.role}: ${m.meta?.build ? fenceUntrusted("build", m.body) : m.body}`),
  ].join("\n\n");
  return { upTo: last.id, count, body };
}

function laneOf(modelRef: string) {
  const { agent: agentName, model: modelName } = parseModelRef(modelRef);
  const { model: bareModel } = splitEffort(modelName);
  const cleanModel = bareModel ?? "";
  const config = agentName ? loadRelayConfig(process.env.VIBEOPS_RELAY_CONFIG) : undefined;
  const agentDef = agentName ? config?.agents[agentName] : undefined;
  const lane = !agentName || (agentDef && isSdkLane(agentDef))
    ? "sdk" as const
    : agentDef?.type === "http" || (agentDef?.local && agentDef?.baseUrl)
      ? "http" as const
      : agentDef
        ? "cli" as const
        : undefined;
  return { agentName, cleanModel, config, agentDef, lane };
}

async function runSummary(modelRef: string, prompt: string): Promise<{ text: string; lane: "sdk" | "http" | "cli" }> {
  const { agentName, cleanModel, config, agentDef, lane } = laneOf(modelRef);
  if (lane === "sdk") {
    const acct = agentDef ? await chooseAccount(agentDef) : undefined;
    if (acct?.allExhaustedUntil) {
      throw new CompactError(allExhaustedResult(acct.allExhaustedUntil).output.trim());
    }
    const out = await callChatAgent({
      userBody: prompt,
      tools: [],
      model: cleanModel,
      ...(agentDef ? { agent: agentDef } : {}),
      ...(acct ? { accountEnv: acct.env } : {}),
      systemPrompt: SUMMARY_SYSTEM,
      ephemeral: true,
    });
    if (!out.ok || !out.text.trim()) {
      throw new CompactError(out.error || "the model returned an empty summary");
    }
    return { text: out.text.trim(), lane: "sdk" };
  }

  if (!agentDef) {
    throw new CompactError(`unknown agent "${agentName}" in relay config`);
  }

  if (lane === "http") {
    if (!agentDef.baseUrl) throw new CompactError(`lane "${agentName}" has no baseUrl`);
    const key = agentDef.keySetting ? await getSetting(agentDef.keySetting) : null;
    if (agentDef.keySetting && !key) {
      throw new CompactError(`no API key saved for "${agentName}". Add it in Settings (${agentDef.keySetting}).`);
    }
    const useModelName = cleanModel || (agentDef.local ? agentDef.models?.[0]?.name ?? "" : "");
    if (!useModelName) throw new CompactError(`pick a model for "${agentName}" - it has no default.`);

    let release: (() => void) | null = null;
    try {
      if (agentDef.local && agentName && (await readEngineLane(agentName))) {
        try {
          release = await engine.acquire(agentName);
        } catch (err) {
          if (err instanceof EngineUnavailable) {
            throw new CompactError(`local model ${agentName} unavailable: ${err.message}`);
          }
          throw err;
        }
      }
      const res = await fetch(`${agentDef.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          model: useModelName,
          stream: false,
          messages: [
            { role: "system", content: SUMMARY_SYSTEM },
            { role: "user", content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(agentDef.timeoutMs ?? COMPACT_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new CompactError(formatRefusal(res.status, await res.text().catch(() => "")));
      }
      const data: any = await res.json();
      if (data?.error && !data?.choices?.length) {
        throw new CompactError(providerError(data));
      }
      const content = typeof data?.choices?.[0]?.message?.content === "string"
        ? data.choices[0].message.content.trim()
        : "";
      if (!content) throw new CompactError("the model returned an empty summary");
      return { text: content, lane: "http" };
    } catch (e) {
      if (e instanceof CompactError) throw e;
      throw new CompactError(`summary request failed: ${errorReason(e)}`);
    } finally {
      release?.();
    }
  }

  const cmd = resolveCmd(agentDef, agentDef.cmd.some((p) => p.includes("{model}")) ? cleanModel || undefined : undefined);
  mkdirSync(config!.workdir, { recursive: true });
  const out = await runAgent(
    { ...agentDef, cmd, write: false, timeoutMs: agentDef.timeoutMs ?? COMPACT_TIMEOUT_MS },
    `${SUMMARY_SYSTEM}\n\n${prompt}`,
    config!.workdir,
    () => {},
  );
  if (!out.ok || !out.output.trim()) {
    throw new CompactError(out.stderrTail?.slice(-500) || "the model returned an empty summary");
  }
  return { text: out.output.trim(), lane: "cli" };
}

export async function compactChat(
  sessionId: string,
  opts: { allowRunning?: boolean } = {},
): Promise<{ ok: true; count: number; upTo: string; message: ChatMessage }> {
  const session = await store.getSession(sessionId);
  if (!session) throw new NotFoundError("session not found");
  if (!opts.allowRunning && isRunning(sessionId)) {
    throw new ConflictError("a turn is already running for this session");
  }
  const all = await store.getMessages(sessionId);
  const split = splitForCompact(all);
  if (!split) throw new ValidationError(`need more than ${KEEP_RECENT_CHAT_MESSAGES} messages to summarise`);

  const { text, lane } = await runSummary(session.model, summaryPrompt(split.body));
  const latest = await store.getSession(sessionId);
  const body = latest?.foreignRead ? fenceUntrusted("summary", text) : text;
  const meta: Meta = { status: "ok", summary: { upTo: split.upTo, count: split.count } };
  const message = await store.appendMessage({ sessionId, role: "assistant", body, meta });
  forgetLoop(sessionId);
  if (lane === "sdk" || lane === "cli") {
    await store.updateSessionRuntime(sessionId, { sdkSessionId: null });
  }
  return { ok: true, count: split.count, upTo: split.upTo, message };
}

export async function autoCompact(
  sessionId: string,
  prior: ChatMessage[],
  userBody: string,
): Promise<boolean> {
  const lastUse = [...prior]
    .reverse()
    .find((m) => m.role === "assistant" && !m.meta?.summary && m.meta?.use?.context !== undefined && m.meta?.use?.window !== undefined)
    ?.meta?.use;
  const overThreshold = !!lastUse && needsSummary(lastUse.context!, lastUse.window!);
  const wouldCut = history(chatHistoryMessages(prior, userBody)).omitted > 0;
  if (!overThreshold && !wouldCut) return false;
  if (!splitForCompact(prior)) return false;
  try {
    await compactChat(sessionId, { allowRunning: true });
    return true;
  } catch (e) {
    console.warn(`chat: auto-compact failed for ${sessionId}: ${errorReason(e)}`);
    return false;
  }
}
