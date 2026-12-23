# VibeOps User Guide

## What is VibeOps
VibeOps is a self-hosted operations console that orchestrates your autonomous coding agents through a supervised work-order queue. It provides a shared memory and an append-only audit trail so multiple agents can collaborate on the same tasks without starting cold. Humans and agents work together in a continuous loop of planning, sandboxed execution, adversarial review, and final human promotion.

## Install
Grab the Windows installer (or build from source per [README.md#install-one-file](../README.md#install-one-file)). On your first boot, VibeOps self-creates everything it needs: an embedded PGlite database, your vault, and your owner credentials at `~/.vibeops/credentials.json`. The application spawns a local server on `127.0.0.1:8787`. If you ever uninstall the app, the `~/.vibeops` directory is intentionally left untouched so your data remains safe.

## Connect your agents
VibeOps never asks for your AI provider API keys. You install and sign in to each agent CLI yourself, once, on your machine, through the vendor's own login. VibeOps only invokes those binaries and verifies they work via Run checks. Your usage and billing stay on your existing subscriptions. VibeOps never sees or stores these credentials.

| Agent | Install Command | Login Flow |
| --- | --- | --- |
| claude | `npm install -g @anthropic-ai/claude-code` (or winget `Anthropic.ClaudeCode`) | run `claude` once and follow the sign-in prompt |
| agy | Antigravity CLI installer from the vendor (not on npm) | run `agy` once and follow the sign-in prompt |
| codex | `npm install -g @openai/codex` | `codex login` |
| kimi | `pip install kimi-cli` (or `uv tool install kimi-cli`) | run `kimi` once; the setup wizard stores your Moonshot key locally |

Once logged in, go to **Settings > AI Models > AI Accounts** and click **Run checks** to verify the connection. See [docs/AGENT_CLIS.md](AGENT_CLIS.md) for detailed relay wiring instructions.

Optional: **Settings > AI Models** also has provider API-key fields under *Optional provider API keys*. These are a fallback that VibeOps passes through to a CLI that is not signed in above; the normal path needs none of them and they can stay empty. The separate Voyage key is the one key VibeOps itself uses (for embeddings) and is likewise optional — a local embedder is the default.

## Your first work order
To create your first work order in Forge, type your task description. You can attach context by pasting an image directly or clicking **Attach image**. Click **Create task** to put it in the queue. 

The pipeline orchestrates the task through plan, work, and review stages. Once the agent finishes, review the proposed diff. If the changes look correct, click **Promote** to merge them. Note that Promote unlocks after a passing review; if you click Request changes, the run bounces back and your feedback is injected into the next attempt. For a full walkthrough, see [docs/QUICKSTART.md](QUICKSTART.md).

### Watching Forge runs via SSE
Drivers should wait on `GET /events` event `run.settled` (`{runId, ticketId, status}`) instead of polling `GET /forge/runs`. EventSource cannot send headers, so pass the key as `?access_token=`. SSE has no replay: open the stream first, then GET the current state, GET again after every reconnect, and keep a slow fallback poll (5-10 min). `GET /forge/runs` accepts opt-in `limit` (1..200), `before` (ISO startedAt) with `beforeId` (tiebreak), `status`, `projectId` and `summary=1` (no verification, stage durations or reasons; includes `cause` and `causeDetail`).

## Projects & workspaces
VibeOps organizes work into projects. Use **Add project** to create a new one, or **Import from folder...** to batch-import existing directories. A local git repository badge appears in the Sidebar for projects bound to a repository. You can also click **Initialize git** to create a new repository for an empty project.

## Connect GitHub issues
In the **Integrations** tab, you can bind a project to a GitHub repository by providing a token and setting the Repository to the `owner/repo` format. Click **Sync now** to pull issues into your VibeOps queue. This integration is two-way: closing a ticket in VibeOps will mirror the closure in GitHub on the second sync.

## Knowledge & vault
Each project has its own vault so knowledge never gets entangled across repos. Drop markdown or PDF files into a project's vault (default `~/.vibeops/vaults/<project>`) and they are automatically indexed and scoped to that project — a search run for project A never returns project B's vault content. Override a project's vault path from Settings → Integrations while that project is active.

The original shared vault at `~/.vibeops/vault` still works and is indexed as a legacy shared source visible to every project; new content should go to per-project vaults. To scope a folder of that shared vault to one project, set `obsidian.vault_projects` to a JSON map from top-level folder to project key with `PATCH /settings/obsidian.vault_projects` and body `{"value":"{\"Handbook\":\"vibeops\"}"}`. Mapped folders are then found only in that project (and in unscoped search); unmapped folders stay global. Saving the map moves the indexed files at once, without new embeddings, and answers with the number of moved files. A project key that does not exist is ignored. The system falls back to a local, zero-key embedder if a vault is empty, so knowledge search works immediately without any API keys.

## Troubleshooting
- **Too Many Requests (429):** The VibeOps window is holding a stale VibeOps API key (stored in the app's own settings store), not a provider key. Restart the app to refresh it.
- **Red dot in Agent Doctor:** The CLI is either not installed or not authenticated. Run the vendor login command again.
- **Empty diff on forge run:** This is often caused by missing agent permission flags (e.g., missing `--sandbox` or dangerously flags).
- **Where logs live:** Agent token usage is observed by VibeOps from local session logs, across ALL projects, and surfaced in the UI under Settings > AI Models > Token Usage.
- **Desktop server log:** The desktop app writes the embedded server's output (startup, recovery reports, crashes, database aborts) and one line per server start and exit to `~/.vibeops/logs/sidecar.log` (under `$VIBEOPS_HOME` if set). When it passes 10 MB it is moved to `sidecar.log.1` at the next app start; attach both files when reporting a database failure.

## Database recovery

**Normal operation:** Hard kills (kill -9, taskkill /F, power loss) are survivable. PGlite
0.2.17+ replays the write-ahead log on restart, recovering all committed transactions. A clean
shutdown is preferred (quit or Ctrl+C) but not required for data safety.

**The real danger is concurrent access.** PGlite is a single-process embedded database. If two
processes open the same data directory simultaneously (e.g. running `npm run backup` while the
server is live), the WAL becomes corrupted and recovery fails with `Aborted()`. The backup CLI
now refuses to run if the server is live; never open `~/.vibeops/data` from another tool while
the app is running.

Periodic checkpoints run every 2 minutes by default (tunable via `VIBEOPS_CHECKPOINT_MS`).
These reduce WAL replay time on startup, not data loss (WAL replay already recovers all
committed transactions).

One known-good snapshot (`~/.vibeops/data.good-<ts>`) is taken at boot. Logical JSON exports
run at boot, every 6 hours, a few minutes after writes, and on clean shutdown, into
`~/.vibeops/backups/`. Retention: the newest 10, plus the newest per day for 7 days, plus the
newest per ISO week for 4 weeks. Use `npm run backup` and `npm run restore <file>` for
logical export/restore (only when the server is stopped).

If the app starts in recovery mode (503 "embedded_db_open_failed"), the database was
corrupted by concurrent access or an older PGlite version. To recover using `pg_resetwal`:

1. Stop the app.
2. Copy `~/.vibeops/data` into a Postgres 16 container (`pgvector/pgvector:pg16`).
3. Run `pg_resetwal -f /path/to/data` inside the container against the copy.
4. Copy the repaired directory back to `~/.vibeops/data`.
5. Restart the app.

After a manual `pg_resetwal` + restart, the server logs a `recovery:` line quantifying
discarded rows vs the newest logical export.

The app never deletes or reinitialises your data directory on its own.

## Backups and restore

**Covered:** the durable tables: projects, actors, tickets, notes, comments, events, settings.

**Not covered:** embeddings are excluded (rebuildable by re-indexing). The indexed text of
sessions exists only in the database and in snapshots.

**Offsite copy:** set `backup.offsiteDir` with `PATCH /settings/backup.offsiteDir` and body
`{"value":"H:\\VibeOps-backup"}`. It must be an absolute path outside `~/.vibeops`; empty
turns the copy off. After each export it is copied to `<dir>\exports` (24 recent, 30 daily,
26 weekly kept). The newest known-good snapshot is copied to `<dir>\snapshots` (newest 3 kept).
Check `GET /system/backup` (admin) for errors and `sameVolume`; a folder on the same drive as
the data gives no protection against a disk failure.

**Restore from an export:** stop the server, then `npm run restore <file>`.

**Restore from a snapshot:** stop the app, rename `~/.vibeops/data` aside, copy the snapshot
folder to `~/.vibeops/data`, then start the app.
