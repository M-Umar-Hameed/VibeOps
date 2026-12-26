import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonlDelta, TAIL_BYTES, MAX_TAIL_BYTES } from "./tail.js";
import type { SessionSource, SessionDoc } from "./source.js";
import { pathSessionKey, keepNewest } from "./session-key.js";

// Rollout jsonl: clean conversation text lives in event_msg lines with payload.type user_message/agent_message, since
// codex 0.16 in item_completed with an item UserMessage/AgentMessage; everything else is tool/reasoning noise.
function extractText(raw: string): string {
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    if (d?.type !== "event_msg") continue;
    const p = d.payload;
    let said: unknown;
    if (p?.type === "user_message" || p?.type === "agent_message") said = p.message;
    else if (p?.type === "item_completed" && /^(User|Agent)Message$/.test(p.item?.type) && Array.isArray(p.item.content)) {
      said = p.item.content.map((c: any) => c?.text).filter((t: unknown) => typeof t === "string").join("\n");
    }
    if (typeof said === "string" && said.trim()) out.push(said.trim());
  }
  return out.join("\n\n");
}

function* walkJsonl(dir: string): Generator<string> {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) yield* walkJsonl(path);
    else if (name.endsWith(".jsonl")) yield path;
  }
}

export function makeCodexSource(
  sessionsDir = join(homedir(), ".codex", "sessions"),
  opts: { tailBytes?: number; windowBytes?: number } = {},
): SessionSource {
  return {
    source: "codex",
    async listSessionDocs(sinceDays: number, cursors?: ReadonlyMap<string, number>): Promise<SessionDoc[]> {
      if (!existsSync(sessionsDir)) return [];
      const cutoff = Date.now() - sinceDays * 24 * 3600 * 1000;
      const byRef = new Map<string, { doc: SessionDoc; mtimeMs: number }>();
      const tailBytes = opts.tailBytes ?? TAIL_BYTES;
      const windowBytes = opts.windowBytes ?? MAX_TAIL_BYTES;
      for (const path of walkJsonl(sessionsDir)) {
        try {
          const st = statSync(path);
          if (st.mtimeMs < cutoff) continue;
          const ref = pathSessionKey(path);
          const d = readJsonlDelta(path, cursors?.get(ref), tailBytes, windowBytes);
          if (!d) continue;
          let text = d.texts.map(extractText).filter(Boolean).join("\n\n");
          if (!d.append) { if (!text) continue; if (text.length > 200_000) text = text.slice(-200_000); }
          keepNewest(byRef, { ref, text, hash: d.hash, cursor: { offset: d.offset, size: d.size }, append: d.append }, st.mtimeMs);
        } catch (e) {
          console.warn(`codex session skipped ${path}: ${(e as Error).message}`);
        }
      }
      return [...byRef.values()].map((v) => v.doc);
    },
  };
}
