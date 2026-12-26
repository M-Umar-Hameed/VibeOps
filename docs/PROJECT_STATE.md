# VibeOps - what it is, what we set out to build, where it stands

Last updated 2026-12-23. This file describes master at commit `d7b55a2`. This is the one document to read first. It says what the app is for, what the intended scope was, what has actually shipped, and what is still open. Detailed architecture lives in `VibeOps.md`; per-feature designs live in `docs/superpowers/specs/`; the end-user walkthrough is `docs/USER_GUIDE.md`.

## What the app is

VibeOps is a self-hosted agent ops console. The board is a work-order queue for supervised AI coding agents. A human in the desktop app and every agent the owner runs (Claude Code, Codex, Gemini/Antigravity, Kimi, Cursor, anything with a CLI) share one ticket queue, one searchable memory, and one append-only audit trail, reachable over REST and MCP.

The problem it exists to solve: vibecoding with several agents has a coordination problem. Each agent starts cold, re-derives decisions the previous one made, and nothing records who did what. VibeOps fixes the substrate (shared state, shared memory, per-agent identity) and installs as one file with no configuration. It never holds the user's AI provider keys for the agents; each agent runs on the user's own CLI subscription. The one exception, added by choice, is OpenRouter for chat, where the user supplies their own key.

## What we wanted

The owner's standing goals, in the order they were set:

1. **A supervised forge loop.** Plan with the best model, implement with the cheapest model that can do the job, review adversarially, and never merge without a promote step, which needs an admin key. The expensive model touches a task twice (plan, review); a cheap model grinds the implementation in an isolated git worktree.
2. **One memory for every agent.** Tickets, notes, vault documents, session transcripts, repo content and chat all indexed into one searchable knowledge base, and handed back to agents without them having to ask.
3. **Agents as first-class actors.** Per-agent API keys, roles, audit events for every mutation, and a relay so any CLI can take any pipeline role.
4. **A real product, not a dev tool.** A Tauri desktop app with an embedded database, a one-file installer, auto-update, and a non-developer guide. No Docker, no Postgres, no config for the end user.
5. **Dogfooding.** VibeOps builds VibeOps: the pipeline is the way work gets done in this repo, and its own failures are tickets on its own board.
6. **Chat that can act.** A chat surface in the app that uses any model, knows the board and the knowledge base, and can drive the user's browser through an extension.
7. **Memory that speaks first.** Decisions, rules and handoffs that are injected into chat, pipeline stages and the user's own Claude Code sessions before anyone searches for them (the basemode idea, adopted on 2026-08-22).

## Scope, as built

Phases 1 to 4 were the original plan (ticket engine, knowledge/RAG, desktop app, inbound sync). Everything after that came from dogfooding: each gap the owner hit became a spec, a ticket and a shipped slice. The spec directory is the real changelog; the list below is what each area does today.

**Ticket engine and audit.** Tickets, comments, actors with hashed API keys and roles, optimistic concurrency (`version`, 409 on stale writes), append-only `events` for every mutation from REST, MCP, ingest or sync. Project tenants and workspaces. GitHub Issues inbound sync.

**Knowledge and memory.** pgvector index over vault markdown and PDFs, notes, session transcripts from Claude Code / Codex / Antigravity / claude-mem, repo content and chat. One local zero-key embedder (voyage-4-nano) by default. With a Voyage key, documents are embedded by Voyage and questions stay local. Scoped global / project / ticket. `search_knowledge` on MCP and chat. As of 2026-08-22: typed memory (decisions with rationale, domain-scoped rules, handoffs) on the notes table, a `recall` service that fires rules by exact domain and decisions by similarity, injection into every chat lane and into forge plan/work prompts, `/recall` and `/prime` routes for Claude Code hooks with an installer, `save_decision`/`save_rule` tools, background auto-capture after chat turns and work stages, and `*handoff`.

**Forge pipeline.** Plan -> sandboxed work in a git worktree -> checks (typecheck, tests) -> protected-path policy -> adversarial review -> promote (needs an admin key). The sentinel restores a short list of sensitive files if a run changes them; it does not catch other writes (`src/forge/sentinel.ts`). Deps-leak guard; mutation gate; file-set gate (files outside the plan's declared set block automatically); budget caps; run survival across sidecar restarts (pid plus process start time identity; reattach on boot); stall sweep; review chunking for oversized diffs; lessons clause on plan prompts (A/B-tested, deliberately absent on work prompts). Since September: a shell-parsing command firewall replaces the `commandRisk` regex, in front of the SDK lane in-process and in front of the claude and agy CLI lanes as a PreToolUse hook (agy through a sandbox `.agents/hooks.json`), with a standalone copy in `blueprint/`; path-scoped checks plus a global cap on concurrent check suites; a sandbox disk guard that refuses to create a sandbox when the volume is below the free-space floor, throws `DiskFullError` and names `VIBEOPS_SANDBOX_ROOT`; and a structured cause recorded on every run settle (for example `no_changes`).

**Agent relay.** `~/.vibeops/relay.json` declares lanes: `cli` (any command with `{prompt}`/`{model}` placeholders), `sdk` (Claude Agent SDK, tool-capable), and since 2026-08-22 `http` (OpenAI-compatible endpoints, chat plus the plan/review pipeline stages; work is excluded). Live lanes today: claude, claude-sdk, agy (Gemini), kimi, openrouter; codex declared but not installed. Model router with verification levels (parsed model banners where the CLI prints one, best-effort otherwise). Agent doctor checks binaries and sign-in state.

**Council.** Multi-persona intake that interrogates an idea before it becomes a ticket, with awaiting-answers rounds and a chairman spec.

**Desktop app.** Tauri 2 + React 19 over the REST API: board, ticket detail, forge run view with live output and stage timing, chat, knowledge browser, usage, settings (AI models and keys, agents config, browser grants, integrations, MCP one-click install, plugins, workspaces). Embedded PGlite database at `~/.vibeops/data` with snapshots and restore; no Docker for users. Single-file installers for Windows, macOS and Linux with a signed updater manifest, built and published by a tag-triggered workflow with size budgets and a manifest-completeness guard.

**Chat.** Rebuilt in December 2026. The server stores the answer while it is written and hands out text, steps and proposals as events (long poll); stop, time limit, failure and restart are states of the answer, not text in it. Rules, decisions and tickets from a chat are proposals that the owner accepts. Since 26 December 2026 a chat works on files: `src/chat/workspace.ts` makes a copy per chat (worktree, branch `vibeops/chat-<id8>`), `src/chat/gate.ts` decides every change and command (levels read, ask, edit, free; the mark for foreign text; questions that wait for the owner), `src/chat/work.ts` makes a checkpoint per answer. Lanes: Agent SDK and Claude Code (`src/chat/agent.ts`), API and local models in the own agent loop (`src/chat/loop.ts`, tools in `file-tools.ts`, `program.ts`, `web.ts`, `helper.ts`, `skills.ts`), Codex in its own sandbox, agy through its hook and `POST /chat/gate`; other programs only read. The Forge can use the same loop for a local lane (`"loop": "own"`, `src/relay/loop-agent.ts`). `e2e/chat.mts` tests all of it in a browser. Memory block injected on every lane. Chats are in backup and restore. A claude or codex chat turn gets its own VibeOps entry with the turn's id in a header, so the calls of other MCP clients are not taken for calls of the chat. Known limits: agy, gemini and kimi do not send that id and are known by the actor of their key, so another client with the same key counts as the chat while it answers; codex has no way to refuse single files.

**Browser extension.** MV3 Chrome extension linked to the sidecar with an origin-scoped grant model (read free; act requires a per-origin grant the agent cannot self-issue; refusals name the exact setting). Verbs: snapshot (accessibility tree with refs and geometry), read, click, type, select, press, navigate, clickAt, screenshot, set-of-marks (numbered boxes on a screenshot so any model, vision or not, can pick a target), tabs, newTab, switchTab. Heartbeat via a 30 s alarm so the worker survives Chrome's idle kill; the options page only claims LINKED when the server confirms the session. Playwright e2e runs it in real Chrome against the live sidecar.

**Operations.** Pipeline overhead measured (work stage dominates because agents run full suites; review is 0 to 1 min); the optimization plan (quick wins and structural tiers) is complete, including the 500 MB sidecar payload cut and the run-survival chain. Test lanes: parallel Postgres slices when Docker is up, serial embedded PGlite otherwise; a shared-stack safety fix so a sandbox can no longer destroy the test database. The supervision-vs-bare-agents audit behind the README's why-choose numbers is `docs/evals/2026-11-09-supervision-vs-bare-agents.md`.

## What we have achieved, by the numbers

- 1314 commits over 129 days; tags v0.1.0 through v0.2.1. The app version is stamped from the tag by `.github/workflows/release-build.yml`; the committed version fields (`package.json`, `app/package.json`, `tauri.conf.json` at 0.1.8, `Cargo.toml` at 0.1.0) lag the tags and were left alone pending an owner decision.
- Test suite: not run in this update. No pass or fail claim is made for commit `d7b55a2`.
- 34 design specs under `docs/superpowers/specs/`, each implemented through the forge or, where the pipeline was too slow for the slice, directly with the same review discipline.
- The board is the record: every incident this project hit (stalled runs, orphaned agents, corrupted embedded DB, release mismatches, extension disconnects, silent chat failures) exists as a ticket with its diagnosis and fix.

## What is open

Tracked on the board, all under the VibeOps project:

- `1421c63f` - owner's future plan: customer notification automation.
- "Red master 1/2" and "Red master 2/2" - board tickets. This update did not re-check them.

Historical, closed on 2026-09-05, all through the forge (plan claude, work agy, review claude): `ec60336d` closed work orders reachable on the Forge screen with per-ticket run history; `137789e4` installer shuts the sidecar down through `POST /system/shutdown` before replacing node.exe; `c98f7617` doctor detects an mcp:true lane with no MCP server registered; `ef1a2bb5` installed skills reach every pipeline lane (the planner sees the catalogue and names up to three, work and review receive their full text). Also landed directly: every child process the sidecar spawns is hidden on Windows (console windows no longer flash and steal focus), and a curated skill pack (seven superpowers skills, frontend-design, mcp-builder) ships in `vibeops-pack` behind a root `.claude-plugin/marketplace.json`, installable from Settings > Plugins.
Process flaws found in the 2026-09-05 audit of the 200 closed tickets, and what changed:

- Reviewers raised syntax or JSX-balance findings by counting hunks in the diff (12 tickets carried a finding later shown false). The review prompt now requires CHECKS output or a quoted compiler run for any compile-class finding.
- Planners stated numbers they had not measured (baseline test counts, line numbers). The plan prompt now requires every number to come from something run or read in the session, else the word unmeasured.
- Worker tool failures (headless permission auto-deny, ENAMETOOLONG, a broken command line) produced empty diffs that still consumed a review round in 19 tickets; those spawn paths were fixed in July. Since 2026-10-25 a work stage that leaves no new commit and no change (EXPORT-TO tickets excepted when .forge/out has files) is short-circuited: the run settles failed with cause no_changes before checks and review. A worker that writes nothing still reaches review. Exception: when the branch has commits ahead of base and no admin PASS made at or after the HEAD commit time, the run goes to review instead (appends `=== FORGE work made no new change; reviewing the existing branch work ===`).
- No UI guideline existed anywhere, so UI tickets took two to three rounds to converge on the app's own conventions. `docs/UI_GUIDELINES.md` now states them and CLAUDE.md/AGENTS.md point every agent at it for `app/` work.
Known limits worth stating plainly:

- Auto-captured rules are written by a model and read by shell-capable agents with no review surface yet. The extractor input is fenced and bounded, but the trust model is "member-level can write memory".
- The code-graph half of basemode (tree-sitter map injected before a file is touched) was deferred on purpose; only the memory half is built.
- OpenRouter can run the plan and review pipeline stages (text-in/text-out, served by a chat completion), but not work: that needs an agent harness that can edit files, which a chat-completions endpoint cannot provide.
- Full desktop control (S2-B style) was rejected by the owner; the browser extension is the automation surface.
- Docker-only tests cannot run in a Docker-less session. Test-suite state: not run in this update.

## How work gets done here

`CLAUDE.md` at the repo root is binding: plan and review on the best model, implement with the cheapest capable model as a subagent, break work into tasks small enough to transcribe, gate every task with a reviewer, mutation-test before promote, and write the least code that works. The forge pipeline is the default vehicle; direct implementation with the same review loop is the fallback when a slice is fully specified and the pipeline's overhead would exceed the work. Nothing is pushed by an agent; the owner pushes and tags.
