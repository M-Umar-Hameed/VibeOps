import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonlDelta, readEnds, TAIL_BYTES, MAX_TAIL_BYTES } from "./tail.js";
import { breathe, NAME_SLICE, scanLines, namedFrom, ASKED_MAX, type SessionSource, type SessionDoc, type SessionNameParts, type SessionNamed } from "./source.js";
import { pathSessionKey } from "./session-key.js";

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

const WRAPPED = /<(environment_context|user_instructions|INSTRUCTIONS)>[\s\S]*?(?:<\/\1>|$)/g;

// Name of a rollout from the lines read: the first thing the person said, without the blocks codex adds around it.
export function codexName(lines: string[]): SessionNameParts {
  let asked: string | null = null, messageCount = 0;
  const { startedAt, endedAt } = scanLines(lines, (d) => d?.timestamp, (d) => {
    const p = d?.type === "event_msg" ? d.payload : null;
    let user: string | null = null;
    if (p?.type === "user_message" && typeof p.message === "string") user = p.message;
    else if (p?.type === "item_completed" && p.item?.type === "UserMessage" && Array.isArray(p.item.content)) {
      user = p.item.content.map((c: any) => c?.text).filter((t: unknown) => typeof t === "string").join("\n");
    }
    if (user !== null || p?.type === "agent_message" || (p?.type === "item_completed" && p.item?.type === "AgentMessage")) messageCount++;
    if (user !== null) asked ??= user.replace(WRAPPED, "").trim().slice(0, ASKED_MAX) || null;
  });
  return { title: asked, asked, startedAt, endedAt, messageCount };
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
  sessionsDir: string | string[] = join(homedir(), ".codex", "sessions"),
  opts: { tailBytes?: number; windowBytes?: number } = {},
): SessionSource {
  const dirs = [sessionsDir].flat();
  return {
    source: "codex",
    async namesFor(refs, sizes) {
      const out = new Map<string, SessionNamed>();
      let n = 0;
      for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        for (const path of walkJsonl(dir)) {
          if (++n % NAME_SLICE === 0) await breathe();
          const ref = pathSessionKey(path);
          if (!refs.has(ref) || out.has(ref)) continue;
          let st;
          try { st = statSync(path); } catch { continue; }
          const stored = sizes?.get(ref);
          if (stored != null && stored === st.size) continue;
          const ends = readEnds(path);
          if (ends) out.set(ref, namedFrom("Codex", codexName(ends.lines), ends.whole, ends.size));
        }
      }
      return out;
    },
    async listSessionDocs(sinceDays: number, cursors?: ReadonlyMap<string, number>): Promise<SessionDoc[]> {
      const cutoff = Date.now() - sinceDays * 24 * 3600 * 1000;
      const candidates = new Map<string, { path: string; mtimeMs: number; size: number }>();
      const docs: SessionDoc[] = [];
      const tailBytes = opts.tailBytes ?? TAIL_BYTES;
      const windowBytes = opts.windowBytes ?? MAX_TAIL_BYTES;
      for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        await breathe();
        for (const path of walkJsonl(dir)) {
          try {
            const st = statSync(path);
            if (st.mtimeMs < cutoff) continue;
            const ref = pathSessionKey(path);
            const prev = candidates.get(ref);
            if (!prev || st.mtimeMs > prev.mtimeMs || (st.mtimeMs === prev.mtimeMs && st.size > prev.size)) {
              candidates.set(ref, { path, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch (e) {
            console.warn(`codex session skipped ${path}: ${(e as Error).message}`);
          }
        }
      }
      for (const [ref, c] of candidates) {
        await breathe();
        try {
          const d = readJsonlDelta(c.path, cursors?.get(ref), tailBytes, windowBytes);
          if (!d) continue;
          let text = d.texts.map(extractText).filter(Boolean).join("\n\n");
          if (!d.append) { if (!text) continue; if (text.length > 200_000) text = text.slice(-200_000); }
          docs.push({ ref, text, hash: d.hash, cursor: { offset: d.offset, size: d.size }, append: d.append });
        } catch (e) {
          console.warn(`codex session skipped ${c.path}: ${(e as Error).message}`);
        }
      }
      return docs;
    },
  };
}
