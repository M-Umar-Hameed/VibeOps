# VibeOps Developer Notes

This page covers API parameters, offsite backups and database recovery. End users should start with the [User Guide](USER_GUIDE.md).

## Watching Forge runs via SSE
Drivers should wait on `GET /events` event `run.settled` (`{runId, ticketId, status}`) instead of polling `GET /forge/runs`. EventSource cannot send headers, so pass the key as `?access_token=`. SSE has no replay: open the stream first, then GET the current state, GET again after every reconnect, and keep a slow fallback poll (5-10 min). `GET /forge/runs` accepts opt-in `limit` (1..200), `before` (ISO startedAt) with `beforeId` (tiebreak), `status`, `projectId` and `summary=1` (no verification, stage durations or reasons; includes `cause` and `causeDetail`).

## Script promote switch
`POST /forge/tickets/:id/promote` refuses scripts with `403` unless `forge.scriptPromote.<projectId>` is `"true"` (set via `PATCH /settings/forge.scriptPromote.<projectId>` with `{"value":"true"}` or `{"value":""}` to clear; exposed on `GET /projects/:id/settings` as `forge.scriptPromote`). A request is treated as a script when `X-VibeOps-Client: app` is missing or the actor `kind` is `"agent"`. `POST /forge/tickets/:id/approve`, `/override-gate` and `/waive-policy` refuse scripts in both states. The promote comment records `Promoted by <name> in the app` or `Promoted by <name> with a script`. The header is a rule for honest scripts and a record, not a wall: a program running as the same user can send it too.

## Acceptance test runner
A plan names one acceptance test as `ACCEPTANCE-TEST: <path>::<test name>`. A ticket with `FAST-PATH` may name the test file alone: then every test in it must pass, and at least one must fail on the base source. A line that cannot be read refuses the start of such a run, and a run without the line says so in its log and to the reviewer. If this line is missing or has a character that is not allowed, the planner gets its plan back once to correct it. Forge runs that test on the base source, where it must fail, and on the work branch, where it must pass. For the run on the base source the changed files go back, except the tests and what lies beside them in `test/` or `tests/`; when the whole change lies there, its helper files are the code and go back too. A ticket that asks for tests alone needs `ACCEPTANCE-TEST: none (reason)`: with a test named, that test is green on the base source as well, the run is refused with this hint, and no second round begins by itself. The runner (vitest or Node's own `node --test`) is found from the `package.json` of the nearest folder above the test file; set `forge.acceptanceRunner.<projectId>` to `vitest` or `node` with `PATCH /settings/forge.acceptanceRunner.<projectId>` and body `{"value":"node"}` (admin route) when both or none are found. Any other value is ignored; when no runner is found the acceptance test is not run and the review is told so. The changed and the old test files that use a changed file run with the same runner.

## Environment of project checks
Forge checks and acceptance tests run without the secrets of the server. `DATABASE_URL` and every variable whose name ends in `_PASSWORD`, `_TOKEN`, `_SECRET` or `_KEY` are removed (`src/forge/checks.ts`). If a check needs such a variable, set it in the check command.

## Review command in a Git hook
Nothing is installed by VibeOps. The command asks the running VibeOps server when one answers within a second, so the hook works while VibeOps runs. Pass `--local` only when VibeOps is stopped. A change over 40,000 characters is read in up to 20 parts, three at the same time (a local model one after the other), and files beyond that are named and not read. As an example `.git/hooks/pre-push` (or `pre-commit`):
```sh
#!/bin/sh
npm run review -- --no-model || exit 1
# pass --model lane::model for the full model review
```

## Backups and offsite copy
**Covered:** projects, actors, tickets, notes, comments, events, settings, project settings, chats, and the links to GitHub issues.

**Not covered:** saved keys and tokens and the MCP connections of the chat, because a copy may leave the computer; enter them again after a restore. A database snapshot does hold them, also the offsite one: put it only where you would put the keys themselves. And the search index. It is rebuilt: after a restore notes and chats come back into the search by themselves within minutes, sessions from the transcripts of the last 30 days that are still on the disk, and repository documents with "Index docs" or the first Forge run. Indexed text of sessions whose transcripts are gone exists only in the database and in snapshots.

With `VIBEOPS_HOME` set, the vault folders and `relay.json` stay in `~/.vibeops` of the user folder, so back up both folders.

**Offsite copy:** set `backup.offsiteDir` with `PATCH /settings/backup.offsiteDir` and body `{"value":"H:\\VibeOps-backup"}`. This is an admin route. The value must be an absolute path outside `~/.vibeops`; an empty value turns the copy off (`src/services/offsite.ts:54-60`). After each export it is copied to `<dir>\exports` (24 recent, 30 daily, 26 weekly kept). The newest known-good snapshot is copied to `<dir>\snapshots` (newest 3 kept). Check `GET /system/backup` (admin) for errors and `sameVolume`. A folder on the same drive as the data gives no protection against a disk failure.

**Pruning guard:** old exports are not deleted when the new export looks wrong. That is the case when it holds no tickets, notes, comments and chat messages at all, or when its tickets, notes or comments are fewer than half of those in the previous export. The server logs `pruning skipped, suspicious export` with both sets of counts. If you deleted the rows on purpose, no action is needed: the next export compares with the smaller one and pruning continues.

**Restore from an export:** stop the server, then `npm run restore <file>`. The restore runs in one transaction. If any row fails, nothing is changed. Rows whose ticket, note, project or author is not in the export are left out, tickets of a missing assignee become unassigned, and the command prints how many. Keep the export file then: it is the only record of those rows. Projects are matched by key and actors by name, so rows that already exist are reused. An export from an older version holds no links to GitHub issues, and the restore says so: a sync would then create every ticket again, so remove the binding of the project or link the issues first.

**Restore from a snapshot:** stop the app, rename `~/.vibeops/data` aside, copy the snapshot folder to `~/.vibeops/data`, then start the app.

## Database recovery

**What a crash costs.** A killed or crashed process loses nothing: the write-ahead log is read again at the next start. A power cut or a crash of Windows is different. The embedded database does not ask the system to write its files to the disk, so the last seconds can be lost, and in a bad case the database is damaged. Exports are flushed to the disk. An offsite copy helps most.

**One process only.** The embedded database must not be opened by two processes. VibeOps locks the data folder, and `npm run backup` refuses while VibeOps runs. Never open `~/.vibeops/data` with another tool while the app is running.

**On another drive.** The database reads many single pages, so a hard disk makes every search slow: 8,600 pages took 0.3 seconds on an SSD and take about 100 seconds on a 5400 rpm disk, and the server answers nothing else meanwhile. The data folder may be a link to a folder on another drive. Quit VibeOps, copy `~/.vibeops/data` to the new place, rename the old folder, make the link (`mklink /J` on Windows, `ln -s` elsewhere) and start VibeOps. The copies of the database then lie beside the real folder. When the other drive is missing, the server says so and makes no new database. Versions up to 0.2.3 from 2026-12-25 cannot open a link: put the folder back before you go back to one of them.

**A stopped database.** If the database engine stops and cannot be opened again, every request is answered with 503 `database_down` and the server ends, so that the app starts it again.

**A full disk.** The server answers 503 with `cause: "disk_full"` and says that the disk with the VibeOps data is full. The data is not damaged. Free some space: the server tests again every 30 seconds and restarts by itself.

**Copies of the database.** They are folders beside the data folder, `~/.vibeops/data.good-<ts>`. A copy is made at a start, unless the last end was clean and the newest copy is less than a day old, and before every upgrade of the database. VibeOps keeps the two newest copies from clean ends and, when it is newer than both, one made after a crash (`-after-crash`). The copy before an upgrade is one of these and is removed by later ones in the same way. Each copy is as large as the data folder, and a new one is made only when the data folder plus 1 GB is free. When space is short, older copies are removed first. Requests that need the database wait while a copy is made.

**Exports.** JSON exports, packed with gzip (`export-<time>.json.gz`), run at start, every 6 hours, a few minutes after writes and on a clean shutdown, into `~/.vibeops/backups/`. Retention: the newest 10, plus the newest per day for 7 days, plus the newest per ISO week for 4 weeks. Files of older versions (`.json`) are still read and cleaned up in the same way. A VibeOps from before this change reads only unpacked files: `gzip -d <file>` unpacks one. Use `npm run backup` and `npm run restore <file>` only while VibeOps is not running.

**The clean-up.** Once a day the database is cleaned, after 10 minutes without work. It waits while a Forge run is active. If 14 days have passed it runs without waiting for a quiet time. Requests wait while it runs, from seconds to minutes, and the app shows it.

**Checkpoints** run every 2 minutes (`VIBEOPS_CHECKPOINT_MS`). They shorten the next start.

**Recovery steps**, in this order, when the server says `embedded_db_open_failed`:

1. Free space on the disk with the VibeOps data.
2. Restart the server once.
3. Put back the last good copy: quit VibeOps (tray icon, Quit VibeOps), rename `~/.vibeops/data` to `data.damaged`, copy the newest `data.good-<ts>` folder to `~/.vibeops/data`, start VibeOps.
4. Without a usable copy, restore the newest export: quit VibeOps, rename `~/.vibeops/data` aside, run `npm run restore <file>`, start VibeOps.
5. Only as the last step, and only on a copy of the data folder: run `pg_resetwal -f` on it in a Postgres 16 container (`pgvector/pgvector:pg16`) and put the result back as `~/.vibeops/data`. It throws away what the write-ahead log still holds. After the next start the server logs a `recovery:` line that compares the row counts with the newest export.

The app never deletes or reinitialises your data directory on its own.
