// Notes Claude Code writes in place of a picture's pixels: they are no words of the person.
export const IMAGE_NOTE = /\[Image: (?:original|source:)[^\]]*\]/g;

export type SessionDoc = {
  ref: string; text: string; hash: string; projectId?: string | null;
  // JSONL sources: bytes consumed up to `offset` of a `size`-byte file; persisted after a successful write.
  cursor?: { offset: number; size: number };
  // true: `text` is only the new bytes since the cursor -> insert, never delete.
  append?: boolean;
};
// What one program's pure name function reads from the lines it was given.
export type SessionNameParts = { title: string | null; asked: string | null; startedAt: Date | null; endedAt: Date | null; messageCount: number };
export type SessionNamed = { program: string; title: string | null; asked: string | null; startedAt: Date | null; endedAt: Date | null; messages: number | null; size: number | null };
// messages and size are only known for a file that was read whole.
export const namedFrom = (program: string, p: SessionNameParts, whole: boolean, size: number | null): SessionNamed =>
  ({ program, title: p.title, asked: p.asked, startedAt: p.startedAt, endedAt: p.endedAt, messages: whole ? p.messageCount : null, size });

export const ASKED_MAX = 500;
const toDate = (v: unknown): Date | null => {
  const d = typeof v === "string" || typeof v === "number" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};
// Parses lines, tracking the first and last time (`timeOf` picks it from a parsed line); `each` sees every parsed line.
export function scanLines(lines: string[], timeOf: (d: any) => unknown, each: (d: any) => void): { startedAt: Date | null; endedAt: Date | null } {
  let startedAt: Date | null = null, endedAt: Date | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let d: any;
    try { d = JSON.parse(line); } catch { continue; }
    const t = toDate(timeOf(d));
    if (t) { startedAt ??= t; endedAt = t; }
    each(d);
  }
  return { startedAt, endedAt };
}

export const NAME_SLICE = 50;

export interface SessionSource {
  source: string;
  listSessionDocs(sinceDays: number, cursors?: ReadonlyMap<string, number>): Promise<SessionDoc[]>;
  // Names of the sessions among `refs` whose file this source can find; the others are left out.
  namesFor?(refs: ReadonlySet<string>, sizes?: ReadonlyMap<string, number | null>): Promise<Map<string, SessionNamed>>;
}

// The walks over the transcript folders use synchronous file calls and took seconds in one piece; this lets the server
// answer requests between two folders.
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));
