import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { getProjectSettings, listProjects } from "../services/projects.js";
import { getSetting } from "../services/settings.js";

// Default per-project vault lives beside the legacy global vault, keyed by id.
export function defaultProjectVaultPath(projectId: string, homeDir = homedir()): string {
  return join(homeDir, ".vibeops", "vaults", projectId);
}

// Override lives in project_settings key "vault.path"; else the default.
export async function resolveProjectVaultPath(projectId: string, homeDir = homedir()): Promise<string> {
  const s = await getProjectSettings(projectId);
  return s["vault.path"] || defaultProjectVaultPath(projectId, homeDir);
}

// Setting obsidian.vault_projects = JSON {"<top-level legacy vault folder>":"<project key>"}.
// Invalid JSON, non-object, or unknown project keys are ignored (folder stays global).
export async function vaultProjectMap(): Promise<Record<string, string>> {
  let raw: unknown;
  try { raw = JSON.parse((await getSetting("obsidian.vault_projects")) || "{}"); } catch { return {}; }
  if (!raw || typeof raw !== "object") return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) return {};
  const idByKey = new Map((await listProjects()).map((p) => [p.key, p.id]));
  const out: Record<string, string> = {};
  for (const [folder, key] of entries) {
    const pid = typeof key === "string" ? idByKey.get(key) : undefined;
    if (pid) out[folder] = pid;
  }
  return out;
}

// projectId for a legacy vault file: its top-level folder under root, if mapped.
// Root-level files and files outside root stay global (null).
export function vaultFolderProject(map: Record<string, string>, root: string, absPath: string): string | null {
  const parts = relative(root, absPath).split(sep);
  if (parts.length < 2 || parts[0] === "..") return null;
  return Object.prototype.hasOwnProperty.call(map, parts[0]) ? map[parts[0]] : null;
}
