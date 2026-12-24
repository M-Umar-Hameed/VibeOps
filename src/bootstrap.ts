import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { vibeopsHome } from "./runtime/home.js";
import { db } from "./db/client.js";
import { actors } from "./db/schema.js";
import { createActor } from "./services/actors.js";
import { deleteSetting } from "./services/settings.js";
import { DEFAULT_PORT, OLD_PORT } from "./runtime/port.js";

// First-run self-setup for the embedded database. Idempotent: any existing
// actor means the system is already initialized.
export async function runBootstrap(
  port: number, dir = join(vibeopsHome(), ".vibeops"), home = homedir(),
): Promise<{ bootstrapped: boolean }> {
  // Owner-only permissions (like ~/.ssh). Effective on POSIX; on Windows the
  // file inherits the user-profile ACL, which is already user-scoped. Must
  // happen before any other mkdir under `dir`, or a later recursive mkdir
  // without `mode` would create `dir` first and make this a no-op.
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // The default vault (human markdown, auto-indexed). The one that is read lies in the user folder, also when
  // VIBEOPS_HOME is elsewhere (defaultVaultPath in ingest/watch.ts). An existing folder is never touched.
  try {
    const vaultDir = join(home, ".vibeops", "vault");
    if (!existsSync(vaultDir)) {
      mkdirSync(vaultDir, { recursive: true });
      writeFileSync(join(vaultDir, "README.md"),
        "# VibeOps Vault\n\nDrop markdown files here — VibeOps indexes them into knowledge search automatically.\n" +
        "Open this folder as an Obsidian vault if you use Obsidian; any editor works.\n");
    }
  } catch (e) {
    console.warn(`could not prepare default vault: ${(e as Error).message}`);
  }

  // Advisory-only migration (was T61): every sample in the old evo A/B state was
  // recorded under a broken outcome definition and nothing reads the key anymore.
  // Clear it on every boot so no stale state lingers. Runs before the early return.
  await deleteSetting("prompts.selfImprove.state");

  // The hooks and scripts read this file; older versions wrote the old port into it.
  const credsPath = join(dir, "credentials.json");
  if (port === DEFAULT_PORT && existsSync(credsPath)) {
    try {
      const creds = JSON.parse(readFileSync(credsPath, "utf-8"));
      if (creds.baseUrl === `http://localhost:${OLD_PORT}`) {
        writeFileSync(credsPath, JSON.stringify({ ...creds, baseUrl: `http://localhost:${DEFAULT_PORT}` }, null, 2));
      }
    } catch (e) {
      console.warn(`could not update credentials file: ${(e as Error).message}`);
    }
  }

  const [existing] = await db.select({ id: actors.id }).from(actors).limit(1);
  if (existing) return { bootstrapped: false };

  // Never clobber an existing owner credential, even when the actors table is
  // empty (DB reset/restore, or a throwaway test DB). Overwriting destroys the
  // key the desktop app / extension / scripts already hold.
  if (existsSync(credsPath)) return { bootstrapped: false };

  const { apiKey } = await createActor({ name: "owner", kind: "human", role: "admin" });
  const creds = { baseUrl: `http://localhost:${port}`, apiKey };
  try {
    // Owner-only permissions (like ~/.ssh). Effective on POSIX; on Windows the
    // file inherits the user-profile ACL, which is already user-scoped.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(credsPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
    chmodSync(credsPath, 0o600); // mode option only applies on creation; tighten pre-existing files too
  } catch (e) {
    console.warn(`could not write credentials file: ${(e as Error).message}`);
    console.log(`api key (copy now, shown once): ${apiKey}`);
  }
  return { bootstrapped: true };
}
