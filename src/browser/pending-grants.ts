// Ledger of the MCP browser tool calls of a chat turn, so a CLI-lane turn (which
// reaches these tools through its own MCP client, invisible to the server) can
// surface the same trace the SDK lane builds inline. Keyed by the chat session.
// In memory only; entries older than TTL are dropped on read.
export type BrowserCall = {
  name: string;
  summary: string;
  grantOrigin?: string;
  at: number;
  sessionId: string;
};
const TTL_MS = 30 * 60 * 1000;
const calls: BrowserCall[] = [];

// No session: the call was made outside a chat, nothing shows it.
export function recordBrowserCall(
  sessionId: string | undefined,
  entry: { name: string; summary: string; grantOrigin?: string },
  now = Date.now(),
): void {
  if (sessionId) calls.push({ ...entry, at: now, sessionId });
}

// Returns and removes the session's calls, in call order.
export function drainBrowserCalls(sessionId: string, now = Date.now()): BrowserCall[] {
  const keep: BrowserCall[] = [];
  const out: BrowserCall[] = [];
  for (const c of calls) {
    if (now - c.at > TTL_MS) continue;
    if (c.sessionId === sessionId) out.push(c); else keep.push(c);
  }
  calls.length = 0;
  calls.push(...keep);
  return out;
}
