import { apiFetch } from "./client.js";
import type { Project } from "./types.js";
export const projects = {
  list: () => apiFetch("/projects", {}) as Promise<Project[]>,
  create: (input: { name: string; key?: string; repoPath?: string }) =>
    apiFetch("/projects", { method: "POST", body: input }) as Promise<Project>,
};
