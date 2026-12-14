# VibeOps web UI and server reliability audit, 2026-12-15

Scope: app/ (React, Vite) and src/api against a scratch server (port 8899, throwaway VIBEOPS_HOME, scratch DB) with the UI on Vite port 5199. Headless Chromium (Playwright, chrome-headless-shell 1200) at 1440x900 and 1280x720. Seed: 1 project, 150 tickets, 6 council sessions (3 awaiting-answers, 1 decided, 2 failed), 6 forge runs (passed, failed, interrupted x2, stopped, rejected). No source files changed, nothing committed. No Forge run or council session was started against a model (the one council evaluate call was rejected by the cap with 409 before any spawn).

Method caveats:
- Headless Chromium rasterises with software GL, so GPU percentages overstate a real WebView2 desktop. Use them for ratios (with vs without the animation), not absolute values.
- Vite dev build (unminified, StrictMode), not the production bundle.
- A server-side auto-sync sweep (job "Auto-sync sweep", 9606 items) was running during most idle samples. That is a real server behaviour that fires on its own, but it kept /jobs on its 1 s active interval; see finding 11.
- CPU is percent of one core, from CDP SystemInfo.getProcessInfo cpuTime deltas over 30 s.

## Findings, ranked

| # | Sev | Screen | Finding | Evidence | Suggested fix |
|---|-----|--------|---------|----------|---------------|
| 1 | Critical | New Work Order (council) | Council sessions in awaiting-answers cannot be stopped, dismissed or deleted, and they count toward the 3-session cap, so three of them block every new council. They also survive a server restart. | Verified: POST /council/evaluate with 3 awaiting returned 409 "too many active council sessions"; DELETE /council/:id returned 404 (no route; routes are evaluate, :id, output, answers, resume, create-ticket only, src/api/council-routes.ts). Row menu "Stop session" is hard-disabled "Council has no stop control" (app/src/routes/create.tsx:392-396). activeCount counts awaiting-answers (src/council/runs.ts:73-75), MAX_ACTIVE=3 (:34). Seeded awaiting sessions survived a kill and restart. Only exits are answering (starts a paid model run) or create-ticket with force. Ticket 836535b4. | Add POST /council/:id/stop (mark failed/dismissed) and a delete route; do not count awaiting-answers toward MAX_ACTIVE; enable the menu item. |
| 2 | Critical | Server boot (all screens) | A server started with a throwaway VIBEOPS_HOME still rewrites the real user's CLI configs at boot: ~/.claude.json and ~/.gemini/antigravity-cli/settings.json got a vibeops MCP entry pointing at http://127.0.0.1:8899/mcp with the scratch key. ensureMcpWiring() is called with no homeDir and installClientConfig defaults to os.homedir(), ignoring VIBEOPS_HOME. ~/.claude.json is a 245 KB file that running Claude Code sessions also rewrite (read-modify-write race). | Observed in scratch server log: "mcp: wired vibeops into agy" and "could not wire claude" at first boot; entries confirmed present afterwards. src/api/server.ts:158 calls ensureMcpWiring() bare; src/mcp/clients.ts:44-47 uses homedir(); src/runtime/home.ts defines vibeopsHome() but clients.ts does not use it. I could not remove the entries (edit of the real config was refused by the permission layer), so they are still there and need manual cleanup. | Resolve the client home via vibeopsHome(); skip auto-wire when VIBEOPS_HOME is set; add a test for the VIBEOPS_HOME case (tests/mcp-autowire.test.ts has none). |
| 3 | Important | Board (/) | Infinite .neon-pulse (drop-shadow filter animation) on every in_progress StatusBadge, plus list badges, keeps the GPU pinned while idle. | 151 running animations on 150-ticket seed. Idle 30 s: GPU 97.3%, renderer 23.4%. A/B with animation:none injected: GPU 2.9%, renderer 3.3%. Backdrop blur removal alone did not help (GPU 7.2%, see finding 18). index.css:109-110, StatusBadge.tsx:4, list.tsx:166. | Drop the infinite animation (static dot or opacity-only, no filter), or limit to the one live row. |
| 4 | Important | Settings > Local Node | animate-ping status dot costs most of a core while idle. | One running animation; idle GPU 75.3%, renderer 3.8%. LocalNodeTab.tsx:170. | Remove animate-ping or run it only on state change. |
| 5 | Important | New Work Order (council) | A single failed poll permanently stops live updates. On error the status and output polls set running=false and the effect never re-arms, so a running session stays "running" in the view until the user reloads or reopens it. Code evidence only (needs a real running council to reproduce, which I did not start). | create.tsx:195-207 (output poll) and :212-243 (status poll) both `running = false` in the catch. Contrast chat.tsx:116-127, which swallows errors and keeps polling. | Keep polling on transient errors with a retry cap; show a reconnect state. |
| 6 | Important | All screens | Fonts (Inter, JetBrains Mono, Material Symbols) load from fonts.googleapis.com. With no network the icon font fails and every icon renders as its ligature name ("confirmation_number", "expand_more", "cloud_done") overlapping labels; the desktop app is meant to work offline against a local server. | First scratch pass: fonts.gstatic woff2 ERR_CONNECTION_RESET, screenshot shows sidebar and cards filled with icon names. app/index.html:8-9. | Bundle the three fonts locally (public/ or an npm font package already allowed). |
| 7 | Important | Board, Forge | Long lists render in full with no paging or virtualisation. Board table is 15,773 px tall for 150 tickets (about 105 px per row) inside a 836 px pane; Forge left pane scrolls 7,673 px and the Closed section sits at y=7,697. At 1280x720 the Board table is 22,997 px. | SCROLL measurements: list tbody 15,725 px; forge pane clientH 836 / scrollH 7,673. Only OutputPane uses react-virtuoso. | Page or virtualise ticket rows; default Closed to a count-only link. |
| 8 | Important | Knowledge > Sessions | Whole sessions list is one page of 6,068 px (5,512 px list block) with no paging. | knowledge-sessions: main pane clientH 836 / scrollH 6,068. | Page the list or use virtuoso. |
| 9 | Important | All screens, server down | When the server stops there is almost no signal. Forge shows a one-line "cannot reach server: Failed to fetch" in the left pane; Board prepends a "Failed to load work orders" row above stale ticket rows (looks like part of the data); New Work Order, Chat, Settings, Knowledge show no error at all and keep stale content. Recovery worked: after restart (4.5-6.4 s to listening) all 6 tested screens refreshed on their own within 15 s with no reload. | down.cjs run: 15 s down, 8-16 failed requests per screen, console only "Failed to load resource" (no uncaught errors). Screenshots down-*.png. | One global "server unreachable, retrying" banner driven by the existing stream-connected flag. |
| 10 | Important | Board | Dashboard cards show wrong numbers. "System uptime" is OS uptime in hours with a % sign (seen 4.6% then 4.8%); "Avg. ping 0ms, LHR-1 Gateway" is hard-coded 0 with a made-up label; clusterHealth is hard-coded 100. | src/services/system.ts:30-32 (`uptime: hours`, `ping: 0`, `clusterHealth: 100`); list.tsx:85,96-97. | Show real server uptime or remove the cards; drop ping and the LHR-1 label. |
| 11 | Important | All screens | /jobs polling runs at 1 s while any job is active, and the server starts an automatic session sweep on its own, so most screens poll constantly. Knowledge mounts three useJobs hooks. | 30 s idle /jobs requests: Board 15, New WO 18, Chat 18, Forge 19, Settings 17-23, Knowledge 36-41, Usage 6. JobProgress.tsx:35 (1000 ms active, 5000 ms idle). The auto-sync toast also sits bottom-right over the Board table status column (screenshot). | Poll /jobs once at root via one shared query; drive off the SSE stream or lengthen to 3-5 s. |
| 12 | Important | Jobs (server) | Only two job kinds are cancellable (index-repo, sessions). vault-sync, tracker-sync, clear-knowledge, delete-project have no cancel, and the registry is in memory keyed by `key`: a hung job promise keeps `running.get(key)` forever, so every retry returns the stuck job (`existing: true`) until the server restarts. Code evidence; I did not hang a job. | src/api/app.ts:266,272,283,341,535 (only :266 passes cancellable); src/services/jobs.ts:29-31,56-62. Obsidian vault has its own /knowledge/obsidian/stop. | Add a per-job timeout that settles the promise, and cancellable:true plus abort handling for tracker-sync. |
| 13 | Important | New Work Order at 1280x720 | Primary action below the fold: "Convene council" at y=896 in a 720 px viewport; the page scrolls inside a 656 px main pane (953 px content). The Sidebar also becomes its own scroll container at this height (523/654 px), so two nested scrollers. | create-council@1280x720 actionButtons top 896; scrollers [sidebar 523/654, main 656/953]. Same at 1440x900: content 954 in 836 (Convene sits near the bottom edge). | Move Convene next to the idea field or make it sticky. |
| 14 | Important | Settings > AI Models, Local Node | Long settings pages with the action far below: AI Models scrolls 732 -> 5,860 px (1440) with Save buttons at y=937, 1286, 1746 and more; Local Node "Create" at y=1513 (1440) and 1564 (1280). | settings-ai / settings-node SCROLL results. Nested: outer main pane plus inner content pane (732/5,860). | Split the tab into sections or add a sticky save bar. |
| 15 | Minor | Board | Nested scroll: log pane (250/552 px, max-h-[250px]) and a 260 px list inside the 836/16,504 px main pane. | list.tsx:201,230; SCROLL scrollers nestedIn=1. | Let the log grow or fold it. |
| 16 | Minor | Board, Forge | Run stop and cancel gaps elsewhere are fine: forge runs have stop (RunHistoryPane.tsx:37, POST /forge/runs/:id/stop) and a "running" row with a dead pid was marked interrupted at boot ("forge: marked 1 interrupted run(s)"). forge_queue table exists in schema (src/db/schema.ts:241) but has no code or API reading it. | grep forgeQueue: schema only. | Drop the table or wire it. |
| 17 | Minor | Detail (/tickets/:id) | At 1280x720 "Post Update" sits at y=972 below the fold (content 1,020 in 656 px); fine at 1440. | det.cjs run. | Pin the comment box. |
| 18 | Minor | All screens | Ruled out: backdrop-blur glass cards. Removing backdrop-filter changed nothing measurable on Forge (1.6% vs 1.1% renderer) or Settings (0.5% vs 0.5%); the Board noBlur run was noisy (renderer 53%, GPU 7.2%) and is not a blur signal. | ab.cjs. | none |
| 19 | Minor | Settings > Integrations | Polling confirmed: Obsidian card /knowledge/obsidian every 5 s (5 requests/30 s), Accounts /relay/accounts every 10 s (3/30 s, AI Models tab). ProjectVaultCard (5 s) only mounts with an active project in the sidebar; not measured. | requests table. | Fine; fold into SSE if cheap. |

## Idle cost per screen (1440x900, 30 s idle, % of one core)

| Screen | Renderer | GPU | Requests / 30 s | Running animations | Polls seen |
|--------|---------:|----:|-----------------:|-------------------:|------------|
| Board (/) | 23.4 | 97.3 | 22 | 151 | /jobs 15, /system/logs 5, /system/metrics 2 |
| New Work Order, Council | 0.7 | 0.9 | 24 | 0 | /jobs 18, /council 6 |
| New Work Order, Quick | 0.9 | 1.2 | 24 | 0 | /jobs 18, /council 6 |
| Knowledge, Search | 5.6 | 4.3 | 36 | 2 | /jobs 36 |
| Knowledge, Sessions | 8.0 | 5.1 | 41 | 2 | /jobs 41 |
| Knowledge, Graph | 9.4 | 4.3 | 38 | 2 | /jobs 38 |
| Forge | 0.8 | 0.2 | 19 | 0 | /jobs 19 |
| Chat | 0.7 | 0.2 | 18 | 0 | /jobs 18 |
| Usage | 0.7 | 0.2 | 6 | 0 | /jobs 6 |
| Settings, Integrations | 0.9 | 0.6 | 28 | 0 | /jobs 23, /knowledge/obsidian 5 |
| Settings, AI Models | 1.3 | 0.6 | 21 | 0 | /jobs 18, /relay/accounts 3 |
| Settings, MCP | 1.0 | 0.6 | 18 | 0 | /jobs 18 |
| Settings, Plugins | 1.1 | 1.6 | 17 | 0 | /jobs 17 |
| Settings, Local Node | 3.8 | 75.3 | 18 | 1 | /jobs 18 |

Browser process 0.1-0.2% and network service 0.2-0.6% everywhere. Board and Settings/Node GPU numbers are software-GL inflated (see caveats). Knowledge CPU (5-9%) was not isolated; the 2 running animations are neon-pulse loading states.

Suspect verdicts: neon-pulse on StatusBadge confirmed (finding 3). refetchInterval list.tsx:33-34 confirmed 10 s and 5 s (the tickets query itself does not poll while the SSE stream is connected; no /tickets requests seen). JobProgress.tsx:35 confirmed (finding 11). AccountsCard 10 s and ObsidianIntegrationCard 5 s confirmed. ProjectVaultCard not measured. create.tsx:187 /council 4 s confirmed (6 per 30 s observed). setInterval in chat.tsx:127 and create.tsx:210,244: not firing at idle (only while a send or council is running), zero requests on idle Chat. backdrop-blur: ruled out.

## Server-down test (scratch server killed 15 s, then restarted)

Board, Forge, New Work Order, Chat, Settings Integrations, Knowledge: no uncaught page errors, no crash, stale data kept, all recovered unaided after restart (4.5-6.4 s to listening, plus up to 15 s for UI refresh). Messaging gaps in finding 9.

## Test gaps

| Area | Tests that exist | Gap |
|------|------------------|-----|
| Council stop/dismiss | app/src/routes/create-council.contextmenu.test.tsx (asserts Stop is disabled), tests/council-*.test.ts | No stop/dismiss/cap-with-awaiting test; the disabled button is codified as expected. |
| Council poll failure | app/src/routes/create-council.test.tsx | none for poll error recovery (finding 5). |
| Jobs | tests/jobs.test.ts, tests/jobs-api.test.ts | No UI test for JobProgress/useJobs (none under app/src); no hung-job or timeout test. |
| Server down / reconnect | none (no app test mentions "cannot reach") | no banner, no retry or recovery test. |
| Idle cost, polling | none (no test touches refetchInterval) | nothing guards animation count or poll rate. |
| Real-browser UI | e2e/extension.mjs and bench-pages.mjs only (extension) | No Playwright coverage of the app UI at all. |
| Components without a test | TopBar, ShortcutsPopup, Wizard, Banner, CommentList, NotesPanel, SpecEditor, AuditTimeline, StatusBadge, AttachmentImage, LocalNodeTab, McpConnectCard, ObsidianIntegrationCard, PlatformIntegrationCard, ProviderCard, forge SandboxDiffViewer/SandboxPane/RunStatusPane | none |
| MCP autowire home | tests/mcp-autowire.test.ts (injects homeDir) | server.ts path with VIBEOPS_HOME unset-vs-set is untested (finding 2). |
| Dashboard metrics | app/src/routes/list.test.tsx mocks the values | no test of real uptime/ping semantics. |

## Not tested

- Running council session, real Forge run, chat send: would call real model CLIs; code reviewed only (findings 5, 12).
- Production Tauri/WebView2 build and real GPU: used headless Chromium and the Vite dev server.
- Real hung job, ProjectVaultCard polling, VPN/adapter change, low-memory/disk, install/upgrade mismatch, load tests (outside a UI audit of this size).
- 1280x720 idle CPU (scroll and console only at that size).

## Environment and side effects

- Scratch server and Vite stopped at the end; scratch data lives under the session scratchpad only. Live 8787 and 8080 were not touched (still listening after the run).
- Finding 2 left two stale vibeops MCP entries (URL 127.0.0.1:8899, scratch key) in the real ~/.claude.json and ~/.gemini/antigravity-cli/settings.json; both point at a dead port and need manual removal.
- At the end I ran `taskkill /IM chrome-headless-shell.exe`, which kills every headless-shell process on the machine, not only mine; none were left running.
