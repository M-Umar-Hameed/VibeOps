import { copyFileSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runAgent } from "../src/relay/invoke.js";
import { wallCmd, denyOnlyCmd, agyDenyCmd, allowRules, resolveAllowedCommands, DEFAULT_ALLOWED_COMMANDS, DENY_RULES, loadWall, firewallHooks, codexConfineCmd } from "../src/relay/wall.js";
import { workRoleRefusal } from "../src/relay/doctor.js";
import { agyPatterns, denyPatterns } from "../src/relay/risk.js";
import { withSettings } from "./helpers/settings.js";

const SETTINGS = JSON.stringify({ permissions: { allow: [...allowRules(["npm test"]), "mcp__vibeops"], deny: [...DENY_RULES, ...denyPatterns([])] }, hooks: firewallHooks() });
const CLAUDE_FLAGS = ["--restricted", "--permission-prompts", "none",
  "--tools", "Read,Edit,Write,Glob,Grep,Bash,PowerShell", "--settings", SETTINGS];

test("claude: drops the prompt-file placeholder and appends the wall", () => {
  expect(wallCmd(["claude", "--model", "Opus", "-p", "{promptFile}"], ["npm test"]))
    .toEqual(["claude", "--model", "Opus", "-p", ...CLAUDE_FLAGS]);
});

test("claude: drops an inline prompt placeholder too, and works on a full .exe path", () => {
  expect(wallCmd(["C:\\x\\claude.exe", "-p", "{prompt}"], ["npm test"]))
    .toEqual(["C:\\x\\claude.exe", "-p", ...CLAUDE_FLAGS]);
});

test("claude: adds -p when the cmd has no print flag", () => {
  expect(wallCmd(["claude", "--model", "Opus"], ["npm test"]))
    .toEqual(["claude", "--model", "Opus", "-p", ...CLAUDE_FLAGS]);
});

test("claude: an already-walled cmd is left unchanged", () => {
  const walled = ["claude", "-p", "--restricted"];
  expect(wallCmd(walled, ["npm test"])).toEqual(walled);
});

test("claude: keeps --print and does not add -p", () => {
  expect(wallCmd(["claude", "--print", "{promptFile}"], ["npm test"]))
    .toEqual(["claude", "--print", ...CLAUDE_FLAGS]);
});

test("claude: detected through a .cmd shim name and mixed case", () => {
  expect(wallCmd(["claude.cmd", "-p"], ["npm test"])).toEqual(["claude.cmd", "-p", ...CLAUDE_FLAGS]);
  expect(wallCmd(["C:\\x\\CLAUDE.EXE", "-p"], ["npm test"])).toEqual(["C:\\x\\CLAUDE.EXE", "-p", ...CLAUDE_FLAGS]);
});

test("codex: inserts the workspace-write sandbox after exec unless one is set", () => {
  expect(wallCmd(["codex", "exec", "-C", "{workdir}", "{prompt}"], []))
    .toEqual(["codex", "exec", "--sandbox", "workspace-write", "-C", "{workdir}", "{prompt}"]);
  const own = ["codex", "exec", "--sandbox", "read-only", "{prompt}"];
  expect(wallCmd(own, [])).toEqual(own);
});

test("other programs are unchanged", () => {
  const agy = ["agy", "--model", "{model}", "--dangerously-skip-permissions"];
  expect(wallCmd(agy, ["npm test"])).toEqual(agy);
  const node = [process.execPath, "agent.mjs", "{prompt}"];
  expect(wallCmd(node, ["npm test"])).toEqual(node);
});

test("allowRules gives exact and with-arguments rules for Bash and PowerShell", () => {
  expect(allowRules(["npm test"])).toEqual(["Bash(npm test)", "Bash(npm test *)", "PowerShell(npm test)", "PowerShell(npm test *)"]);
});

test("resolveAllowedCommands: valid array wins, malformed or unset falls back to the default", () => {
  expect(resolveAllowedCommands('["make"]')).toEqual(["make"]);
  expect(resolveAllowedCommands("not json")).toEqual(DEFAULT_ALLOWED_COMMANDS);
  expect(resolveAllowedCommands('{"a":1}')).toEqual(DEFAULT_ALLOWED_COMMANDS);
  expect(resolveAllowedCommands(null)).toEqual(DEFAULT_ALLOWED_COMMANDS);
  expect(resolveAllowedCommands(null, ["x"])).toEqual(["x"]);
  expect(resolveAllowedCommands("bad", ["x"])).toEqual(["x"]);
  expect(resolveAllowedCommands('["ffmpeg"]', ["x"])).toEqual(["ffmpeg"]);
});

test("claude: edit rights only when write is true", () => {
  expect(wallCmd(["claude", "-p"], ["npm test"], true).slice(0, 5))
    .toEqual(["claude", "-p", "--restricted", "--permission-mode", "acceptEdits"]);
  expect(wallCmd(["claude", "-p"], ["npm test"])).not.toContain("acceptEdits");
  // the worker gets no VibeOps tools (ticket c083e072)
  expect(denyOf(wallCmd(["claude", "-p"], ["npm test"], true)).allow).not.toContain("mcp__vibeops");
  expect(wallCmd(["claude", "-p"], ["npm test"], true)).toContain("--strict-mcp-config");
  expect(wallCmd(["claude", "-p"], ["npm test"], false)).not.toContain("--strict-mcp-config");
  expect(denyOf(wallCmd(["claude", "-p"], ["npm test"], false)).allow).toContain("mcp__vibeops");
});

test("codex: an existing -s, --sandbox= or bypass flag is left alone", () => {
  for (const own of [
    ["codex", "exec", "-s", "read-only", "{prompt}"],
    ["codex", "exec", "--sandbox=read-only", "{prompt}"],
    ["codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "{prompt}"],
  ]) expect(wallCmd(own, [])).toEqual(own);
});

test("loadWall reads forge.agentWall and forge.allowedCommands", async () => {
  await withSettings({ "forge.agentWall": "false", "forge.allowedCommands": '["make test"]' }, async () => {
    expect(await loadWall()).toEqual({ on: false, allowed: ["make test"] });
  });
});

test("loadWall per project", async () => {
  await withSettings({
    "forge.allowedCommands": '["make test"]',
    "forge.allowedCommands.p1": '["ffmpeg","ffprobe","node","npx playwright"]',
    "forge.allowedCommands.p3": "not json",
  }, async () => {
    expect(await loadWall("p1")).toEqual({ on: true, allowed: ["ffmpeg", "ffprobe", "node", "npx playwright"] });
    expect(await loadWall("p2")).toEqual({ on: true, allowed: ["make test"] });
    expect(await loadWall("p3")).toEqual({ on: true, allowed: ["make test"] });
  });
  await withSettings({ "forge.allowedCommands.p1": '["ffmpeg"]' }, async () => {
    expect(await loadWall("p2")).toEqual({ on: true, allowed: DEFAULT_ALLOWED_COMMANDS });
  });
});

// A node binary named claude, so wallCmd treats the fake agent as claude.
function fakeClaude(): { bin: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const bin = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  try { linkSync(process.execPath, bin); } catch { copyFileSync(process.execPath, bin); }
  return { bin, dir };
}
const FIXTURE = join(process.cwd(), "tests", "fixtures", "fake-agent.mjs");

test("runAgent: declared file delivery on a walled claude cmd sends the prompt on stdin", async () => {
  const { bin, dir } = fakeClaude();
  process.env.FAKE_MODE = "echo-stdin";
  try {
    await withSettings({ "forge.agentWall": "true" }, async () => {
      const res = await runAgent(
        { cmd: [bin, FIXTURE, "{promptFile}", "-p"], roles: ["plan"], promptDelivery: "file", timeoutMs: 20_000 },
        "wall-prompt", process.cwd(),
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("STDIN:wall-prompt");
    });
  } finally {
    delete process.env.FAKE_MODE;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* exe may still be locked on Windows */ }
  }
});

test("runAgent: declared file delivery with the wall off still passes the prompt file", async () => {
  const { bin, dir } = fakeClaude();
  process.env.FAKE_MODE = "echo-prompt";
  try {
    await withSettings({ "forge.agentWall": "false" }, async () => {
      const res = await runAgent(
        { cmd: [bin, FIXTURE, "{promptFile}", "-p"], roles: ["plan"], promptDelivery: "file", timeoutMs: 20_000 },
        "wall-prompt", process.cwd(),
      );
      expect(res.ok).toBe(true);
      expect(res.output).toMatch(/PROMPT:.*vibeops-relay-.*\.txt/);
    });
  } finally {
    delete process.env.FAKE_MODE;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* exe may still be locked on Windows */ }
  }
});

test("wallCmd: addDirs for claude and ignored by codex", () => {
  const walled = wallCmd(["claude"], ["npm test"], false, ["/att"]);
  expect(walled.slice(-2)).toEqual(["--add-dir", "/att"]);
  expect(wallCmd(["claude"], ["npm test"])).toEqual(["claude", "-p", ...CLAUDE_FLAGS]);
  expect(wallCmd(["codex", "exec", "{prompt}"], [], false, ["/att"]))
    .toEqual(["codex", "exec", "--sandbox", "workspace-write", "{prompt}"]);
});

test("runAgent reaches the claude wall with per-project allowed commands", async () => {
  const { bin, dir } = fakeClaude();
  process.env.FAKE_MODE = "echo-argv";
  try {
    await withSettings({
      "forge.agentWall": "true",
      "forge.allowedCommands": '["make"]',
      "forge.allowedCommands.p1": '["ffmpeg"]',
    }, async () => {
      const res = await runAgent(
        { cmd: [bin, FIXTURE, "-p"], roles: ["work"], projectId: "p1", timeoutMs: 20_000 },
        "x", process.cwd(),
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("Bash(ffmpeg)");
      expect(res.output).toContain("PowerShell(ffmpeg *)");
      expect(res.output).not.toContain("Bash(make)");
      expect(res.output).toContain("--restricted");
    });
  } finally {
    delete process.env.FAKE_MODE;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* exe may still be locked on Windows */ }
  }
});

test("loadWall write adds simple checks, skips compound ones", async () => {
  await withSettings({ "forge.checks.p1": '["npx tsc -p mobile --noEmit","cd mobile && npm run lint","node a.mjs | tee x","npm --prefix mobile run lint"]' }, async () => {
    const w = await loadWall("p1", true);
    expect(w.allowed).toContain("npx tsc -p mobile --noEmit");
    expect(w.allowed).toContain("npm --prefix mobile run lint");
    expect(w.allowed).not.toContain("cd mobile && npm run lint");
    expect(w.allowed).not.toContain("node a.mjs | tee x");
    expect(new Set(w.allowed).size).toBe(w.allowed.length);
    expect((await loadWall("p1")).allowed).toEqual(DEFAULT_ALLOWED_COMMANDS);
    expect((await loadWall("p1", false)).allowed).not.toContain("npx tsc -p mobile --noEmit");
  });
});

test("git rm is allowed by default", () => {
  expect(DEFAULT_ALLOWED_COMMANDS).toContain("git rm");
  expect(allowRules(DEFAULT_ALLOWED_COMMANDS)).toContain("Bash(git rm *)");
});


const denyOf = (cmd: string[]) => JSON.parse(cmd[cmd.indexOf("--settings") + 1]).permissions;

test("wallCmd: a lifted rule leaves the deny list, others stay", () => {
  const deny: string[] = denyOf(wallCmd(["claude", "-p"], ["npm run"], false, [], ["git-push"])).deny;
  expect(deny).not.toContain("Bash(git push*)");
  expect(deny).toContain("Bash(npm run deploy*)");
});

test("codexConfineCmd: non-codex unchanged, no exec unchanged", () => {
  expect(codexConfineCmd(["agy", "-p"])).toEqual(["agy", "-p"]);
  expect(codexConfineCmd(["codex", "login"])).toEqual(["codex", "login"]);
});

test("runAgent refuses kimi work without spawning; doctor helper flags only kimi", async () => {
  const r = await runAgent({ cmd: ["kimi", "-p", "{promptFile}"], roles: ["work"], write: true }, "x", tmpdir());
  expect(r.ok).toBe(false);
  expect(r.output).toMatch(/cannot take the work role/);
  expect(workRoleRefusal("C:\\x\\Kimi.exe")).toBeDefined();
  expect(workRoleRefusal("codex")).toBeUndefined();
});

test("denyOnlyCmd: claude gets a deny-only settings, codex gets the sandbox, settings-bearing cmds are unchanged", () => {
  const out = denyOnlyCmd(["claude", "-p"]);
  expect(out[out.length - 2]).toBe("--settings");
  const perms = denyOf(out);
  expect(perms.deny).toContain("Bash(git push*)");
  expect(perms.allow).toBeUndefined();
  const withSettings = ["claude", "-p", "--settings", "{}"];
  expect(denyOnlyCmd(withSettings)).toEqual(withSettings);
  expect(denyOnlyCmd(["codex", "exec"])).toEqual(["codex", "exec", "--sandbox", "workspace-write"]);
});

test("agyDenyCmd: agy gets per-run deny rules, others and settings-bearing cmds are unchanged", () => {
  const out = agyDenyCmd(["C:\\x\\agy.exe", "--model", "m"]);
  expect(out[out.length - 2]).toBe("--settings");
  expect(denyOf(out).deny).toEqual(agyPatterns());
  const withSettings = ["agy", "--settings", "{}"];
  expect(agyDenyCmd(withSettings)).toEqual(withSettings);
  expect(agyDenyCmd(["claude", "-p"])).toEqual(["claude", "-p"]);
});

test("denyOnlyCmd and wallCmd include PreToolUse firewall hook, agyDenyCmd does not", () => {
  for (const cmd of [denyOnlyCmd(["claude", "-p"]), wallCmd(["claude", "-p"], ["npm test"])]) {
    const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash|PowerShell");
    expect(settings.hooks.PreToolUse[0].hooks[0].type).toBe("command");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toMatch(/firewall-hook/);
    expect(settings.hooks.PreToolUse[0].hooks[0].command.endsWith(" || exit 2")).toBe(true);
    expect(settings.permissions.deny).toContain("Bash(git push*)");
  }

  const agy = agyDenyCmd(["agy"]);
  const agySettings = JSON.parse(agy[agy.indexOf("--settings") + 1]);
  expect(agySettings.hooks).toBeUndefined();
  expect(agySettings.permissions.deny).toEqual(agyPatterns());
});
