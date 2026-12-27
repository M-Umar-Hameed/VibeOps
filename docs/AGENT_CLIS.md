# Agent CLIs Configuration

The `~/.vibeops/relay.json` file configures how VibeOps communicates with local agent CLIs.

## Schema
```typescript
type RelayAgent = {
  cmd: string[];
  roles: string[];
  timeoutMs?: number;
  maxTurnTokens?: number; // per-turn max_tokens cap (positive integer); local lanes default to 8192
  stallWindowMs?: number; // work-stage stall window in ms (positive integer); local lanes default to 1200000 (20 min), other lanes use forge.stallWindowMs
  models?: RelayModel[];
  env?: Record<string, string>;
  type?: "cli" | "sdk";
  mcp?: boolean; // written by auto-wiring as a record that the lane is registered; set false to opt out
  local?: boolean; // marks a local-GPU lane: counts as a small-model worker and defaults to 1 active run per lane
  accounts?: RelayAccount[];
  executable?: string; // sdk lanes only: absolute path to a Claude Code executable
};

Note: `deepseek` and `qwen` are treated as local when `local` is absent. Local lanes default `maxTurnTokens` to 8192, and the built-in adapter cuts turns where thinking or reply repeats a 200-character span 3 times. A lane's `stallWindowMs` overrides, local lanes default to 20 minutes, and plan and review stages and hosted lanes use `forge.stallWindowMs`. For work stages the stall timer also counts growth of the worker's Claude Code transcript (`<CLAUDE_CONFIG_DIR>/projects/<encoded sandbox path>/*.jsonl`) as activity.

type RelayModel = {
  name: string;
  tier: "free" | "cheap" | "expensive";
  quality: number; // 1-5
};

type RelayAccount = {
  id: string;
  label: string;
  configDir: string;
  priority: number;
  disabled?: boolean;
};
```

### Placeholders and Variables
When substituting values into the `cmd` array, VibeOps provides four placeholders:
- `{model}`: The selected model name
- `{workdir}`: The absolute path to the project directory
- `{prompt}`: The raw prompt text (passed directly in the command line)
- `{promptFile}`: A temporary file (0600 permissions) containing the prompt. Used when prompt is too large or contains complex characters.

**Environment Variables (`env`):**
If you define `env` key-value pairs, these are merged *over* the process environment (agent variables win). The `{workdir}` placeholder is substituted inside `env` values. However, `{prompt}` and `{promptFile}` are intentionally excluded from environment variable substitution to prevent secrets or complex text from leaking into the shell environment.

### Secrets for agents (demo logins)

Add credentials to `relay.json` under `agents.<name>.env`, using names ending with `_PASSWORD`, `_TOKEN`, `_SECRET`, or `_KEY`.

```json
"agents": {
  "codex": {
    "cmd": ["codex", "exec", "{prompt}"],
    "roles": ["work"],
    "env": {
      "DEMO_SHOP_EMAIL": "demo@example.com",
      "DEMO_SHOP_PASSWORD": "secret-demo-pass"
    }
  }
}
```

- **Redacted surfaces:** Literal values of variables ending in `_PASSWORD`, `_TOKEN`, `_SECRET`, or `_KEY` are replaced with `[redacted]` in run output, the run log file (rewritten when the run settles), ticket comments (Forge and relay CLI), memory capture, and knowledge ingestion. Values shorter than 4 characters are not redacted. Other environment variable names are not redacted.
- **Sentinel warning:** Edit `relay.json` by hand only when no Forge run is active. The sentinel snapshots `relay.json` before the work stage and compares it after that stage and when the run ends. A change in between is reverted and the run fails as SANDBOX-ESCAPE. The same holds for git hooks and for git config keys that can run commands (`core.hooksPath`, `alias.*`, `filter.*` and similar) in the repo of the run. While a run is active, every VibeOps write to `relay.json` (PATCH /relay/agents/:name, POST /relay/bootstrap, account edits, MCP auto-wiring) is refused, PATCH with 409.
- **Script usage:** Scripts read the value from `process.env.DEMO_SHOP_PASSWORD`. Never write credentials to a file, a commit, or a prompt. Redaction is best-effort: a value split across output chunks, encoded, or transformed can slip through.
- **Agent types:** `type: "http"` agents ignore `env`. `type: "sdk"` agents merge it in the documented order: `process.env` → `agent.env` → account env (`{workdir}` substituted). The sdk lane also sets `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` to `1200000` unless they are already set.

For routing details on how roles are assigned and executed, see [docs/ROUTING.md](ROUTING.md) and [README.md#cross-model-pipeline-relay](../README.md#cross-model-pipeline-relay).

### Accounts

Multi-account subscription support lets a single relay lane use several logged-in accounts of the same provider. Each run uses the highest-priority enabled account that is not at its usage limit.

**Failover:** When a run on an account fails with usage-limit or rate-limit text (claude/claude-sdk: "usage limit", "limit reached", "resets <time>", 429, overloaded; codex: "usage limit", "rate limit", 429/Too Many Requests; agy: RESOURCE_EXHAUSTED, quota, 429), VibeOps marks that account exhausted until the reset time in the text, or for `forge.accountCooldownMs` (default 3600000, 1 hour) when the text has none. The state is kept in the settings row `relay.accountState.<configDir>` (`exhaustedUntil`, `lastError`, `lastUsed`, `limitHits`, `loginOk`, `loginCheckedAt`) and survives a restart. Later runs, resumes and reworks skip exhausted accounts and go back to the primary after its reset. A forge run that fails this way is retried once on the next account of the same lane and model, with resume semantics: a work commit goes to review. The run log shows `usage limit on account <label>, continuing on <label>`. If every account of the lane is exhausted, the run fails with the earliest reset time. VibeOps never switches provider or model automatically.

**Lane Kind Derivation:**
- `type: "sdk"` → `claude-sdk`
- `type: "http"` → no kind. A key lane (`keySetting` names a saved API key) takes plan, work and review in the own loop; its work costs money at the provider
- Otherwise: the lowercase base name of `cmd[0]` (e.g., `C:\x\Codex.exe` → `codex`)

**Provider Config Directory:**
| Lane Kind    | Environment Override                                        |
|--------------|-------------------------------------------------------------|
| `claude`     | `CLAUDE_CONFIG_DIR`                                         |
| `claude-sdk` | `CLAUDE_CONFIG_DIR`                                         |
| `codex`      | `CODEX_HOME`                                                |
| `agy`        | `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA` (profile override), `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` |

**Selection:** VibeOps picks the account with the lowest `priority` number that is not `disabled`. Ties use file order (stable sort). When all accounts are disabled or the lane has no `accounts`, the lane runs as before (default login, no account env, no account ID in `forge_runs.accounts`).

**Environment Merge:** Account env overrides `agent.env`. Merge order: `process.env` → `agent.env` → account env.

**Database:** The `forge_runs.accounts` JSONB column holds `{plan?, work?, review?}` account IDs. Nullable for lanes without accounts and legacy rows.

**Placement Rule:** A `configDir` must be outside the workdir and the forge sandbox folder. This is validated at config load. Account folders are **not** snapshotted by the sentinel: the CLI rewrites its login file mid-run when refreshing a token, and restoring old bytes would log the account out, causing a clean run to fail as SANDBOX-ESCAPE.

**Antigravity Note:** The account folder stands in for the entire user profile (home + roaming/local app data). `agy` keeps its login in one keyring entry of the operating system (Windows: `gemini:antigravity-unified`), so signing in with a second account replaces the first one everywhere. With `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` the login goes to `.gemini/antigravity-cli/antigravity-oauth-token` in the account folder instead. The login command in Settings sets it, and a run sets it as soon as that file exists. An account that never signed in this way goes on with the shared entry. The VibeOps tools are entered in every account folder at the start of the server. Agy is not OS-jailed by VibeOps (see Sandbox containment).

**Hand-Made Lanes:** A copied lane like `"claude-b"` with `env: { CLAUDE_CONFIG_DIR: "C:\\Users\\Admin\\.claude-b" }` and no `accounts` field keeps working unchanged. VibeOps does not rewrite a hand-made lane; the Settings Accounts card edits only a lane's `accounts` array.

**Settings GUI:** Settings > AI Models > Accounts lists every lane that supports accounts. From there you can add an account (default folder `~/.vibeops/accounts/<agent>/<id>`; on Claude lanes it can copy `CLAUDE.md` and `settings.json` from `~/.claude`), reorder (the first account is Primary, the rest are Backup 1, 2, ...), disable, remove, and run Check login. Check login runs `claude --model haiku -p "reply ok"` for claude and claude-sdk, `codex login status` for codex, and `agy login --status` for agy (it looks only at the account's own login file). The card shows the login command for each folder. Every change that writes `relay.json` is refused with "wait until runs finish" while a forge run is active, because the sentinel restores `relay.json` around a work stage. Remove deletes the folder only after a second confirmation, and only for folders under `~/.vibeops/accounts`. API (admin): `GET /relay/accounts`, `POST /relay/agents/:name/accounts`, `PUT /relay/agents/:name/accounts/order`, `PATCH|DELETE /relay/agents/:name/accounts/:id`, `POST /relay/agents/:name/accounts/:id/check`. No credential file content is returned.

**Example:**
```json
"claude": {
  "cmd": ["claude", "-p", "{promptFile}"],
  "roles": ["plan", "review"],
  "mcp": true,
  "accounts": [
    { "id": "primary", "label": "Account 1 (85% usage)", "configDir": "C:\\Users\\Admin\\.claude", "priority": 1 },
    { "id": "backup", "label": "Account 2 (40% usage)", "configDir": "C:\\Users\\Admin\\.claude-b", "priority": 2 }
  ]
}
```

---

## claude

Install: `npm install -g @anthropic-ai/claude-code`

Login Flow: Run `claude login` once in a terminal on this machine. Signs in with your claude.ai account/subscription.

MCP Wiring: Run once to reach VibeOps tools:
`claude mcp add --transport http vibeops http://127.0.0.1:41787/mcp --header "Authorization: Bearer <key>"`
VibeOps does this for you: `ensureMcpWiring` (src/mcp/autowire.ts) registers the server at startup and records it as `"mcp": true` in `relay.json`. The command above is the manual fallback. Set `"mcp": false` to opt a lane out -- auto-wiring skips it and chat never nags about it.

In a Forge run no MCP server of Claude's own config starts: the plan and review stages pass `--mcp-config` and `--strict-mcp-config` with an in-memory per-stage token (`VIBEOPS_STAGE_KEY` in env, never in argv or logs) that only `/mcp` accepts and that exposes seven read tools (`search_knowledge`, `read_source`, `get_ticket`, `get_ticket_history`, `search_tickets`, `list_notes`, `list_projects`). The work stage gets `--strict-mcp-config` alone, so no MCP server at all, and no `mcp__vibeops` allow rule. Interactive sessions also get `continue_session` to pick up a stopped session from its transcript under another account or program; Forge stages do not receive it.

Plan and review stages that run in VibeOps' own agent loop (`loop: "own"` or `type: "http"`) get the same seven read tools in the process, without a key or a network call.

```json
"claude": {
  "cmd": ["claude", "-p", "{promptFile}"],
  "roles": ["plan", "review"],
  "mcp": true
}
```

The steps of a stage (each tool call, with its target) are read from the session file Claude Code writes in its projects folder while it works, so the Forge log shows them live; only the final answer is printed by the program itself. Tokens are exact, cached reads included, and token limits count them.

---

## agy

Install: Follow Antigravity installation docs.

Login Flow: Sign in through the Antigravity CLI/app's own sign-in flow (no single flag — see Antigravity's docs). VibeOps only invokes agy once it's authenticated.

Deny list: claude CLI lanes now run the PreToolUse firewall hook (`src/relay/firewall-hook.ts`) before the deny globs. Lifted ids reach the hook through `VIBEOPS_ALLOW_COMMAND`. If the hook cannot start, the call is blocked. agy lanes receive the deny list (git push, npm publish, vercel, ssh and similar) as per-run `--settings` permission rules, with or without the wall. The `find-delete-outside` and `curl-pipe` rules are not covered on agy, because its token-prefix rules cannot express them. agy work lanes in forge sandboxes get `.agents/hooks.json` (named hook `vibeops-firewall`, `run_command` PreToolUse) running `agy-firewall-hook`. The file is merged into a tracked copy if one exists, restored or removed before every forge commit, and backed up under `.forge/agy-hook-backup.json`. The deny globs stay as a second layer. Plan, work (including the pre-review and missing-files retries) and review stages get the hook; a hook that cannot be installed fails the stage before agy is spawned. Every agy run gets the hook, installed in `runAgent`; concurrent runs in one folder share it by a per-process count, so it is removed only when the last run ends (two VibeOps processes in one folder are not covered). Live verification shows agy blocks denied commands and missing hook scripts, allows safe commands when the hook outputs allow, passes through lifted rule environment variables to the hook, but fails open running the command if the hook script exits 0 and prints nothing. A lane whose cmd already carries its own `--settings` (or `--restricted` for claude) does not receive the deny list. The firewall also refuses commands that name a path in the VibeOps folder (the sandbox and attachments excepted) and local calls to the API port other than `/mcp`; neither can be lifted, and SDK lanes apply the folder rule to Read, Grep and Glob as well.

MCP Wiring: Run once to reach VibeOps tools:
`agy mcp add --header "Authorization: Bearer <key>" vibeops http://127.0.0.1:41787/mcp`
VibeOps does this for you: `ensureMcpWiring` (src/mcp/autowire.ts) registers the server at startup and records it as `"mcp": true` in `relay.json`. The command above is the manual fallback. Set `"mcp": false` to opt a lane out -- auto-wiring skips it and chat never nags about it. agy keeps whatever its own settings give it during Forge runs.

```json
"agy": {
  "cmd": ["agy", "--headless", "--prompt-file", "{promptFile}"],
  "roles": ["work"]
}
```

---

## codex

Install: `npm install -g @openai/codex`

Login Flow: Run `codex login` once in a terminal on this machine. Signs in with your ChatGPT/OpenAI account.

MCP Support: No persistent config auto-wiring. In Forge plan and review stages, VibeOps passes `-c mcp_servers.vibeops.url=...` and `-c mcp_servers.vibeops.bearer_token_env_var='VIBEOPS_STAGE_KEY'` with an in-memory per-stage token restricted to the seven read tools (`search_knowledge`, `read_source`, `get_ticket`, `get_ticket_history`, `search_tickets`, `list_notes`, `list_projects`). The work stage receives no MCP entry.

```json
"codex": {
  "cmd": ["codex", "exec", "--oss", "--sandbox", "workspace-write", "-C", "{workdir}", "{prompt}"],
  "roles": ["work"]
}
```

---

## kimi

Install: `pip install kimi-cli` (or `uv tool install kimi-cli`). Run `kimi` once; the setup wizard stores your Moonshot key in the local keyring.

Login Flow: Authenticate this CLI in your terminal the way its provider expects. VibeOps only invokes the binary — it never sees or stores the credentials.

MCP Wiring: Run once to reach VibeOps tools:
`kimi mcp add --transport http vibeops http://127.0.0.1:41787/mcp --header "Authorization: Bearer <key>"`
VibeOps does this for you: `ensureMcpWiring` (src/mcp/autowire.ts) registers the server at startup and records it as `"mcp": true` in `relay.json`. The command above is the manual fallback. Set `"mcp": false` to opt a lane out -- auto-wiring skips it and chat never nags about it.

```json
"kimi": {
  "cmd": ["kimi", "-p", "{promptFile}"],
  "roles": ["plan", "review"],
  "mcp": true,
  "models": [
    {
      "name": "moonshot-ai/kimi-k2.7-code",
      "tier": "cheap",
      "quality": 4
    }
  ],
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.moonshot.ai/anthropic"
  }
}
```
*Note: The model tier and quality shown are examples. Print mode (`-p`) auto-approves tools inside the sandbox worktree, which is a behavior of the Kimi CLI.*

---

## SDK lane (experimental)

Set `"type": "sdk"` on a work agent to run it first-party and in-loop via
`@anthropic-ai/claude-agent-sdk` instead of spawning a CLI. The relay (CLI) lane
stays the default; omit `type` or set `"cli"` to keep it.

An sdk agent needs no `cmd`. It uses your existing Claude Code credentials —
either `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or a `claude login`
on this machine. VibeOps stores no API key. If neither is present the run fails
with a message naming `claude setup-token`.

Phase 1 supports the **work** stage only; plan and review still run on the relay
lane. Writes are permitted only inside the run's sandbox worktree; reads are
unrestricted; other tools are denied and logged as
`[forge: permission-denied <tool> <path>]` in the live console.

```json
"sonnet-sdk": {
  "type": "sdk",
  "roles": ["work"]
}
```

To fall back, change `"type"` to `"cli"` (with a `cmd`) or remove the agent.

`executable` (sdk lanes only, optional): absolute path to a Claude Code executable, for example `C:/Users/<you>/.local/bin/claude.exe`. When the file exists, the SDK runs it instead of the CLI bundled with `@anthropic-ai/claude-agent-sdk`; when it is missing, the bundled CLI is used. A relative path is rejected at load. The worker CLI's stderr appears in the run output prefixed with `[sdk stderr] `, capped at 4000 characters per run.

First-run setup writes this lane for you as `claude-sdk` whenever a Claude Code
login is present on the machine, so a fresh install has a work lane even when no
agent CLI is on `PATH`.

---

## Sandbox containment

VibeOps runs the **work** stage inside a per-ticket git worktree sandbox. What
actually confines a work agent's *writes* depends entirely on the lane:

| Lane | Write confinement | Enforced by |
| --- | --- | --- |
| `claude` (CLI) | **Walled at launch.** VibeOps adds `--restricted` (file tools confined to the working folder), `--permission-mode acceptEdits` for the work stage only (other roles get no edit rights), `--permission-prompts none`, and allow rules from `forge.allowedCommands`; the prompt goes on stdin. Any other shell command is denied. | Claude Code `--restricted` (application-level, not an OS boundary) |
| `agy` (`--dangerously-skip-permissions`) | **Not OS-confined; shell commands gated in forge stages.** Runs with `--dangerously-skip-permissions`; `--sandbox` is not added (Windows effect unverified). In forge plan, work (including the pre-review and missing-files retries) and review stages VibeOps writes `.agents/hooks.json` (`vibeops-firewall`, `run_command` PreToolUse → `agy-firewall-hook`) before spawning agy and removes it before commit or view check; if the hook cannot be installed agy is not spawned and the run fails. File-edit tools are not gated. Every agy run gets the hook, installed in `runAgent`. | `.agents/hooks.json` firewall hook (forge stages) + per-run `--settings` deny globs |
| `codex` (`--sandbox workspace-write`) | Confined to the workspace/cwd. VibeOps adds `--sandbox workspace-write` at launch when the cmd has none, wall on or off. The forge firewall is not wired: Codex's hook/.rules format was not confirmed from Codex documentation; forge pipeline start warns. | codex's own OS-level workspace-write sandbox (no command deny list) |
| `kimi` (`-p` print mode) | **Work role refused.** kimi offers no command hook for the forge firewall, so `runAgent` refuses kimi work calls, auto routing skips kimi for work, and the doctor reports `workRefused`. Plan and review stay available. Unverified against a real kimi CLI. | VibeOps (`runAgent` refusal) |
| `sdk` lane | `Write`/`Edit` are confined to the sandbox by `checkToolPermission`; `allowedTools` from `forge.allowedCommands`; any other `Bash` call is denied. | Tool-permission gate (application-level, not an OS boundary) |

The wall is on by default; set `forge.agentWall` to `false` to turn it off. `forge.allowedCommands` (JSON string array) overrides the default allow-list: `npm test`, `npm run`, `npx vitest`, `npx tsc`, `git status`, `git diff`, `git log`, `git show`.

Limits: the allow-list runs project code (`npm test`, `npm run`, `npx` scripts), so an agent that edits a script and then runs it can still write outside the folder. The wall stops accidental writes, not determined ones; the sentinel below stays the backstop. `git ... --output` is denied. Only the value `false` disables the wall. For non-JavaScript repos set `forge.allowedCommands` through `PATCH /settings/forge.allowedCommands`. Under the wall claude has only `Read`, `Edit`, `Write`, `Glob`, `Grep`, `Bash` and `PowerShell` (no web fetch or search, subagents or skills).

### The Bash gap and the sentinel (interim control)

A work agent's shell (in the `agy` lane, or any lane with the wall off) can copy, move, or
delete files **outside** the sandbox. This escapes every diff-based control: a
write outside the worktree produces no git diff, so the protected-path policy
never sees it. It reached the installed application
(`%LOCALAPPDATA%\VibeOps\resources\server\server.mjs`) in a live incident.

Until a full OS boundary lands, the work stage runs a **sandbox-escape
sentinel**: before the work agent runs, VibeOps snapshots the bytes+hash of a
configurable set of known-sensitive files (`forge.sensitivePaths`, default: the
installed server payload). After the work agent finishes, any changed file is
**restored to its pre-run bytes**, the tamper is printed to the run output as
`[forge: SANDBOX-ESCAPE ...]`, and the run is **failed**.

This is detection-and-revert for an **enumerated** set — not a general write
jail. It does NOT cover: paths not in `forge.sensitivePaths`, a delete of a file
with no snapshot, or the live `~/.vibeops` database (which the server itself
writes during a run and so cannot be snapshot-guarded this way).

### Escalation: the general boundary is not yet shipped

A general, enforced "writes only inside the sandbox" boundary for `Bash` was
evaluated and is a feature-sized project on Windows, not a bounded change:

- **Shell-string parsing is rejected** — quoting, environment expansion, and
  chained commands make it unsound; a regex that looks like a control is worse
  than none.
- **Job objects** do not govern the filesystem.
- **SAFER "Basic User"** stays at Medium integrity — the user's own profile
  remains writable, so it does not contain this attack.
- **MIC Low-integrity / SAFER "Untrusted" child** would block write-up to
  Medium-integrity targets, but launching such a child needs native token
  manipulation and would likely break `node`/`npm install`/`vitest`.
- **Recommended target:** run the sdk work stage as a dedicated restricted local
  user with write access only to the sandbox root, launched out-of-process. This
  is genuinely OS-enforced but requires one-time admin setup and credential
  storage (DPAPI / Windows Credential Manager), plus re-architecting
  `runAgentSdk` into a separate runner process. Tracked as follow-up.
- **Optional Windows hardening** meanwhile: an `icacls /deny` write ACE on the
  enumerated `forge.sensitivePaths` for the work-stage duration (prevents rather
  than reverts, same enumerated scope as the sentinel).

### Files outside the plan (NEEDS-FILE)

The file-set check compares the worker's changed files with the plan's `Files:` line and the ticket's `ALLOW-FILES` globs. A changed file outside both gets one local retry in the work stage. The worker takes that change back, or leaves it and writes `NEEDS-FILE: <path>: <reason>` into its report. After the retry:

- Every remaining outside file has a NEEDS-FILE reason, none is protected, and the ticket has no sync link: the run goes on to review. The log says `the worker asks for files the plan did not name: <paths>; the reviewer decides`. The gate shows each such file as a warning with its reason, not a block. The reviewer gets the paths and reasons in a fenced `asked-files` part and decides for each: needed, or refused and named. The review comment ends with `Files outside of the plan, accepted by the reviewer: <paths>` (PASS) or `Files outside of the plan, refused: <paths>` (FAIL; `none named by the reviewer` when the verdict names none). A resumed review reads the list from the newest report comment.
- A remaining file with no NEEDS-FILE line stays a gate block: the review runs, the verdict is forced to FAIL, and the run is `rejected`.
- Some outside files have reasons and others do not, or a protected file has a reason, or the ticket is linked to an outside issue (its text comes from a stranger): the run fails at once with cause `gate`, and no review runs.
- Protected paths stay a block in every case. On a resumed review the reviewer does not see them, and the gate blocks them.

### Old tests that use a changed file

This works with vitest and with Node's own test runner (`node --test`), found from `package.json`; `forge.acceptanceRunner.<projectId>` (`vitest` or `node`) decides when both or none are found. After the acceptance file and the changed test files pass, the old test files that import a changed file (or name its path) run too, with a 5-minute limit of their own for all folders together (90 seconds are kept for each folder that follows); a failure there counts like any other failing test. This also happens when the plan says `ACCEPTANCE-TEST: none (...)` or has no readable line (the line then reads `tests of the change: none found` when there is nothing to run), and in every package of the change: each folder with a changed file and a test runner of its own (vitest named in its `package.json` or a config there, or `node --test` in a script of its `package.json`; other folders belong to the one above) runs its own changed and related test files, one folder after the other, and stops at the first with failures that count (from the second folder on, each line begins with the folder's name). A folder never runs the test files of a package below it. The changed test files run one by one, the smallest first, within the time limit of the checks: 5 minutes, or what `forge.checkTimeoutMs.<projectId>` or `forge.checkTimeoutMs` says (milliseconds, 1 minute to 1 hour; the acceptance test on the new code follows it too). A file that gives no result is named in the line, the results of the others count. The log line reads `related tests: ...`, or `related tests: not finished in time (N files)`, which never refuses the work. Set `forge.relatedTests.<projectId>` to `off` (admin route, like `forge.acceptanceRunner.<projectId>`) to skip them.

## Concurrency

- **Impact list (trial):** `forge.impactList` set to `on` adds a list of files to the plan prompt: up to 8 code names from the ticket, each with the tracked files that contain it (`git grep`, no index, no shell). It is off by default. The project setting wins over the global one. The run output says for every plan whether the list was present, so that you can compare rejected runs with and without it.
- **Cap setting:** `forge.maxActiveRuns` (default 3) limits simultaneous pipeline runs. Invalid or empty values fall back to the default.
- **Council context setting:** `council.contextTokenBudget` caps the repository briefing injected into council persona prompts. Empty/`unlimited` (default) = no token cap, structural caps only; `0` = no briefing, no repo scan; `N` = briefing truncated to ~N estimated tokens, lowest-priority sections dropped first.
- **Node_modules leak guard:** the work stage snapshots top-level `node_modules` entries before running; additions through the shared junction are reverted and fail the run. In-place nested edits are not caught (ceiling documented in code).
- **Promote conflict:** `promoteSandbox` aborts on merge conflict, names the conflicting files in the error, and leaves the sandbox and branch intact for rework.
- **Promote after the base moved:** the route merges the base into the sandbox branch and runs the project checks there before it merges. The call waits for them; with `?async=1` it answers 202 with a `jobId` for `GET /jobs/:id`. A failure answers 409 and the checks stay owed on the next promote, until a new admin review. If the base moves again meanwhile, promote answers 409 and you call it again. A project with no checks promotes at once.
- **Script promote switch:** `forge.scriptPromote.<projectId>` (`"true"` or empty, off by default) controls whether scripts may call `POST /forge/tickets/:id/promote`. A request counts as a script when `X-VibeOps-Client: app` is absent or the actor's `kind` is `"agent"`. When the switch is off, scripts get `403` with `"Scripts may not promote in this project. Switch it on in the settings of the project, or click Promote in the app."`. `POST /forge/tickets/:id/approve`, `/override-gate`, and `/waive-policy` refuse scripts with `403` whether the switch is on or off. Every promote comment records `"Promoted by <name> in the app"` or `"Promoted by <name> with a script"`. The header is a rule for honest scripts and a record, not a wall: a program running as the same user can send it too.

## Local Model Lanes

Admin endpoints create and remove local-model worker lanes in `relay.json` without hand-editing JSON:

- `POST /relay/agents/local` with `{ name, baseUrl, model, contextTokens?, upstreamKey? }` validates `name` (`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`), an `http(s)` `baseUrl` without credentials, a non-empty `model`, an optional positive-integer `contextTokens` (default `65536`), and an optional `upstreamKey` (non-empty string up to 512 chars with no control characters). When `upstreamKey` is given, it is stored in setting `local-lane.<name>.upstreamKey` and referenced by `keySetting` on the agent (never written to `relay.json`). It creates `~/.vibeops/local-lanes/<name>/claude`, writes the agent via `writeRelayConfig`, and returns `201 { name, baseUrl, model }` (never returning the generated key or `upstreamKey`).
- `DELETE /relay/agents/local/:name` removes a lane with `local: true` (refusing non-local or legacy lanes without `local: true` with `400`), deletes its `~/.vibeops/local-lanes/<name>` directory and its `local-lane.<name>.upstreamKey` setting if set, and returns `200 { name }`.
- `PATCH /relay/agents/:name` (admin only) takes `loop` (`"own"` or `"program"`; other values give `400 loop must be "own" or "program"`) beside `roles` and `models`. Only a lane with `local: true` and a `baseUrl` can change its loop (any other lane gives `400 only a local lane can change its loop`), and `"program"` needs a non-empty `cmd` (without one `400 this lane has no program to go back to`). The answer carries `loop` for a local lane.
- `GET /forge/agents` includes `local: true`, `baseUrl` and `loop` (`"own"`, or `"program"` when the lane has none) for lanes flagged `local`, and never `env` or `cmd`.

Generated agent shape:

```json
{
  "local": true,
  "baseUrl": "http://127.0.0.1:8080/v1",
  "loop": "own",
  "roles": ["plan", "work", "review"],
  "promptDelivery": "stdin",
  "mcp": true,
  "models": [{ "name": "qwen2.5-coder", "tier": "free", "quality": 1 }],
  "cmd": ["claude", "--model", "{model}", "-p", "--disable-slash-commands", "--system-prompt-file", "<prompts/local-worker-system.md>"],
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:41787/local-llm/<name>",
    "ANTHROPIC_API_KEY": "vo-local-<random>",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "65536",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "8192",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
    "CLAUDE_CONFIG_DIR": "<VIBEOPS_HOME>/.vibeops/local-lanes/<name>/claude"
  }
}
```

Note: A new lane runs every stage in the own loop (`loop: "own"`), so its `cmd` is not run and no program needs to be installed. A lane with `loop: "program"` still runs `cmd`. A local lane made before `loop` existed has none and still runs through the Claude program; its row in the Local models card says so and offers **Use VibeOps' own loop**, which sends the PATCH with `loop: "own"` and checks the lane again. The `/local-llm` adapter requires `x-api-key` to equal the lane's `env.ANTHROPIC_API_KEY`, on top of the loopback check. Lanes with no key are allowed. When `keySetting` is set on the agent, the adapter reads the secret from that setting and sends `Authorization: Bearer <secret>` to the model server on `/messages` and `/models` (never forwarding the client `x-api-key`). Local-lane workers (including legacy `deepseek` and `qwen` lanes, which `loadRelayConfig` flags `local: true` unless `local: false` is explicit) start with inherited `CLAUDE*` and `ANTHROPIC*` env stripped.

### Onboarding Check

- `GET /relay/agents/local/found` (admin only) lists the model servers that answer on this computer: `{ servers: [{ program, baseUrl, models: [{ id, context?, lane? }] }] }`. It asks `127.0.0.1` only, on port 11434 (Ollama, known by `GET /api/version`), 1234 (LM Studio) and 8080 (llama-server when `GET /props` has `default_generation_settings`, else "A model server"), one second each. Embedding models are left out, at most 50 models per server are listed, and the ports of VibeOps and of its engine are skipped. `lane` names a lane that already uses the same address and model. No address comes from the request.
- A local lane's context is the smaller of its own `contextTokens` and the context the server loaded for the model (Ollama `GET /api/ps`, LM Studio `GET /api/v1/models`, llama-server `GET /props`), asked at most once a minute per address and model. Ollama gives a model 4096 tokens when the graphics memory is under 24 GB and nothing is set, so start Ollama with `OLLAMA_CONTEXT_LENGTH=65536` (or the slider in the Ollama app).
- `POST /relay/agents/local/:name/check` (admin only, refuses non-local agents with `400` and unknown names with `404`) runs five sequential checks and stops at the first failure, returning `200 { ok, steps: [{ name, ok, detail, ms }] }` (the route can take up to about 10 minutes more when step 5 runs):
  1. `server`: `GET <baseUrl>/models` within 10 s, verifying the lane's `models[0].name` is listed in `data[].id` or `models[].name`. Sends `Authorization: Bearer <key>` when `keySetting` is set.
  2. `speed`: `POST <baseUrl>/chat/completions` (~300 tokens for a fixed short coding prompt, with `Authorization: Bearer <key>` when `keySetting` is set) and checks generation speed from `timings.predicted_per_second` or `usage.completion_tokens / elapsedSeconds` against the 10 tok/s minimum (`MIN_TOK_PER_S = 10`). Reports `"model server busy or too slow: no reply within <N>s; another request may be queued, retry when the server is idle"` on timeout, and appends `(waited <N>s, queued behind another request)` when `predicted_per_second` passes but elapsed time far exceeds generation time.
  3. `context`: asks the program for the context the loaded model really has (the probes of the found servers, without cache). Below 16,384 tokens it fails with the number and what to set: for Ollama `OLLAMA_CONTEXT_LENGTH=65536`, for LM Studio a larger context length when the model is loaded, for others a larger context on the server. When the server does not say, the step passes with "the server does not tell its context size".
  4. `tools`: `POST /local-llm/<name>/v1/messages` with the lane's `x-api-key` and a `Read` tool request (`"Read package.json"`), verifying a `Read` `tool_use` block with a string `file_path`.
  5. `task`: creates a throwaway TypeScript project in `os.tmpdir()` with a deliberate type error in `src/add.ts`, runs the lane's worker via `runAgent` (`write: true`; an own-loop lane runs in the loop, a program lane gets `--output-format json`; 10-minute `TASK_TIMEOUT_MS`), verifies `tsc --noEmit` exits 0 with the function signature unchanged, reports turn count and seconds in `detail`, and removes the folder afterwards.
- The latest result is persisted in setting `forge.localCheck.<name>` as JSON (`{ ok, at, steps }`) and cleared by `DELETE /relay/agents/local/:name`.
