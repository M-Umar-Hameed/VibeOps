import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { binBasename } from "./doctor.js";
import { agyPatterns, denyPatterns } from "./risk.js";

export const ALLOW_COMMAND_ENV = "VIBEOPS_ALLOW_COMMAND";
const fwd = (p: string) => p.replace(/\\/g, "/");
const nodeExe = () => process.execPath.replace(/^\\\\\?\\/, "");
function hookArgv(base: string): string[] {
  const mjs = fileURLToPath(new URL(`./${base}.mjs`, import.meta.url));
  return existsSync(mjs) ? [mjs]
    : ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, fileURLToPath(new URL(`./${base}.ts`, import.meta.url))];
}
const quoted = (base: string) => [nodeExe(), ...hookArgv(base)].map((a) => `"${fwd(a)}"`).join(" ");
// Packaged: firewall-hook.mjs sits next to server.mjs (scripts/build-server.mjs). Source: run the .ts under the tsx loader (risk.ts imports ./firewall.js, which Node type stripping cannot resolve).
// `|| exit 2`: a hook that cannot start blocks the call.
export function firewallHookCommand(): string { return quoted("firewall-hook") + " || exit 2"; }

function toShortPath(p: string): string {
  if (process.platform !== "win32" || !p.includes(" ")) return fwd(p);
  try {
    const clean = p.replace(/^\\\\\?\\/, "");
    const res = spawnSync("cmd.exe", ["/c", `for %I in ("${clean}") do @echo %~sI`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
    const out = res.stdout ? res.stdout.trim() : "";
    if (out && existsSync(out)) return fwd(out);
  } catch {}
  return `"${fwd(p)}"`;
}

// agy runs this via Go exec.Command("cmd", "/c", command), which escapes double quotes as \",
// breaking cmd.exe argument parsing. Use 8.3 short paths without quotes on win32.
export function agyFirewallHookCommand(): string {
  if (process.platform === "win32") {
    const args = [toShortPath(nodeExe()), ...hookArgv("agy-firewall-hook").map((a) => a.startsWith("file:") || a.startsWith("-") ? a : toShortPath(a))];
    return args.join(" ");
  }
  return quoted("agy-firewall-hook");
}
export const firewallHooks = () => ({ PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: firewallHookCommand(), timeout: 10 }] }] });

export const DEFAULT_ALLOWED_COMMANDS = ["npm test", "npm run", "npx vitest", "npx tsc", "git status", "git diff", "git log", "git show", "git rm"];

// forge.allowedCommands (JSON string array) wins; unset or malformed falls back.
export function resolveAllowedCommands(setting: string | null, fallback = DEFAULT_ALLOWED_COMMANDS): string[] {
  if (setting === null) return fallback;
  try {
    const parsed: unknown = JSON.parse(setting);
    if (Array.isArray(parsed) && parsed.every((c) => typeof c === "string")) return parsed;
  } catch { /* fall through */ }
  return fallback;
}

// Claude runs shell commands through Bash or PowerShell depending on the platform.
export function allowRules(allowed: string[]): string[] {
  return allowed.flatMap((c) => ["Bash", "PowerShell"].flatMap((t) => [`${t}(${c})`, `${t}(${c} *)`]));
}

// git's --output writes a file anywhere; deny beats allow.
export const DENY_RULES = ["Bash(git *--output*)", "PowerShell(git *--output*)"];

// Per-program write wall added at launch, whatever relay.json says. claude: the
// prompt moves to stdin (a prompt file outside the folder would be refused) and
// --restricted confines its file tools to the working folder, edit rights only
// when write is true (the work stage); shell commands pass through the PreToolUse
// firewall hook and only allow-listed commands run; claude also gets the firewall
// hook and deny list when the wall is off (denyOnlyCmd); plan/work/review agents can also read the attachments folder (operator evidence, chat attachments). codex: its own OS sandbox (workspace-write), wall on or off; the forge firewall is not wired for codex. Other programs are not walled here.
export function wallCmd(cmd: string[], allowed: string[], write = false, addDirs: string[] = [], lifted: readonly string[] = []): string[] {
  const bin = binBasename(cmd[0]).toLowerCase();
  if (bin === "claude") {
    if (cmd.includes("--restricted")) return cmd;
    const kept = cmd.filter((p) => p !== "{prompt}" && p !== "{promptFile}");
    const print = kept.includes("-p") || kept.includes("--print") ? [] : ["-p"];
    return [...kept, ...print, "--restricted",
      ...(write ? ["--permission-mode", "acceptEdits"] : []),
      "--permission-prompts", "none",
      "--tools", "Read,Edit,Write,Glob,Grep,Bash,PowerShell",
      "--settings", JSON.stringify({ permissions: { allow: [...allowRules(allowed), "mcp__vibeops"], deny: [...DENY_RULES, ...denyPatterns(lifted)] }, hooks: firewallHooks() }),
      ...addDirs.flatMap((d) => ["--add-dir", d])];
  }
  if (bin === "codex") return codexConfineCmd(cmd);
  return cmd;
}

// codex: forge firewall not wired (Codex hook/.rules format not confirmed from docs); confinement is codex's own OS sandbox, wall on or off.
// ponytail: approval flag not added; placement on `codex exec` unverified (codex exec --help could not run). Add --ask-for-approval never once verified.
export function codexConfineCmd(cmd: string[]): string[] {
  if (binBasename(cmd[0]).toLowerCase() !== "codex") return cmd;
  const i = cmd.indexOf("exec");
  if (i === -1 || cmd.some((p) => p === "-s" || p.startsWith("--sandbox") || p === "--dangerously-bypass-approvals-and-sandbox")) return cmd;
  return [...cmd.slice(0, i + 1), "--sandbox", "workspace-write", ...cmd.slice(i + 1)];
}

// Files with secrets: a chat sends what an agent reads to the provider and keeps it.
export const SECRET_FILE_RULES = [".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*", ".npmrc", ".netrc", "*credentials*.json",
  "id_ecdsa*", ".git-credentials", ".pypirc", "*.ppk", "*.jks", "*.keystore", "secrets.json", "secrets.y*ml", "secrets.toml"]
  .map((f) => `Read(**/${f})`);
const CHAT_COMMANDS = ["git status", "git diff", "git log", "git show"];
// A template with its own permission or sandbox flags cannot be held to reading.
const OWN_FLAGS = /^(-s$|-c$|--config|--sandbox|--dangerously-|--allow-dangerously-|--full-auto|--yolo|--add-dir|--permission-|--settings|--restricted|--tools|--allowed-?[tT]ools)/;

// The argv of a chat turn inside a project's folder, or null: only claude and codex have a read-only mode, every other lane stays out.
export function readOnlyCmd(cmd: string[]): string[] | null {
  const bin = binBasename(cmd[0] ?? "").toLowerCase();
  // codex may say read-only itself; it is set below either way.
  if (bin === "codex") cmd = cmd.filter((p, i) => p !== "--sandbox=read-only" && !(["-s", "--sandbox"].includes(p) && cmd[i + 1] === "read-only") && !(p === "read-only" && ["-s", "--sandbox"].includes(cmd[i - 1])));
  if (cmd.some((p) => OWN_FLAGS.test(p))) return null;
  if (bin === "codex") {
    const i = cmd.indexOf("exec");
    return i === -1 ? null : [...cmd.slice(0, i + 1), "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", ...cmd.slice(i + 1)];
  }
  if (bin !== "claude") return null;
  const kept = cmd.filter((p) => p !== "{prompt}" && p !== "{promptFile}");
  const print = kept.includes("-p") || kept.includes("--print") ? [] : ["-p"];
  // --restricted also ignores the settings and hooks the project's folder brings.
  return [...kept, ...print, "--restricted", "--permission-prompts", "none", "--no-session-persistence",
    "--tools", "Read,Glob,Grep,Bash,PowerShell",
    "--settings", JSON.stringify({
      permissions: { allow: [...allowRules(CHAT_COMMANDS), "mcp__vibeops"], deny: [...DENY_RULES, "Bash(git *--no-index*)", "PowerShell(git *--no-index*)", ...SECRET_FILE_RULES, ...denyPatterns()] },
      hooks: firewallHooks(),
    })];
}

export function denyOnlyCmd(cmd: string[], lifted: readonly string[] = []): string[] {
  if (binBasename(cmd[0]).toLowerCase() === "codex") return codexConfineCmd(cmd);
  if (binBasename(cmd[0]).toLowerCase() !== "claude" || cmd.includes("--settings")) return cmd;
  return [...cmd, "--settings", JSON.stringify({ permissions: { deny: [...DENY_RULES, ...denyPatterns(lifted)] }, hooks: firewallHooks() })];
}

export function agyDenyCmd(cmd: string[], lifted: readonly string[] = []): string[] {
  if (binBasename(cmd[0]).toLowerCase() !== "agy" || cmd.includes("--settings")) return cmd;
  return [...cmd, "--settings", JSON.stringify({ permissions: { deny: agyPatterns(lifted) } })];
}

const SHELL_CONTROL = /&&|\|\||;|\||>|<|`|\$\(/;
const warnedChecks = new Set<string>();

// forge.allowedCommands.<projectId> wins over forge.allowedCommands, then the default.
// Work lanes (write) may also run the project's single-command checks.
export async function loadWall(projectId?: string, write = false, workdir = ""): Promise<{ on: boolean; allowed: string[] }> {
  try {
    const { getSetting } = await import("../services/settings.js");
    const global = resolveAllowedCommands(await getSetting("forge.allowedCommands"));
    const allowed = projectId ? resolveAllowedCommands(await getSetting(`forge.allowedCommands.${projectId}`), global) : global;
    const on = (await getSetting("forge.agentWall")) !== "false";
    if (!write) return { on, allowed };
    const { resolveChecks } = await import("../forge/checks.js");
    const checks = resolveChecks(projectId ? await getSetting(`forge.checks.${projectId}`) : null, workdir, await getSetting("forge.checks"));
    const checkCmds = checks.map((c) => typeof c === "string" ? c : c.cmd);
    const simple = checkCmds.filter((c) => {
      if (!SHELL_CONTROL.test(c)) return true;
      if (!warnedChecks.has(c)) { warnedChecks.add(c); console.warn(`forge: wall skips compound check (use a single command): ${c}`); }
      return false;
    });
    return { on, allowed: [...new Set([...allowed, ...simple])] };
  } catch {
    return { on: true, allowed: DEFAULT_ALLOWED_COMMANDS };
  }
}
