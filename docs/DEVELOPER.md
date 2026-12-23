# VibeOps Developer Notes

This page covers API parameters, offsite backups and database recovery. End users should start with the [User Guide](USER_GUIDE.md).

## Watching Forge runs via SSE
Drivers should wait on `GET /events` event `run.settled` (`{runId, ticketId, status}`) instead of polling `GET /forge/runs`. EventSource cannot send headers, so pass the key as `?access_token=`. SSE has no replay: open the stream first, then GET the current state, GET again after every reconnect, and keep a slow fallback poll (5-10 min). `GET /forge/runs` accepts opt-in `limit` (1..200), `before` (ISO startedAt) with `beforeId` (tiebreak), `status`, `projectId` and `summary=1` (no verification, stage durations or reasons; includes `cause` and `causeDetail`).

## Acceptance test runner
A plan names one acceptance test as `ACCEPTANCE-TEST: <path>::<test name>`. If this line is missing or has a character that is not allowed, the planner gets its plan back once to correct it. Forge runs that test on the base source, where it must fail, and on the work branch, where it must pass. The default runner is vitest. For a project that uses the Node test runner, set `forge.acceptanceRunner.<projectId>` to `node` with `PATCH /settings/forge.acceptanceRunner.<projectId>` and body `{"value":"node"}` (admin route). Any other value means vitest.

## Environment of project checks
Forge checks and acceptance tests run without the secrets of the server. `DATABASE_URL` and every variable whose name ends in `_PASSWORD`, `_TOKEN`, `_SECRET` or `_KEY` are removed (`src/forge/checks.ts`). If a check needs such a variable, set it in the check command.

## Backups and offsite copy
**Covered:** the durable tables: projects, actors, tickets, notes, comments, events, settings.

**Not covered:** embeddings are excluded (rebuildable by re-indexing). The indexed text of sessions exists only in the database and in snapshots.

**Offsite copy:** set `backup.offsiteDir` with `PATCH /settings/backup.offsiteDir` and body `{"value":"H:\\VibeOps-backup"}`. This is an admin route. The value must be an absolute path outside `~/.vibeops`; an empty value turns the copy off (`src/services/offsite.ts:54-60`). After each export it is copied to `<dir>\exports` (24 recent, 30 daily, 26 weekly kept). The newest known-good snapshot is copied to `<dir>\snapshots` (newest 3 kept). Check `GET /system/backup` (admin) for errors and `sameVolume`. A folder on the same drive as the data gives no protection against a disk failure.

**Pruning guard:** old exports are not deleted when the new export looks wrong. That is the case when it holds no tickets, notes and comments, or when any of these three counts is below half of the previous export. The server logs `pruning skipped, suspicious export` with both sets of counts. If you deleted the rows on purpose, no action is needed: the next export compares with the smaller one and pruning continues.

**Restore from an export:** stop the server, then `npm run restore <file>`. The restore runs in one transaction. If any row fails, nothing is changed. Rows whose ticket, note, project or author is not in the export are left out, tickets of a missing assignee become unassigned, and the command prints how many. Keep the export file then: it is the only record of those rows. Projects are matched by key and actors by name, so rows that already exist are reused.

**Restore from a snapshot:** stop the app, rename `~/.vibeops/data` aside, copy the snapshot folder to `~/.vibeops/data`, then start the app.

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

One known-good snapshot (`~/.vibeops/data.good-<ts>`) is taken at boot, unless the last shutdown was
clean and the newest snapshot is recent. The server keeps running during the copy, but requests that
need the database wait until it ends. With a database of several GB that can take minutes. Logical JSON exports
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
