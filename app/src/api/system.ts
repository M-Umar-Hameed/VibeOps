import { apiFetch } from "./client.js";

export type SystemStatus = {
  db: string;
  embedder: string;
  partsLeft: number;
  search?: "ready" | "loading" | "failed";
  searchError?: string;
  watcher: { status: string; indexed: number };
  activeRuns: number;
  uptimeMs: number;
};

export type SystemMetrics = {
  uptimeMs: number; // server process uptime
  cpuLoad: number; // percentage
  memoryUsed: number; // percentage
};

export type SystemLog = {
  at: string;
  level: string;
  message: string;
};

export const system = {
  getMetrics: () => apiFetch("/system/metrics", {}) as Promise<SystemMetrics>,
  getLogs: () => apiFetch("/system/logs", {}) as Promise<SystemLog[]>,
  getStatus: () => apiFetch("/system/status", {}) as Promise<SystemStatus>,
};
