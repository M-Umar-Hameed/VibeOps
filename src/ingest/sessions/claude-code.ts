import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonlDelta, readHead, readEnds, TAIL_BYTES, MAX_TAIL_BYTES } from "./tail.js";
import { breathe, NAME_SLICE, scanLines, namedFrom, ASKED_MAX, IMAGE_NOTE, type SessionSource, type SessionDoc, type SessionNameParts, type SessionNamed } from "./source.js";
import { pathSessionKey } from "./session-key.js";
import { sandboxRoot, inside } from "../../forge/sandbox.js";
import {

  loadSessionProjectResolver,
  defaultSkipDirs,
  isSkippedSessionDir,
  startedInTemp,

  isWarmupTranscript,
  isForgeAgentTranscript,
} from "./session-project.js";

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;
function stripReminders(s: string): string { return s.replace(SYSTEM_REMINDER, "").replace(IMAGE_NOTE, "").trim(); }

function extractText(raw: string): string {
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    if (d?.type !== "user" && d?.type !== "assistant") continue;
    const content = d.message?.content;
    if (typeof content === "string") {
      const t = stripReminders(content);
      if (t) out.push(t);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      // Bare-string array elements: no current format emits these; kept defensively.
      // Do NOT extend this to structured blocks — only {type:"text"} may pass below.
      if (typeof block === "string") {
        const t = stripReminders(block);
        if (t) out.push(t);
        continue;
      }
      if (block?.type === "text" && typeof block.text === "string") {
        const t = stripReminders(block.text);
        if (t) out.push(t);
      }
    }
  }
  return out.join("\n\n");
}

// What the person wrote in one line: not a tool result, not meta, not a command, a reminder or the carry-over of an earlier session.
const NOT_SAID = /^(<(command-|local-command|(?:bash-stdout|bash-stderr|teammate-message|channel)[\s>])|\[Request interrupted|This session is being continued)/;
export function saidBy(d: any): string[] {
  if (d?.type !== "user" || d.isMeta) return [];
  const c = d.message?.content;
  const blocks: any[] = typeof c === "string" ? [c] : Array.isArray(c) ? c : [];
  if (blocks.some((b) => b?.type === "tool_result")) return [];
  return blocks.map((b) => stripReminders(typeof b === "string" ? b : b?.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter((t) => t && !NOT_SAID.test(t));
}

// Name of a session from the lines read of its transcript: newest custom title, else ai title, else summary, else the first question.
export function claudeCodeName(lines: string[]): SessionNameParts {
  const titles: Record<string, string | null> = { "custom-title": null, "ai-title": null, summary: null };
  // Field names seen in real transcripts of 2026-12-26; custom-title is the old shape and keeps customTitle.
  const field: Record<string, string> = { "custom-title": "customTitle", "ai-title": "aiTitle", summary: "summary" };
  let asked: string | null = null, messageCount = 0;
  const { startedAt, endedAt } = scanLines(lines, (d) => d?.timestamp, (d) => {
    const v = d?.[field[d?.type]];
    if (d?.type in titles && typeof v === "string" && v.trim()) titles[d.type] = v.trim();
    const said = saidBy(d);
    if (d?.type === "assistant" || said.length) messageCount++;
    asked ??= said.find((t) => t.split(/\s+/).length >= 3)?.slice(0, ASKED_MAX) ?? null;
  });
  return { title: titles["custom-title"] ?? titles["ai-title"] ?? titles.summary ?? asked, asked, startedAt, endedAt, messageCount };
}

// A session Claude Code ran against a local model through a proxy (e.g. qwen via Ollama)
// records that model's id; its guesses and dead ends must not become retrievable knowledge.
export function isLocalModelTranscript(raw: string): boolean {
  for (const line of raw.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    const model = d?.type === "assistant" ? d.message?.model : undefined;
    if (typeof model === "string" && !/^(claude-|<synthetic>)/.test(model)) return true;
  }
  return false;
}

export function sessionCwd(raw: string): string | undefined {
  for (const line of raw.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    if (typeof d?.cwd === "string" && d.cwd) return d.cwd;
  }
  return undefined;
}

export { userTurnTexts, isWarmupTranscript, isForgeAgentTranscript } from "./session-project.js";

export function makeClaudeCodeSource(
  projectsDir: string | string[] = join(homedir(), ".claude", "projects"),
  sandboxDir = sandboxRoot(),
  opts: { skipDirs?: string[]; resolveProject?: (folder: string) => Promise<string | null>; tailBytes?: number; windowBytes?: number } = {},
): SessionSource {
  const dirs = [projectsDir].flat();
  return {
    source: "claude-code",
    async namesFor(refs, sizes) {
      const out = new Map<string, SessionNamed>();
      let n = 0;
      for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        for (const proj of readdirSync(dir)) {
          for (const ref of refs) {
            if (/[\\/#]/.test(ref) || out.has(ref)) continue; // a Claude Code ref is a bare session id
            if (++n % NAME_SLICE === 0) await breathe();
            const path = join(dir, proj, `${ref}.jsonl`);
            let st;
            try { st = statSync(path); } catch { continue; }
            const stored = sizes?.get(ref);
            if (stored != null && stored === st.size) continue;
            const ends = readEnds(path);
            if (ends) out.set(ref, namedFrom("Claude Code", claudeCodeName(ends.lines), ends.whole, ends.size));
          }
        }
      }
      return out;
    },
    async listSessionDocs(sinceDays: number, cursors?: ReadonlyMap<string, number>): Promise<SessionDoc[]> {
      const tailBytes = opts.tailBytes ?? TAIL_BYTES;
      const windowBytes = opts.windowBytes ?? MAX_TAIL_BYTES;
      const cutoff = Date.now() - sinceDays * 24 * 3600 * 1000;
      const candidates = new Map<string, { path: string; name: string; proj: string; mtimeMs: number; size: number }>();
      const docs: SessionDoc[] = [];
      const skipDirs = opts.skipDirs ?? defaultSkipDirs();
      let resolveProject: ((folder: string) => Promise<string | null>) | undefined;
      const projectIdByFolder = new Map<string, string | null>();

      for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        for (const proj of readdirSync(dir)) {
          await breathe();
          if (isSkippedSessionDir(proj, skipDirs)) continue;

          const pdir = join(dir, proj);
          let entries: string[];
          try {
            if (!statSync(pdir).isDirectory()) continue;
            entries = readdirSync(pdir);
          } catch {
            continue;
          }

          const one = entries.find((n) => n.endsWith(".jsonl"));
          if (!one || startedInTemp(proj, () => sessionCwd(readHead(join(pdir, one))))) continue;

          for (const name of entries) {
            if (!name.endsWith(".jsonl")) continue;
            await breathe();
            const path = join(pdir, name);
            const ref = pathSessionKey(path);
            try {
              const st = statSync(path);
              if (st.mtimeMs < cutoff) continue;
              const prev = candidates.get(ref);
              if (!prev || st.mtimeMs > prev.mtimeMs || (st.mtimeMs === prev.mtimeMs && st.size > prev.size)) {
                candidates.set(ref, { path, name, proj, mtimeMs: st.mtimeMs, size: st.size });
              }
            } catch (e) {
              console.warn(`transcript skipped ${path}: ${(e as Error).message}`);
            }
          }
        }
      }

      for (const [ref, c] of candidates) {
        await breathe();
        let projectId: string | null;
        if (!projectIdByFolder.has(c.proj)) {
          if (!resolveProject) {
            resolveProject = opts.resolveProject ?? await loadSessionProjectResolver(sandboxDir);
          }
          projectId = await resolveProject(c.proj);
          projectIdByFolder.set(c.proj, projectId);
        } else {
          projectId = projectIdByFolder.get(c.proj)!;
        }

        try {
          const d = readJsonlDelta(c.path, cursors?.get(ref), tailBytes, windowBytes);
          if (!d) continue; // unchanged since the cursor, unreadable, or no complete line yet
          if (d.texts.some(isLocalModelTranscript)) {
            if (d.append) {
              docs.push({ ref, text: "", hash: d.hash, projectId, cursor: { offset: d.offset, size: d.size }, append: true });
            }
            continue;
          }
          const head = !d.append && c.size <= tailBytes ? d.texts[0] : readHead(c.path);
          // Forge worker transcripts run inside the sandbox root; they are not user sessions.
          let cwd: string | undefined;
          for (const t of d.texts) { cwd = sessionCwd(t); if (cwd) break; }
          cwd ??= sessionCwd(head);
          if (cwd && inside(cwd, sandboxDir)) continue;
          if (isWarmupTranscript(c.name, d.append ? head : d.texts[0])) continue;
          if (isForgeAgentTranscript(head)) continue;
          // ponytail: a first user line longer than 1 MB can't be parsed, so the transcript is kept. Raise the head size if that happens.
          let text = d.texts.map(extractText).filter(Boolean).join("\n\n");
          if (!d.append) {
            if (!text) continue;
            // ponytail: first ingest keeps the most recent 200k chars; later growth is appended in full via the cursor.
            if (text.length > 200_000) text = text.slice(-200_000);
          }
          docs.push({ ref, text, hash: d.hash, projectId, cursor: { offset: d.offset, size: d.size }, append: d.append });
        } catch (e) {
          console.warn(`transcript skipped ${c.path}: ${(e as Error).message}`);
        }
      }
      return docs;
    },
  };
}
