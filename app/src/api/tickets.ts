import { apiFetch } from "./client.js";
import type { Blocker, Ticket } from "./types.js";
export const tickets = {
  list: (f: { projectId?: string; status?: string } = {}) =>
    apiFetch("/tickets", { query: { ...f, bodyPreview: "1" } }) as Promise<Ticket[]>,
  search: (q: string, projectId?: string) =>
    apiFetch("/search", { query: { q, projectId } }) as Promise<{ tickets: Ticket[]; truncated: boolean }>,
  get: (id: string) => apiFetch(`/tickets/${id}`, {}) as Promise<Ticket>,
  create: (input: { projectId: string; title: string; body?: string; priority?: string; assigneeId?: string; requiresVerification?: boolean }) =>
    apiFetch("/tickets", { method: "POST", body: input }) as Promise<Ticket>,
  update: (id: string, expectedVersion: number, patch: Record<string, unknown>) =>
    apiFetch(`/tickets/${id}`, { method: "PATCH", body: { expectedVersion, ...patch } }) as Promise<Ticket>,
  addBlocker: (id: string, blockedById: string) =>
    apiFetch(`/tickets/${id}/blocked-by`, { method: "POST", body: { blockedById } }) as Promise<Blocker[]>,
  removeBlocker: (id: string, blockedById: string) =>
    apiFetch(`/tickets/${id}/blocked-by`, { method: "DELETE", body: { blockedById } }) as Promise<Blocker[]>,
};
