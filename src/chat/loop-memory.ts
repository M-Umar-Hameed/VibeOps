// What the own loop worked out in a turn (calls and results), kept per chat in memory
// so the next turn goes on from it. Lost on restart on purpose.
export type LoopMessage = { role: string; content: any; tool_calls?: any[]; tool_call_id?: string };

export type LoopEntry = {
  answerId: string;
  agent: string | null | undefined;
  model: string;
  project: string | null;
  group: "read" | "work";
  system: string;
  memBlock: string; // the last one that was sent
  skillBlock: string;
  projInstr: string;
  context?: number;
  messages: LoopMessage[];
};

export const MAX_CHATS = 20;
export const MAX_CHARS = 2_000_000;

const kept = new Map<string, LoopEntry>();

// The memory lines a chat's program session has been given, keyed by the session (or "loop" for the own loop).
type Seen = { key: string; rules: Set<string>; other: Set<string> };
const seen = new Map<string, Seen>();
const ITEM = "- [";
const STILL_HOLDS = "(what you were given earlier in this chat still holds)";

const SECTION = /^([A-Za-z ]+):$/;
// The lines of each section of a memory block; "" holds the lines before any header (the head line among them).
function sectionsOf(memory: string): Map<string, string[]> {
  const secs = new Map<string, string[]>([["", []]]);
  let cur = "";
  for (const line of memory.split("\n")) {
    const h = SECTION.exec(line);
    if (h) {
      cur = h[1];
      if (!secs.has(cur)) secs.set(cur, []);
    } else secs.get(cur)!.push(line);
  }
  return secs;
}
const items = (lines: string[] = []) => lines.filter((l) => l.startsWith(ITEM));

export function memoryLines(memory: string): number {
  return items(memory.split("\n")).length;
}

export type InForce = Pick<ReadonlySet<string>, "has">;

// The part of a memory block the session has not been given yet. Without a session that holds the earlier lines, the whole block.
// inForce: the rules that hold now, whether they fire for this message or not.
export function onceMemory(chatId: string, key: string | undefined, memory: string, inForce: InForce): { text: string; count: number } {
  const known = key !== undefined ? seen.get(chatId) : undefined;
  if (!known || known.key !== key) return { text: memory, count: memoryLines(memory) };
  const secs = sectionsOf(memory);
  // Only rules are named when they go: decisions and knowledge come from a search per message, so a missing one says nothing.
  const gone = [...known.rules].filter((r) => !inForce.has(r) && !items(secs.get("Rules")).includes(r));
  const out: string[] = [];
  for (const [name, lines] of secs) {
    const had = name === "Rules" ? known.rules : known.other;
    const fresh = lines.filter((l) => (l.startsWith(ITEM) ? !had.has(l) : name === "Rules" && l !== ""));
    if (!items(fresh).length) continue;
    if (name) out.push(`${name}:`);
    out.push(...fresh);
  }
  const sent = memoryLines(out.join("\n"));
  if (!gone.length && !sent) return { text: "", count: 0 };
  const [first] = memory.split("\n");
  const head = first.startsWith(ITEM) ? [] : [first + (sent < memoryLines(memory) ? ` ${STILL_HOLDS}` : "")];
  const named = gone.length ? ["No longer valid:", ...gone] : [];
  return { text: [...head, ...named, ...out].join("\n"), count: sent + gone.length };
}

// After a turn gave memory to a session: the session holds the lines of this block and those it held before, when it is the same one.
export function keepMemory(chatId: string, key: string, memory: string, same: boolean, inForce: InForce): void {
  const before = same ? seen.get(chatId) : undefined;
  const prior = before?.key === key ? before : undefined;
  const secs = sectionsOf(memory);
  const other = [...secs].filter(([name]) => name !== "Rules").flatMap(([, lines]) => items(lines));
  seen.delete(chatId);
  seen.set(chatId, {
    key,
    rules: new Set([...[...(prior?.rules ?? [])].filter((r) => inForce.has(r)), ...items(secs.get("Rules"))]),
    other: new Set([...(prior?.other ?? []), ...other]),
  });
  while (seen.size > MAX_CHATS) seen.delete(seen.keys().next().value!);
}

export function forgetLoop(chatId: string): void {
  kept.delete(chatId);
  seen.delete(chatId);
}

export function recallLoop(chatId: string): LoopEntry | undefined {
  return kept.get(chatId);
}

export function keepLoop(chatId: string, entry: LoopEntry): void {
  kept.delete(chatId);
  if (entry.system.length + JSON.stringify(entry.messages).length > MAX_CHARS) return;
  kept.set(chatId, entry);
  while (kept.size > MAX_CHATS) kept.delete(kept.keys().next().value!);
}

// Cut after the last complete pair of call and results: a call without all its results is not valid to send again.
export function completePairs(msgs: LoopMessage[]): LoopMessage[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "tool") continue;
    if (m.role !== "assistant" || !m.tool_calls?.length) return msgs;
    const answered = new Set(msgs.slice(i + 1).map((t) => t.tool_call_id));
    return m.tool_calls.every((c) => answered.has(c.id)) ? msgs : msgs.slice(0, i);
  }
  return msgs;
}
