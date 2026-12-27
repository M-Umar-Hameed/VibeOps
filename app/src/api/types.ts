export type Blocker = { id: string; title: string; status: string };
export type Ticket = {
  id: string; projectId: string; title: string; body: string;
  status: "open" | "planned" | "in_progress" | "review" | "closed"; priority: "low" | "normal" | "high" | "urgent" | "critical";
  assigneeId: string | null; requiresVerification: boolean; version: number; createdAt: string; updatedAt: string;
  activeRun?: { stage: string; agent?: string };
  blockedBy?: Blocker[];
  waitingStart?: boolean;
};
export type Comment = { id: string; ticketId: string; authorId: string; body: string; createdAt: string; kind?: string };
export type Event = {
  id: string; actorId: string; ticketId: string | null; noteId: string | null;
  action: string; changes: Record<string, { from: unknown; to: unknown }> | null; at: string;
};
export type Project = { id: string; key: string; name: string; createdAt: string; repoPath?: string | null; repoKey?: string | null; isGit?: boolean; folderMissing?: boolean; lastUsed?: string };
export type Actor = { id: string; name: string; kind: string; role: string; revoked?: boolean };
export type Note = {
  id: string; actorId: string; body: string; title: string | null; scope: string; refId: string | null;
  kind?: string; status?: string; replaces?: string;
  indexed: boolean; version: number; deletedAt: string | null; createdAt: string;
};
export type Hit = { content: string; sourceKind: string; sourceRef: string; score: number; citation: string; createdAt?: string; exact?: boolean };
