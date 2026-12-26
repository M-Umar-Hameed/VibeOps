import { apiFetch } from "./client.js";

export type StoragePart = { key: string; label: string; bytes: number };
export type StorageUsage = {
  state: "counting" | "ready";
  parts: StoragePart[];
  freeBytes: number | null;
  totalBytes: number | null;
};
export type StorageCleanup = {
  freed: { leftoversBytes: number; sandboxesBytes: number; chatCopiesBytes: number };
  totalBytes: number;
};

export const storage = {
  usage: () => apiFetch("/system/storage", {}) as Promise<StorageUsage>,
  cleanUp: () => apiFetch("/system/storage/cleanup", { method: "POST" }) as Promise<StorageCleanup>,
};
