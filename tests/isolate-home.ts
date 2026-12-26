import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve, sep } from "node:path";

// Every test process runs against a throwaway HOME/USERPROFILE so nothing reads
// the real ~/.claude credentials (captureMemory then started the real Claude CLI
// on haiku after forge runs) or the real ~/.vibeops/relay.json. A test that sets
// its own HOME later in its file still wins. Loaded by globalSetup (so spawned
// workers inherit it) and again as a setupFile in every worker.
function isolateHome(): void {
  const norm = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  const real = norm(userInfo().homedir);
  const isReal = (v: string | undefined) => !v || norm(v) === real;
  if (isReal(process.env.HOME) || isReal(process.env.USERPROFILE)) {
    // Not under os.tmpdir(): the relay firewall allows writes under temp, so a
    // home there makes ~/.ssh and ~/.bashrc writes look harmless to its tests.
    const root = join(userInfo().homedir, ".cache", "vibeops-test-homes");
    mkdirSync(root, { recursive: true });
    const home = mkdtempSync(join(root, "home-"));
    // Without it PowerShell writes Microsoft/Windows/PowerShell/ModuleAnalysisCache into the working folder.
    mkdirSync(join(home, "AppData", "Local"), { recursive: true });
    // The embedding model weights are a public download cache; link it rather
    // than download ~25 MB into every throwaway home.
    const models = join(userInfo().homedir, ".vibeops", "models");
    if (existsSync(models)) {
      mkdirSync(join(home, ".vibeops"));
      try { symlinkSync(models, join(home, ".vibeops", "models"), "junction"); } catch { /* download instead */ }
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  }
  const home = process.env.HOME!;
  // A VIBEOPS_HOME set for the whole user account is the running app's home: the embedded lane opened its database.
  const throwaway = [tmpdir(), join(userInfo().homedir, ".cache", "vibeops-test-homes")].map((d) => norm(d) + sep);
  const own = process.env.VIBEOPS_HOME;
  if (!own || !throwaway.some((d) => norm(own).startsWith(d))) process.env.VIBEOPS_HOME = home;
  const relay = process.env.VIBEOPS_RELAY_CONFIG;
  if (!relay || norm(relay).startsWith(real + sep)) {
    process.env.VIBEOPS_RELAY_CONFIG = join(home, ".vibeops", "relay.json");
  }
  process.env.MEMORY_EXTRACTOR_URL ??= "http://127.0.0.1:9";
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  // An inherited VIBEOPS_MIGRATIONS_DIR points at the running app's drizzle/, missing this checkout's migrations.
  delete process.env.VIBEOPS_MIGRATIONS_DIR;
  // The default embedder starts a model of its own and downloads it.
  process.env.EMBED_PROVIDER ??= "fake";
}

isolateHome();
