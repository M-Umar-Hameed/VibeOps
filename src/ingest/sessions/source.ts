export type SessionDoc = {
  ref: string; text: string; hash: string; projectId?: string | null;
  // JSONL sources: bytes consumed up to `offset` of a `size`-byte file; persisted after a successful write.
  cursor?: { offset: number; size: number };
  // true: `text` is only the new bytes since the cursor -> insert, never delete.
  append?: boolean;
};
export interface SessionSource {
  source: string;
  listSessionDocs(sinceDays: number, cursors?: ReadonlyMap<string, number>): Promise<SessionDoc[]>;
}

// The walks over the transcript folders use synchronous file calls and took seconds in one piece; this lets the server
// answer requests between two folders.
export const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));
