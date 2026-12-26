import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileHash } from "../../services/knowledge.js";
import { breathe, NAME_SLICE, namedFrom, ASKED_MAX, type SessionSource, type SessionDoc, type SessionNameParts, type SessionNamed } from "./source.js";

// Name of a claude-mem entry: the title its observation row has; the table holds no request text, so asked stays null.
export function claudeMemName(row: { title?: string | null; at?: number | null }): SessionNameParts {
  const at = row.at ? new Date(row.at) : null;
  return { title: row.title?.trim() || null, asked: null, startedAt: at, endedAt: at, messageCount: 0 };
}

export function makeClaudeMemSource(
  dbPath = join(homedir(), ".claude-mem", "claude-mem.db"),
): SessionSource {
  return {
    source: "claude-mem",
    async namesFor(refs) {
      const out = new Map<string, SessionNamed>();
      const ids = [...refs].filter((r) => r.startsWith("claude-mem#"));
      if (!ids.length || !existsSync(dbPath)) return out;
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
      let db;
      try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { return out; }
      try {
        const cols = new Set((db.prepare("pragma table_info(observations)").all() as { name: string }[]).map((c) => c.name));
        const pick = (c: string) => (cols.has(c) ? c : `null as ${c}`);
        let n = 0;
        for (const ref of ids) {
          if (++n % NAME_SLICE === 0) await breathe();
          const o = db.prepare(`select ${pick("title")}, ${pick("created_at_epoch")} as at from observations where id = ?`).get(Number(ref.slice(11))) as
            { title: string | null; at: number | null } | undefined;
          if (!o) continue;
          out.set(ref, namedFrom("claude-mem", claudeMemName(o), false, null));
        }
      } catch (e) {
        console.warn(`claude-mem names failed: ${(e as Error).message}`);
      } finally {
        db.close();
      }
      return out;
    },
    async listSessionDocs(sinceDays: number): Promise<SessionDoc[]> {
      if (!existsSync(dbPath)) return [];
      // getBuiltinModule bypasses vite-node's transform, which fails to resolve node:sqlite imports
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
      } catch (e) {
        console.warn(`claude-mem db unreadable, skipping: ${(e as Error).message}`);
        return [];
      }
      try {
        const cutoff = Date.now() - sinceDays * 24 * 3600 * 1000;
        const rows = db.prepare(
          "select id, title, narrative, facts, concepts, project from observations where created_at_epoch >= ? order by id",
        ).all(cutoff) as { id: number; title: string | null; narrative: string | null; facts: string | null; concepts: string | null; project: string | null }[];
        return rows.map((r) => {
          const text = [r.project && `project: ${r.project}`, r.title, r.narrative, r.facts, r.concepts]
            .filter(Boolean).join("\n");
          return { ref: `claude-mem#${r.id}`, text, hash: fileHash(text) };
        });
      } catch (e) {
        console.warn(`claude-mem query failed, skipping: ${(e as Error).message}`);
        return [];
      } finally {
        db.close();
      }
    },
  };
}
