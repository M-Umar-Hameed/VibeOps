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

export function forgetLoop(chatId: string): void {
  kept.delete(chatId);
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
