import { apiFetch } from "./client.js";

export type SystemStatus = {
  db: string;
  embedder: string;
  watcher: { status: string; indexed: number };
  activeRuns: number;
  uptimeMs: number;
};

export type SystemMetrics = {
  uptimeMs: number; // server process uptime
  cpuLoad: number; // percentage
  memoryUsed: number; // percentage
  ioWait?: number; // removed server-side; delete with ticket 1d09afe2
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
