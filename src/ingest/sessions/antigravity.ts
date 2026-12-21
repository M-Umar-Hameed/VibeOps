import { existsSync, readdirSync, statSync } from "node:fs";
import { vibeopsHome } from "../../runtime/home.js";
import { join } from "node:path";
import { readIndexTail } from "./tail.js";
import type { SessionSource, SessionDoc } from "./source.js";
import { antigravityKey, keepNewest } from "./session-key.js";

// ponytail: not append-cursored — .md/.txt artifacts are rewritten in place, not plain append-only JSONL; keeps tail+hash replace.
// Antigravity's Agent Manager writes markdown artifacts (plans, task lists) under brain/<conversation>/
// and conversation transcripts under brain/<conversation>/.system_generated/logs/transcript.jsonl
const SUBDIRS = ["brain", "conversations"];
const EXTS = [".md", ".txt"];

function* walkFiles(dir: string): Generator<string> {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) {
      yield* walkFiles(path);
    } else {
      if (EXTS.some((e) => name.endsWith(e))) yield path;
      if (name === "transcript.jsonl") yield path; // Add local transcripts!
    }
  }
}

function parseTranscript(raw: string): string {
  const lines = raw.trim().split("\n");
  let out = "";
  for (const line of lines) {
    if (!line) continue;
    try {
      const step = JSON.parse(line);
      if (step.type === "USER_INPUT") {
        out += `\n### User\n${step.content}\n`;
      } else if (step.type === "PLANNER_RESPONSE") {
        out += `\n### Antigravity\n${step.content}\n`;
      }
    } catch {
      // ignore parse errors
    }
  }
  return out.trim();
}

// The conversation is the first path segment under the last "brain" segment that has a file below it.
export function conversationDirOf(ref: string): string | null {
  return /^(.*[\\/]brain[\\/][^\\/]+)[\\/]/i.exec(ref)?.[1] ?? null;
}

export function makeAntigravitySource(
  rootDirs = [
    join(vibeopsHome(), ".gemini", "antigravity"),
    join(vibeopsHome(), ".gemini", "antigravity-cli"),
    join(vibeopsHome(), ".gemini", "antigravity-ide")
  ],
  opts: { resolveProject?: (convDir: string) => Promise<string | null> } = {}
): SessionSource {
  return {
    source: "antigravity",
    async listSessionDocs(sinceDays: number): Promise<SessionDoc[]> {
      const cutoff = Date.now() - sinceDays * 24 * 3600 * 1000;
      const byRef = new Map<string, { doc: SessionDoc; mtimeMs: number }>();
      // Lazy: the DB-backed resolver is only loaded when a brain doc exists.
      let resolve: ((d: string) => Promise<string | null>) | undefined;

      for (const rootDir of rootDirs) {
        for (const sub of SUBDIRS) {
          const dir = join(rootDir, sub);
        if (!existsSync(dir)) continue;
        for (const path of walkFiles(dir)) {
          try {
            const st = statSync(path);
            if (st.mtimeMs < cutoff) continue;
            const t = readIndexTail(path);
            if (!t) continue;

            let text = "";
            if (path.endsWith("transcript.jsonl")) {
              text = parseTranscript(t.text);
            } else {
              text = t.text.trim();
            }

            if (!text) continue;
            if (text.length > 200_000) text = text.slice(-200_000);
            const conv = conversationDirOf(path);
            let projectId: string | null | undefined;
            if (conv) {
              resolve ??= opts.resolveProject ?? await (await import("./antigravity-project.js")).loadAntigravityProjectResolver();
              projectId = await resolve(conv);
            }
            keepNewest(byRef, { ref: antigravityKey(rootDir, path), text, hash: t.hash, projectId }, st.mtimeMs);
          } catch (e) {
            console.warn(`antigravity artifact skipped ${path}: ${(e as Error).message}`);
          }
        }
      }
    }
    return [...byRef.values()].map((v) => v.doc);
  },
  };
}
