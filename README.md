# VibeOps

![VibeOps - your agents, supervised](docs/banner.webp)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) ![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)

**Your agents, supervised.**

VibeOps is a self-hosted agent ops console. The board is a ticket queue for supervised agents. It runs a continuous loop of planning, sandboxed work, adversarial review, and promotion, reachable over REST and MCP. A human in the desktop app and every AI coding agent you run (Claude Code, Codex, Gemini, Antigravity, Cursor) share the same queue, the same searchable memory, and the same append-only audit trail.

Vibecoding with multiple agents has a coordination problem. Each tool keeps its own memory, and nothing shares it across vendors. Nothing records who did what. VibeOps adds shared state, one searchable memory, and per-agent identity. It installs as a single file with zero configuration.

**New here?** Start with [Project State](docs/PROJECT_STATE.md) for what this is, what it set out to do, and where it stands. If you are a non-developer looking to automate work, read the [End-User Guide](docs/USER_GUIDE.md). VibeOps needs no AI provider API key; a key is optional in Settings; you bring your own CLI and keep your usage on your existing subscriptions.

## Why choose VibeOps

Run Claude Code, Codex, Gemini or Cursor on their own and three things go wrong: each tool keeps its own memory, nobody checks the diff before it lands, and nothing records which agent did what. VibeOps adds three things on top of each tool's own memory: work across vendors, a local gate that forces FAIL, and one audit trail. It does this from one self-hosted app.

```mermaid
flowchart LR
  CC["Claude Code"] --> V
  CX["Codex"] --> V
  GM["Gemini / Antigravity"] --> V
  CU["Cursor"] --> V
  YOU["You, in the desktop app"] --> V
  V["VibeOps<br/>one queue, one memory, one audit trail"] --> K["Shared knowledge<br/>vault, notes, past sessions"]
  V --> F["Forge<br/>plan, sandbox, tests, review"]
  F --> H["Promote, then merge"]
```

| | Agents on their own | With VibeOps |
|---|---|---|
| Context at session start | Each tool's own memory only | Primed with the relevant decisions, notes and past sessions |
| Memory across agents | Each tool keeps its own history; vendors do not share it | One searchable index every agent reads and writes |
| After `/clear`, compaction or transcript cleanup | That history is out of reach | Still searchable: VibeOps keeps its own copy, and a growing session only adds to it |
| Before code lands | The agent says "done" | Tests, typecheck, scope and secret checks, a second-model review, your approval |
| Who did what | Scattered terminal history | Append-only audit trail; one key per actor, CLI lanes share one key |
| Cost | Every token on your best model | Best model plans and reviews, cheap model writes; budget caps; real token usage per account |

**Memory every agent shares.** One `search_knowledge` tool, over MCP or REST, covers your markdown and PDF vault (open it in Obsidian if you like), the decision notes agents write as they work, and transcripts of past Claude Code, Codex, Antigravity and claude-mem sessions. What one agent worked out on Monday, the next agent finds on Tuesday. That memory outlives the agent's own: Claude Code and Codex transcripts are indexed append-only, so a long or compacted session never pushes its earlier work out of the index, and nothing indexed is removed when Claude Code clears or deletes its transcripts. If VibeOps was off for a few days, the next sync catches up on everything since the last one, up to 30 days. A `SessionStart` hook gives every new session the handoff, the rules and the newest decisions before the agent types a word. Vectors are made on this computer unless a Voyage key is saved: no API key is needed. An agent sends what it reads to its own provider. After a passed run on a Claude lane, the worker's report goes to Claude Haiku to find decisions worth keeping, and lessons of rejected runs go to the lane that reviewed them (`forge.lessons.agent` changes that).

**Work that is checked before it lands.** The best model writes the plan. A cheap or local model does the work inside an isolated git worktree. Shell commands are parsed and checked before they run, so pushes, deletes outside the workspace and piped downloads are refused. Typecheck and tests run, scope and secret gates run, a second model reviews the diff cold, and a sentinel restores a short list of sensitive files if a run changes them. A failing check forces `VERDICT: FAIL`. Nothing merges until promoted in the app, or by a script in a project where that switch is on.

**Ideas turned into specs, not vague tickets.** Describe an idea and a council of three personas (believer, investor, skeptic) debates it. A chairman rates it, asks you the open questions, and creates the ticket only once the spec is real.

**A colleague you can talk to, and hand work to.** The chat gives an agent real tools: files and commands in its own copy of the project, knowledge search, the board, and live pages through the Chrome extension. You allow each change, or let it work freely, and take the result over with one click. A rule, a decision or a ticket from a chat is only a proposal until you click. Every finished answer becomes searchable memory, with nobody saving anything by hand.

**Know who did what, and what it cost.** Each actor gets its own key and role, and CLI lanes share one member key. Every change is attributed in the audit trail. The Usage screen reads real usage per signed-in account from local logs, budget caps stop runaway tickets, and runs fail over to another account when one hits its usage limit.

**Your accounts, your code.** Runs on the CLI subscriptions you already pay for and needs no AI provider API key; a key is optional in Settings. It never pushes; `git push` stays yours. It installs as a single file on Windows, macOS or Linux, with zero configuration.

### Proof: same tickets, with and without supervision

30 closed tickets from this repo were replayed from their parent commit twice: once with bare `claude -p` (Sonnet), once through the forge (Opus plans and reviews, Sonnet writes the code). Each result was scored against the tests the real commit added, which neither run could see. 4 tickets were dropped: 2 whose tests pass without any change, and 2 where the real commit itself failed in the test environment. Full method and results: [docs/evals/2026-11-09-supervision-vs-bare-agents.md](docs/evals/2026-11-09-supervision-vs-bare-agents.md).

```mermaid
xychart-beta
    title "Tickets passing hidden tests and typecheck, out of 26"
    x-axis ["Bare agent", "VibeOps forge"]
    y-axis "Tickets" 0 --> 26
    bar [6, 11]
```

```mermaid
pie showData
    title Paired outcome per ticket
    "Both passed" : 6
    "Only the forge passed" : 5
    "Neither passed" : 15
```

| | Bare agent | VibeOps forge |
|---|---|---|
| Passed hidden tests and typecheck | 6 of 26 (23%) | 11 of 26 (42%) |
| Passed hidden tests, ignoring typecheck | 7 | 11 |
| Tickets only this side passed | 0 | 5 |
| Median wall time per ticket | 1.7 min | 11.4 min |
| Review rounds needed | - | 1 round: 14, 2 rounds: 8, 3 rounds: 4 |

Read these with care. The two arms used different models: the bare arm used Sonnet alone, and the forge arm used Opus for plan and review and Sonnet for work. All 26 tickets are VibeOps tickets, not tickets from other repositories. The gap is not statistically significant (exact McNemar p = 0.0625), and 26 tickets is a small sample. The forge never lost a ticket the bare agent won, and it costs about ten extra minutes per ticket. Hidden tests often call the exact function names of the real commit, so both pass rates understate what either side can do. The review gate is not a guarantee: 14 of the 23 tickets it approved still failed the hidden tests, which is why a human should approve each promote.

### Proof: what the gate catches in daily use

1,139 forge runs on 295 tickets across a 450k-line monorepo and VibeOps itself, 2026-10-14 to 2026-11-06:

```mermaid
pie showData
    title First review result, 282 tickets
    "Passed first review" : 151
    "Sent back for rework" : 131
```

```mermaid
xychart-beta
    title "Median work-stage cost per promoted ticket, USD"
    x-axis ["Passed first review", "Needed rework"]
    y-axis "USD" 0 --> 3
    bar [0.51, 2.71]
```

| Measure | Value |
|---|---|
| First-review pass rate | 53.5% (151 of 282) |
| Failed reviews forced by red typecheck or tests | 120 of 293 |
| Failed reviews forced by a scope, secret or mutation block | 100 of 293 (causes can overlap) |
| Promoted with no extra human action | 90.7% (243 of 268) |
| Median review time | 0.7 min |
| Work-stage cost, passed first review | median $0.51, p90 $1.77 |
| Work-stage cost, needed rework | median $2.71, p90 $10.08 |

Supervision itself is cheap. Rework is the expensive part, and it is cheaper to pay inside a sandbox than after a merge. Full method and the gaps the audit found: [docs/evals/2026-11-09-supervision-vs-bare-agents.md](docs/evals/2026-11-09-supervision-vs-bare-agents.md).

**When to skip it:** small edits you are watching yourself. The forge adds minutes per ticket.

## What it does

```mermaid
flowchart LR
  T["Ticket"] --> P["Plan<br/>(your chosen model)"]
  P --> W["Work<br/>isolated git worktree"]
  W --> C["Checks<br/>typecheck + tests"]
  C --> G{"Protected-path<br/>policy"}
  G -- "touched harness/config" --> B["Promote blocked<br/>until waived"]
  G -- "clean" --> R["Review<br/>(your chosen model)"]
  R -- "VERDICT: FAIL" --> P
  R -- "VERDICT: PASS" --> H["Promote (needs an admin key)"]
  H --> M["Merged into your repo"]
```

**The forge loop.** A coordinated pipeline of plan -> sandboxed work -> adversarial review -> promote. The expensive reasoning model touches a task only twice (writing the plan, reviewing the diff), while a cheap or local model grinds through the implementation.

Every run passes the gates below in order. A failed safety gate reverts and fails the run. Promotion needs an admin-authored PASS review. Scripts may promote only in a project where `forge.scriptPromote.<projectId>` is `"true"` (off by default); approve, override-gate and waive-policy stay for the app. Every promote comment records who did it (`in the app` or `with a script`). The `X-VibeOps-Client: app` header is a rule for honest scripts and a record, not a wall: a program running as the same user can send it too.

```mermaid
flowchart TB
  T["Ticket (open)"] --> PLAN["Plan stage<br/>composePlanPrompt + PLAN_ONLY<br/>posts plan comment, status=planned"]
  PLAN --> WORK["Work stage (status=in_progress)<br/>ensureSandbox: git worktree add<br/>agent runs in sandbox, no git commit"]
  WORK --> SENT{"Sentinel detectAndRestore()<br/>listed sensitive files"}
  SENT -- "a listed file changed" --> FAIL["Run failed<br/>bytes restored, bounce to planned"]
  SENT -- "clean" --> DEPS{"Deps-leak guard<br/>detectDepsLeak()"}
  DEPS -- "wrote through shared node_modules" --> FAIL
  DEPS -- "clean" --> COMMIT["forgeCommit<br/>supervisor commits to forge/&lt;id&gt;<br/>posts report, status=review"]
  COMMIT --> CHECKS["Checks<br/>runChecks in sandbox: typecheck + tests"]
  CHECKS --> POL{"Protected-path policy<br/>evaluateProtectedPaths(diff)"}
  POL -- "touched harness/config/audit<br/>no ALLOW-PROTECTED" --> VIOL["Automatic Critical<br/>promotion blocked until waived"]
  POL -- "clean" --> REV["Review stage<br/>composeReviewPrompt on git diff HEAD...forge/&lt;id&gt;"]
  VIOL --> REV
  REV -- "VERDICT: FAIL" --> PLAN
  REV -- "VERDICT: PASS" --> HUMAN["Promote<br/>promoteSandbox: git merge --no-ff"]
  VIOL -. "blocks" .-> HUMAN
  HUMAN --> MERGED["Merged into base repo"]
```

```mermaid
pie showData
    title Tickets promoted through the forge, by repository
    "VibeOps (this repo)" : 270
    "monorepo (450k-line ERP)" : 234
    "LibreAscent" : 11
```

```mermaid
pie showData
    title Forge run outcomes, 1,146 runs
    "Failed (worker error, stall, guard)" : 412
    "Rejected by review" : 297
    "Passed review" : 279
    "Interrupted (restart)" : 110
    "Stopped by a human" : 47
```

*Data provenance: promoted tickets are `forge: promote` merge commits in each repository's git history, 2026-07-14 to 2026-11-11. Run outcomes come from the live run log, 2026-10-14 to 2026-11-10, across VibeOps and monorepo.*

**Cross-model economics & budget caps.** Optimize costs by combining multiple models across the forge loop. Run work against open-weights models locally while relying on frontier models for review. Apply budget caps to ensure runs never spiral out of control.

**Append-only audit trail & verification.** Every mutation is attributed to the actor that made it. The audit trail answers exactly "which agent did this," providing full visibility and doctor/verification capabilities.

**Ticketing & Knowledge (RAG).** Supporting infrastructure for your agents:
- **Ticket queue:** Real transactions, optimistic concurrency (409s instead of clobbering), tracking multi-step work as items other agents can see.
- **Knowledge that survives sessions:** A pgvector index over three layers, searchable through one `search_knowledge` tool from any connected agent:

- **Your vault**: `~/.vibeops/vault` is created on first run and indexed automatically. Drop markdown or PDF files in, or open it as an Obsidian vault (Obsidian is optional; any editor works). Point one setting at an external vault instead if you have one.
- **Notes**: a writeable document workspace (titled, versioned, audited, soft-deleted) agents use to persist decisions and gotchas.
- **Session memory**: transcripts from Claude Code, claude-mem, Codex, and Antigravity are ingested so what one agent did is retrievable by every other agent. Claude Code and Codex transcripts are read append-only from a per-file cursor, so indexed history survives compaction, `/clear` and the agent's own transcript cleanup.
- **Chat memory**: every finished answer puts its chat into the index under the chat's project, so conversations become retrievable knowledge without anyone saving anything. A chat without a project is found only in the search over all projects.

**Zero-key by default.** Embeddings run on this computer with one local model, voyage-4-nano, so knowledge search works out of the box with no API key. The model is downloaded once (about 243 MB). It runs in its own process, uses about 700 MB of memory while it works and steps back for other programs; only your questions go first. A Voyage key is optional. With it, the text of notes, documents, indexed sessions and chats is sent to Voyage (`voyage-4-large`, `voyage-4` or `voyage-4-lite`) for better vectors. Search questions are never sent: they are always embedded on this computer. When Voyage fails, the local model does the documents at once, and search covers both. After an update from an older version, old parts are converted in the background, with a key through Voyage. Until then only exact words find notes and documents of that time, and nothing finds old session text.

**One-click agent connection.** VibeOps serves MCP over streamable HTTP from the same process. The MCP settings card writes Cursor and Gemini configs for you (with a backup of anything it touches) and hands you a ready `claude mcp add` command for Claude Code.

**Per-agent identity and roles.** The bootstrap owner key is admin; mint a member key per agent from the Actors card. Members get the full collaborative work surface; only admins touch settings, provider keys, filesystem indexing, config writes, or key minting. The audit trail answers "which agent did this."

**Honest observability.** The Usage screen shows each coding agent's signed-in account and its real token usage, read from local session logs. It also tells you what VibeOps cannot see (provider-side quotas and reset limits). No fabricated dashboards.

## What it costs, measured

VibeOps is built through its own pipeline and used daily on other codebases, so these are
real numbers rather than a demo project's.

- **515 tickets promoted** through plan -> sandboxed work -> review -> promote,
  across three repositories, 2026-07-14 to 2026-11-11:

  | Repository | Promoted tickets | Average change per ticket |
  |---|---|---|
  | VibeOps (this repo) | 270 | 5.5 files, +281/-22 lines |
  | monorepo (450k-line ERP) | 234 | 24.7 files, +499/-119 lines |
  | LibreAscent | 11 | 4.4 files, +158/-46 lines |

- **1,146 forge runs on 300 tickets** in the live run log (2026-10-14 to 2026-11-10).
  286 tickets reached review; **133 of them (46.5%) did not pass the first one** and went
  back for rework, across 297 failed reviews in total.
- **$558.84 of work-stage spend at Anthropic API list prices**, as reported by the
  Claude Agent SDK lane over the same window. A ticket that passed its first review cost
  a median $0.51 of work; one that needed rework cost a median $2.71.

Read that 46.5% carefully, because it is the number most likely to be oversold. It is the
rate at which the review gate sent work back, not a proven defect count. A model
reviewed the diff and asked for changes; sometimes it was wrong. What it does show is
that nearly half the time, the first thing the pipeline produced was not the thing that
got merged. The controlled comparison against an unsupervised agent is the replay in
[Why choose VibeOps](#why-choose-vibeops).

**Dollar cost is exact on one lane only.** Until 2026-08-12
this project was not measuring it. Headless CLI agents report no token counts, so usage
was estimated from the length of the model's *output* alone, ignoring the prompt, which
on a plan stage carries the ticket, the retrieved knowledge and the repo context and
dominates the total. The same figure fed the per-ticket and per-day budget caps, so those
caps were enforcing against a number that did not mean anything. The estimate now counts
the prompt, and the SDK lane's token count now includes cache reads it was previously
dropping.

**If you had already set `ai.budget.perTicketTokens` or `ai.budget.perDayTokens`, raise
them.** Those caps are enforced against the number described above, which used to be far
too small, often by more than an order of magnitude. A limit that never fired before may
now stop a run part-way through a ticket, which surfaces as a 409 refusing to start the
next stage. The caps did not get stricter; they started being real. Genuine per-call token and dollar figures still exist only on the lane whose
API reports them (the Claude Agent SDK), which is why the spend above covers that lane's
work stage and nothing else. Plan and review run on CLI lanes that report estimates.

## What is actually guaranteed

Worth being precise about, because "supervised" can be read as a stronger promise than
the one being made.

- **The promote route is the hard gate for merges.** Promote
  merges a sandbox only when the ticket has an admin-authored PASS review and a non-empty
  sandbox diff. The protected-path policy also blocks it until waived. By default only
  requests from the app (`X-VibeOps-Client: app` with a human admin key) may promote; a
  script (missing header, or any `agent` key) gets 403 unless `forge.scriptPromote.<projectId>`
  is switched on (`"true"`) in the project settings. Approve, override-gate and
  waive-policy refuse scripts in every case. Every promote comment records whether it was
  done `in the app` or `with a script`. The header is a rule for honest scripts and a
  record, not a wall: a program running as the same user can send it too.
- **Checks are mechanical.** Typecheck and test commands run concurrently with the
  review, and a failing check forces `VERDICT: FAIL` no matter what the reviewer
  concluded. The reviewer cannot talk a run past a red check.
- **The reviewer is a model reading a diff.** It catches a great deal (46.5% of tickets
  went back at least once), and it is also wrong sometimes, in both directions.
- **The sandbox is a git worktree, not an OS jail.** A work agent's shell is not
  kernel-confined. A sentinel snapshots a short list of sensitive files before the run and
  restores them after. The list is `relay.json` and `credentials.json` under the VibeOps
  home folder, and on Windows the installed `server.mjs`. The `forge.sensitivePaths`
  setting can change the list. It also watches the git hooks of the repo and the git config
  keys that can run commands, because a worktree shares them. It compares after the work
  stage and again when the run ends. The sentinel does not watch any other path, so writes
  elsewhere outside the worktree are not caught. This is detection and repair, not
  prevention.
- **Shell commands pass a parsing firewall first.** On the Claude Agent SDK, Claude Code
  CLI and Gemini (agy) work lanes, every shell command a work agent runs
  is parsed (quotes, heredocs, `$(...)`, `sh -c`, `eval`, `find -exec`, npm scripts)
  and checked before it runs: pushes, publishes, deletes outside the workspace, remote
  shells and downloads piped into a shell are refused. On a 340-command red-team set it
  blocked 257 of 257 destructive commands with no false positives, and 65 of 66 on a
  held-out set (the old regex list blocked 42.8% and 36.4%). If the check itself fails,
  the command is refused. On agy the check runs as a `.agents/hooks.json` hook the forge
  writes into each work sandbox and removes before commit; agy blocks the command if the
  hook is missing, but would run it if the hook exited without printing a decision, and
  the app says so at pipeline start. codex relies on its own OS sandbox and kimi has no
  command guard. A script the agent writes and then runs is outside the firewall's view,
  which is what the sentinel is for.
- **VibeOps never pushes code.** It commits inside sandboxes and merges into your local
  branch on promote; `git push` stays yours. The separate, opt-in issue-tracker
  connectors are the one thing that talks outward, and only if you bind a repo and supply
  a token: they mirror tickets to GitHub issues over the REST API. No code leaves.

## The desktop app, in practice

What a day in the app looks like. Every feature below is shipped and test-covered:

**First run.** Two steps: name your first project, then say who does the work. A setup wizard detects your installed agent CLIs (via preflight probes of each binary) and writes a starter `relay.json` with only the agents that actually work. Without any, a model on your computer or an API key is enough for the chat and for the whole pipeline. It ends in the chat. Folder fields use a native folder picker everywhere, with no path typing required.

**Projects as tenants.** Each project binds to its own repository; tickets, forge runs, and connections scope to the active project, with an all-projects view across them. Point "Import from folder" at a directory of repos and every git repo inside becomes a project in one click.

**The Forge screen.** Select a ticket, read its full spec (editable in place, version-guarded), pick agents and exact models per role, or leave everything on Auto and let the router pick by your cost strategy. While a run is live you watch the narrated console plus a sandbox-activity panel showing files changing in real time with add/delete counts. When it settles: a side-by-side per-file diff viewer with a plain-English "Explain changes" summary generated by the cheapest capable model (cached, so it costs tokens once), the reviewer's verdict, and a model-verification badge telling you whether the CLI actually used the model you requested. Promote merges. Request changes posts your text as a `CHANGE REQUEST:` comment and moves a review ticket back to planned. Promote is impossible mid-run or on an empty sandbox: the gates fail closed.

**Council intake.** Instead of writing tickets by hand, describe the idea and a three-persona council (believer, investor, skeptic) debates it; a chairman verdict rates it, asks clarifying questions, and only creates the ticket once it has a real spec. Failed sessions resume from the round that died instead of re-paying for the rounds that finished.

**Chat.** Tell an agent what should be done, and it does the work: it reads the project, changes files, runs commands, looks at the result and goes on until the task is complete. Any agent or model you have set up can do this: Claude (Agent SDK or Claude Code), Codex, Antigravity, API models, and models that run on your own computer. API and local models use VibeOps' own agent loop with tools for files, search, commands, programs that keep running, skills, web search and helper agents.

- **Your project stays untouched.** Each chat works in its own copy (a git worktree). You see the change under every answer, take it back with Undo, and bring it into the project with Take over. Several chats can work on one project at the same time.
- **You decide how free it is.** Read only, Ask first, Edit freely, Work freely. "Ask first" shows a card with the change or the command itself. The command firewall holds at every level.
- **A web page cannot give orders.** When a chat has read foreign text, every change and every unknown address is asked for again, at every level, until you trust the chat again.
- **You see what happens.** Steps in plain words, a graph of the turn with helper agents and Forge runs, a line under each answer with time, tokens per second and model, a ring that shows how full the context window is, and a file panel with tree, search and changes.
- **Bigger work becomes a ticket.** The agent proposes it as a card, Build starts the Forge, and the result comes back into the chat.

You can go on typing while an answer runs, edit a question and send it again, or let another agent answer. Long chats are summarised before the window is full. A notification tells you when a chat needs you while VibeOps is in the background. What an agent wants to keep (a rule, a decision, a ticket) appears as a card, and nothing is saved before you click. The answer is stored while it is written, so a restart loses three seconds at most. Chats are part of the backup.

**Browser extension.** A Chrome MV3 extension (`vibeops-browser-extension.zip` on every release, or Load-unpacked from `extension/`) that registers with your local server and executes action batches: accessibility-tree snapshots and element reads work out of the box, and the mutating verbs (click, type, select, press) unlock per origin via explicit `act` grants you add in Settings. Enforcement is dual: the server refuses ungrated mutating batches (403 with the exact setting to add), and the extension independently refuses when the page origin doesn't match the granted one. Page-derived text is data, never instructions.

**Recovery without curl.** Right-click any run for a state-aware menu: Stop while it's in flight (keeps the sandbox and commits), Resume when it died recoverably, Retry from the plan. A rejection shows a one-sentence `REASON:` on the run card, and Continue launches a rework in the same sandbox with the reviewer's findings handed to the worker verbatim, with no replanning and no re-paying for the work that already passed. Run History shows per-stage timings ("plan 7m / work 10m / checks 2m / review 5m") so latency arguments happen with numbers.

**Agent doctor.** Settings shows per-agent health: binary present, probe passing, authentication detected. A renamed binary or expired login is a red dot in the UI, not a stalled run an hour later. Pipeline starts warn (or refuse, for unspawnable binaries) based on the latest probes.

**Prompt lessons.** A capped, redacted lessons document is injected into every plan stage: hard-won rules like "atomize tasks to transcription", "reuse before writing", "never provision infrastructure", "targeted tests only in the work stage". Measured effect: planners refuse contradictory tickets instead of planning them, and cheap work models clear review because the plan already did the thinking.

**Safety rails.** Untrusted text (ticket bodies, synced comments, RAG content, diffs) is fenced as data-not-instructions in every composed prompt, and an injection-corpus test proves forged verdict strings can't unlock the gates. Budget caps (per-ticket and per-day tokens) refuse pipeline starts past the limit unless explicitly forced. Exports (ticket briefs for NotebookLM and similar) pass through secret redaction. Redaction covers `sk-` and `pa-` keys, `Bearer` tokens, JSON fields named `apiKey`, `api_key`, `token` or `secret`, and the values of environment variables named `*_PASSWORD`, `*_TOKEN`, `*_SECRET` or `*_KEY`. Other secret formats are not covered (`src/forge/redact.ts`).

## Install (one file)

Download the file for your system from the [newest release](https://github.com/M-Umar-Hameed/VibeOps/releases/latest) and open it. The programs are not signed yet, so your system asks once whether you trust them.

| System | File | When your system asks |
|---|---|---|
| Windows | `VibeOps_..._x64-setup.exe` | **More info**, then **Run anyway** |
| macOS (Apple silicon) | `VibeOps_..._aarch64.dmg` | **System Settings > Privacy & Security > Open Anyway**. When macOS calls VibeOps damaged, run `xattr -cr /Applications/VibeOps.app` in the Terminal |
| Linux | `VibeOps_..._amd64.deb` or `.AppImage` | nothing |

Or build it yourself:

```bash
npm run build:sidecar          # bundles the server + portable Node (sha256-verified)
cd app && npm run tauri:build  # requires Rust
```

First launch self-creates everything: an embedded Postgres-compatible database (PGlite with pgvector), an owner API key at `~/.vibeops/credentials.json`, and your vault. The app spawns its own bundled server on `127.0.0.1:41787`, or attaches if one is already running. The installed server also still answers on 8787, the port until December 2026, so older connections keep working. Quitting in the tray stops the app and its server. VibeOps starts with your computer and waits in the tray; switch that off in the startup settings of your system and it stays off. After a crash the installed app is started again within a minute by a hidden Windows task named VibeOps and your user name; after Quit it stays off until you start it or sign in to Windows again. `~/.vibeops` is never touched by install or uninstall.

## Quick start (from source)

Node 20+ is the only prerequisite for standalone mode:

```bash
npm install
npm run dev    # REST API on :41787 - embedded DB, migrations, bootstrap, vault, all automatic
```

The desktop app auto-detects credentials. `~/.vibeops` is the single backup unit: copy the folder to back up; restore it before first run on a new machine. With `VIBEOPS_HOME` set there are two folders to copy: `.vibeops` under it and `~/.vibeops`. Treat `credentials.json` like `~/.ssh`.

**Quit VibeOps in the tray and wait until the icon is gone before you copy that folder.** The embedded database is
single-writer and has no inter-process locking, so a second process opening
`~/.vibeops/data` while the app is running corrupts it, not the copy, the original. This
is not theoretical: it destroyed this project's database three times in one day, every
time by running a backup or a probe script against a live server. A killed process loses
nothing (the write-ahead log replays on restart), a power cut can; a concurrent open is
not safe. The data directory now
takes an OS-held exclusive lock on open (released by the OS when the process dies, even on
a hard kill) and a second opener is refused rather than admitted, and
`npm run backup` reads `postmaster.pid` and refuses to run while a live process holds the
directory. A manual `cp -r` still has no guard, so the advice above stands.

Useful scripts: `npm run ingest:sessions` (index recent agent sessions), `npm run ingest:watch` (standalone vault watcher), `npm run mcp` (stdio MCP server for external-Postgres setups), `npm test`.

`npm test` picks its own lane: with the test Postgres up (`npm run db:up`) it runs the parallel suite, each file with an empty database of its own; with it down it either falls back to a serial run against a throwaway embedded PGlite (`VIBEOPS_TEST_EMBEDDED=1`) or exits in seconds with the command to fix it. It never hangs hunting for a database. The embedded lane refuses to touch `~/.vibeops`, so a test run can never open the live app's database.

## Connect an agent

VibeOps serves MCP at `http://127.0.0.1:41787/mcp` (streamable HTTP, bearer-key auth with the same key as REST). From the app: Settings > Connect an agent, then the connect card writes Cursor/Gemini configs one-click and gives Claude Code users a copy-paste command. For scripting: `GET /mcp/config` returns the MCP address and a placeholder Claude Code command (no key); `GET /mcp/command` (admin) returns the full command with the shared key; `POST /mcp/install` performs the write.

Give each agent its own key (Settings > Local server > Actors) so the audit trail can tell them apart. Each CLI lane wired through the MCP card gets its own member key (`mcp-<program>`, stored as `mcp.<program>.laneKey`); Claude Code and hand-connected clients use `mcp-lanes` (`mcp.laneKey`). An admin key never ends up in a config: an admin caller gets the lane's member key. Clients that were connected with an older version can still hold the owner's admin key, so connect them again once.

During a Forge run, the plan and review stages of Claude Code and Codex lanes do not get the lane key or the owner key. They get a random per-stage token held in memory only (`VIBEOPS_STAGE_KEY`), accepted only by `/mcp`, dropped when the stage ends, fails, or stops, and limited to seven read tools (`search_knowledge`, `read_source`, `get_ticket`, `get_ticket_history`, `search_tickets`, `list_notes`, `list_projects`) scoped to the run's project by default. The work stage gets no VibeOps tools. agy keeps whatever its own settings give it. Interactive sessions also get `continue_session`: without `ref` it lists recent sessions and why they stopped; with `ref` it hands over your messages, the last summary, the last answers, changed files, and running background commands from disk.

Make agents actually use the shared brain: add a few lines to your agent instructions (CLAUDE.md / AGENTS.md / GEMINI.md): search knowledge before starting, save decisions after finishing, track multi-step work as tickets. This repo's `AGENTS.md` has the canonical block.

## Agent pack

This repo doubles as a Claude Code skills marketplace: `vibeops-pack/` packages the ticket, knowledge, forge, SDD, and ponytail conventions above as installable skills. From the VibeOps app: Settings > Plugins > Add marketplace, then paste this repo's URL, or a local path if you're running from source. Install any of the `vibeops-*` skills and it lands in `~/.claude/skills/<name>`, where Claude Code and Forge's `/`-autocomplete pick it up natively.

## Auto-priming

Give a fresh agent session a head start instead of starting cold. Two hook scripts do it:

- `scripts/prime.mjs`, at the start of a session, calls `GET /prime` and prints the newest handoff of the project, its rules and the five newest decisions, at most 4,000 characters. With an argument (`node scripts/prime.mjs "payment retries"`) it prints the most relevant knowledge for that query instead.
- `scripts/recall-hook.mjs`, at each prompt, calls `GET /recall` and prints the rules, decisions and knowledge for that prompt.

Both scripts are in the source folder, not in the installed app. From a clone of this repository, put them into Claude Code (`SessionStart` and `UserPromptSubmit` in `~/.claude/settings.json`) with:

```bash
node scripts/install-hooks.mjs
```

They read the credentials from `VIBEOPS_CREDENTIALS`, else `VIBEOPS_HOME/.vibeops/credentials.json`, else `~/.vibeops/credentials.json`. The project is the one whose folder holds the session's working directory; set `VIBEOPS_PROJECT` to force one. When the server does not answer within 3 seconds they print nothing. Any agent with its own hook system can call the same scripts. `/prime` and `/recall` are member-level and read-only, so no admin key is required.

## Cross-model pipeline (relay)

Ticket work has three roles: plan, work, review. Each can run against a different agent or model, so the expensive reasoning model touches a ticket only twice (writing the plan, then reviewing the diff) while a cheap or local model grinds through the actual implementation loop in between.

- **plan**: reads the ticket and relevant knowledge, posts a `plan` comment, moves the ticket to `planned`.
- **work**: claims a `planned` ticket (optimistic-locked: two workers racing for the same ticket never both claim it), implements the plan, posts a `report` comment, moves the ticket to `review`.
- **review**: reads the plan, the report, and the real `git diff`, then closes the ticket on `VERDICT: PASS` or bounces it back to `planned` with findings on `VERDICT: FAIL`.

### Quickstart

Create `~/.vibeops/relay.json`:

```json
{
  "workdir": "D:/Github/myproject",
  "agents": {
    "fable": { "cmd": ["claude", "-p", "{promptFile}"], "roles": ["plan", "review"] },
    "codex": { "cmd": ["codex", "exec", "--oss", "--sandbox", "workspace-write", "-C", "{workdir}", "{prompt}"], "roles": ["work"] }
  }
}
```

`codex exec --oss` runs the work loop against a local open-weights model through Codex's own runtime. You don't need Ollama installed until you want `work` on a model Codex doesn't bundle.

Run one pass per role:

```bash
npm run relay -- --role plan --agent fable
npm run relay -- --role work --agent codex
npm run relay -- --role review --agent fable
```

Add `--watch` to poll continuously instead of running once, and `--ticket <id>` to target a specific ticket instead of the oldest one in that role's queue.

### Adding another AI provider

Any CLI that takes a prompt via argv or stdin and prints its answer to stdout can be a relay agent. Claude Code, Codex, and Antigravity are just the ones VibeOps ships with detection for. To add another (Kimi CLI, ollama running Llama, anything else), add an entry to `~/.vibeops/relay.json`:

```json
{
  "agents": {
    "kimi": { "cmd": ["kimi", "-p", "{promptFile}"], "roles": ["work"] },
    "llama": { "cmd": ["ollama", "run", "llama3", "{prompt}"], "roles": ["work"] }
  }
}
```

`cmd` is a placeholder. Substitute the real binary and flags for whatever CLI you're wiring in. `{prompt}`, `{promptFile}`, `{workdir}`, and `{model}` are substituted per the rules in [Quickstart](#quickstart). Binaries with no built-in auth detection (i.e. not `claude`/`codex`) show "auth: unknown" in Settings > AI Models > Accounts. That is expected, not an error. Authenticate the CLI however its provider expects, then confirm with "Run checks".

### Security note

`relay.json`, including the exact command each agent runs, lives in a local file. It never enters the settings table, and no API response returns it. The API can change roles, models, accounts and local lanes in that file. It cannot change the command templates of existing lanes.

That does not mean an admin key cannot reach the shell. An admin key can set the `forge.checks` setting, and forge checks run as shell commands. Keeping `relay.json` out of the database does not close that path.

## Architecture

```mermaid
flowchart TB
  UI["Tauri desktop shell<br/>React UI"] <--> API["Node sidecar<br/>Hono API on :41787"]
  API --> DB[("PGlite + pgvector<br/>~/.vibeops/data")]
  API --> KN["Knowledge<br/>vault - notes - sessions - repo docs"]
  API --> RELAY["Relay"]
  RELAY --> C1["claude"]
  RELAY --> C2["agy"]
  RELAY --> C3["codex / kimi"]
  KN --> DB
```

```text
Desktop app (Tauri)  --+
Claude Code / Cursor --+-- REST + MCP --> one service layer --> Postgres (truth: tickets, notes,
Codex / Gemini ------+    (bearer keys,      (transactions,       events, settings, actors)
                          admin/member       audit, 409s)          |
                          roles)                                   +--> pgvector (rebuildable
                                                                        projection: vault, notes,
Vault watcher -------- markdown / PDF ----------------------------------  session transcripts)
Session ingestion ----- Claude Code / claude-mem / Codex / Antigravity -+
```

```mermaid
flowchart TB
  subgraph HOME["~/.vibeops (single backup unit)"]
    DATA[("data/<br/>PGlite + pgvector")]
    VAULT["vault/<br/>markdown + PDF"]
    SBX["sandbox/&lt;ticketId&gt;/<br/>git worktree on branch forge/&lt;ticketId&gt;<br/>node_modules linked from base repo"]
    CRED["credentials.json + relay.json<br/>(sentinel-protected)"]
  end
  subgraph DBGRP["PGlite embedded (or external Postgres via DATABASE_URL)"]
    TRUTH[("Truth tables<br/>tickets, notes, events,<br/>settings, actors, forge_runs")]
    VEC[("pgvector index<br/>rebuildable projection")]
  end
  DATA --- DBGRP
  VAULT --> VEC
  NOTES["Notes workspace"] --> VEC
  SESS["Session transcripts<br/>Claude Code / claude-mem / Codex / Antigravity"] --> VEC
  REPO["Repo docs"] --> VEC
  TRUTH -. "rebuild" .-> VEC
  BASE["Base repo (project workdir)"] -- "git worktree add" --> SBX
  SBX -- "promote: git merge --no-ff" --> BASE
```

- **Truth vs. retrieval:** authoritative records live in Postgres tables; pgvector holds embeddings, a projection you can always rebuild, never the sole record.
- **Database seam:** `DATABASE_URL` set means external Postgres; otherwise an embedded PGlite database in `~/.vibeops/data`. Same code, same migrations (additive-only, run at boot).
- **One code path:** REST and MCP both route through the same service layer, so every mutation lands in the same audit trail no matter who made it.
- **Push, not poll:** the server publishes run and ticket changes on an SSE stream at `GET /events`; the UI holds one `EventSource` and invalidates queries from it. The polling endpoints remain as the fallback the client uses when the stream is disconnected.
- **Runs outlive the server:** stage agents are spawned detached with stdout going straight to `~/.vibeops/runs/<runId>.log`, so restarting the API doesn't kill an in-flight agent or lose its output. Each run persists its pid, log path and a run token; boot currently still marks surviving runs interrupted and offers them for resume, with reattachment to a verified live child in progress.

## Security model

Local-first, single trust boundary. The embedded server binds loopback only. Every request except `/local-llm/*` needs a bearer key. `/local-llm/*` accepts loopback callers without one. Keys are stored as sha256 hashes. Admin and member roles gate host-touching operations (settings, provider keys, filesystem indexing, MCP config writes, key minting, session ingestion). Written client configs and `credentials.json` hold plaintext keys with owner-only file permissions, the same trust level as `~/.ssh`. Portable Node downloads are verified against the published sha256 manifest; the local embedding model is pinned to a specific revision.

Session ingestion indexes conversation text from your own machine. Tool output is stripped, but secrets pasted directly into chats can be indexed, so treat the knowledge base accordingly.

External Postgres mode is different. It listens on all interfaces and serves plain HTTP. See the next section before you expose it.

## Advanced: external Postgres

```bash
export DATABASE_URL="postgresql://user:password@localhost:5433/vibeops?jit=off"
npm run db:vector && npm run db:push && npm run db:vector:index
npm run dev
```

`jit=off` stops Postgres from compiling each search before it runs it; in our tests that took most of the time of a search.

Run the `db:vector`, `db:push` and `db:vector:index` line again after every update, because external mode does not change the database at boot.

External mode serves all interfaces (for LAN/VPS use) and does not auto-bootstrap. Its API traffic is plain HTTP with no TLS, and keys travel in the `Authorization` header in clear text. Put a TLS proxy or a VPN in front of it before it leaves the host. The database connection uses `DATABASE_URL` as given; the code does not force TLS. The stdio MCP server (`npm run mcp`) is the right transport when agents run on a different machine than the server.

## Knowledge ingestion details

The vault watcher indexes `.md` and `.pdf` (PDF via a JVM-backed converter; it needs Java 11+, and without it PDFs are skipped with a warning). Files are hash-gated (unchanged files cost nothing on re-index) and deletions leave the index. Session ingestion (`npm run ingest:sessions` or the Sync button in the app) covers the last 30 days by default (`SESSIONS_SINCE_DAYS`). Claude Code/Codex transcripts are ingested append-only via a per-file byte cursor (earlier chunks are never removed as a session grows), auto-sync catches up on the days since its last completed sweep (max 30), and all sources are safe to re-run. Run anything with `EMBED_PROVIDER=fake` for a no-network dry run. Long actions (session sync, Index docs, vault sync, clear knowledge, delete project, tracker sync) run as background jobs: add `?async=1` to get `202 { jobId }` and poll `GET /jobs/:id` (state, phase, done/total, result or error); `GET /jobs?active=1` lists running jobs including auto-sync sweeps; `POST /jobs/:id/cancel` stops session ingest or index-repo between docs; without `?async=1` the endpoints still wait and return the result as before.

## Native folder picker

Browse buttons next to every folder-path field use the Tauri dialog plugin, bundled by default, so no setup is needed. Picking a folder fills the field; typing the path directly still works.

## Review any change

Run the Forge's review (mechanical gate, project checks when `forge.checks.<projectId>` is set, and the read-only reviewer) on any git folder without creating a ticket. Your working tree, index, branches, and worktrees are never changed: checks and the reviewer run in a detached copy that is removed when the review ends.

```bash
npm run review -- --path /path/to/repo --base main --task "what this change should do"
```

Options: `--path <dir>` (default: current directory, made absolute before sending), `--base <branch|commit>` (default: `vibeopsbase`, nearest branch, else `HEAD` when uncommitted changes exist), `--task <text|file>` (files are read by the command), `--model <lane::model>` (default: `forge.defaultModel.review`), `--no-model` (gate and checks only), `--json` (one JSON object), `--local` (open the database directly instead of asking the running server). Exit codes: `0` for `PASS`, `1` for `FAIL`, `2` when the review could not run.

When a VibeOps server answers `GET /health` within one second (address and admin key from `VIBEOPS_CREDENTIALS`, `VIBEOPS_HOME/.vibeops/credentials.json`, or `~/.vibeops/credentials.json`), the command sends `POST /forge/review?async=1`, waits for the job via `GET /jobs/:id`, prints one `phase: <name>` line per phase to stderr, and prints the same text or JSON output. Ctrl+C cancels the job. Only when no server answers (or `--local` is passed) does it open the database itself. `--local` cannot run while VibeOps holds the database. The key is never printed.

Through the server (admin): `POST /forge/review` with `{ path?, base?, task?, model?, noModel? }`; `path` must match the configured workdir, a project `repoPath`, or a git worktree of a registered project (matching `git rev-parse --git-common-dir` after resolving symlinks), and `?async=1` runs it as a cancellable job. Other folders are refused with 400 and instructions to register the project.

## Platform support and release status

Tagged releases (`v*`) build and publish everything in one run: the Windows NSIS installer, the macOS `.app.tar.gz` + `.dmg`, the Linux `.deb`, the browser-extension zip, minisign signatures for every updater payload, and the `latest.json` updater manifest. A fail-fast guard refuses to build if the tag and the app's own version disagree. (A lesson bought the hard way: one release shipped binaries that offered themselves as their own update forever.)

**Windows** is the proven platform: the NSIS installer is self-contained (bundled Node runtime, embedded database, all migrations), closes running instances before upgrading, and the app kills its own sidecar on exit. **The auto-updater is live**: the app checks `latest.json` at boot and asks, with a real native dialog rather than a silent install, before downloading. **macOS** (Apple silicon) and **Linux** (`.deb` and AppImage) are built in the same run. Nothing goes public before the packages of all three systems were installed and opened on real machines and a crashed server came back there (`e2e/installer.mjs`). The macOS app awaits notarization (see `docs/RELEASING.md` for the Gatekeeper workaround).

Remaining caveat: the Windows executable is not Authenticode-signed, so SmartScreen warns on first run.

Connectors: GitLab, Jira, and Asana sync issues/epics into the board (credential-less until you add tokens in Settings); GitHub uses an account-level personal access token with per-project repository binding. NotebookLM is export-only by design (it has no public ingestion API). One click downloads a redacted markdown brief of any ticket or council spec.

## License

[MIT](LICENSE)
