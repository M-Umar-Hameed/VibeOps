# VibeOps User Guide

## What is VibeOps
VibeOps is a self-hosted operations console. It runs your coding agents through a supervised ticket queue. Agents share one memory and one audit trail, so several of them can work on the same tasks. The loop is: plan, sandboxed work, review, then promote.

## Install
Download the file for your system from the [newest release](https://github.com/M-Umar-Hameed/VibeOps/releases/latest) and open it: `-setup.exe` for Windows, `.dmg` for macOS, `.deb` or `.AppImage` for Linux. Windows warns once about an unknown program: choose **More info**, then **Run anyway**. What macOS asks stands in the [README](../README.md#install-one-file). On your first boot, VibeOps self-creates everything it needs: an embedded PGlite database, your vault, and your owner credentials at `~/.vibeops/credentials.json`. The application spawns a local server on `127.0.0.1:41787`. If you ever uninstall the app, the `~/.vibeops` directory is intentionally left untouched so your data remains safe.

## Connect your agents
VibeOps needs no AI provider API key; a key is optional in Settings. You install and sign in to each agent CLI yourself, once, on your machine, through the vendor's own login. VibeOps only runs those binaries and checks that they work. Your usage and billing stay on your existing subscriptions.

| Agent | Install Command | Login Flow |
| --- | --- | --- |
| claude | `npm install -g @anthropic-ai/claude-code` (or winget `Anthropic.ClaudeCode`) | run `claude` once and follow the sign-in prompt |
| agy | Antigravity CLI installer from the vendor (not on npm) | run `agy` once and follow the sign-in prompt |
| codex | `npm install -g @openai/codex` | `codex login` |
| kimi | `pip install kimi-cli` (or `uv tool install kimi-cli`) | run `kimi` once; the setup wizard stores your Moonshot key locally |

The first start asks who does the work, in two steps. Any one of these is enough: a program with your own subscription (the table above), a model on this computer (**Settings > AI models > Local models**), or an API key, for example from OpenRouter (**Settings > AI models > Optional provider API keys**). When no program is found, the second step names all three ways, each with its button. **Open the chat** (or **Do this later**, while there is no agent yet) ends the welcome dialog and opens the chat. The first start makes no ticket.

Once logged in, **Settings** opens on **AI models**. The **Agent logins** card has a **Run checks** button. Click it to confirm each connection. The **Accounts** card lists your signed-in accounts, and **Add account** adds one. See [docs/AGENT_CLIS.md](AGENT_CLIS.md) for detailed relay wiring instructions.

Optional: **Settings > AI models** also has provider API-key fields under *Optional provider API keys*. These are a fallback that VibeOps passes through to a CLI that is not signed in above. The normal path needs none of them, and they can stay empty. The Voyage key is the one key VibeOps itself uses, for embeddings. It is optional. Without it, everything is embedded on this computer by the local model voyage-4-nano. It is downloaded once (about 243 MB), runs in its own process with low priority and uses about 700 MB of memory while it works. With a key saved in the **Embeddings (used by VibeOps)** section, the text of notes, documents, indexed sessions and chats is sent to Voyage for better vectors. Search questions never leave this computer. When Voyage fails, the local model does the work.

**Found on this computer** (also under **Settings > AI models > Local models**) lists the models of Ollama, LM Studio or a llama.cpp server that runs on this computer; **Add** makes a lane for one of them and checks it. Ollama gives a model only 4,096 tokens on a graphics card with less than 24 GB unless the context is set: start Ollama with `OLLAMA_CONTEXT_LENGTH=65536` (or use the slider in the Ollama app). The check's **context** step says so when the context is below 16,384 tokens.

A model file (.gguf) under **Settings > AI models > Local models** needs a llama.cpp program (`llama-server`) built for your graphics card. Enter its full path when you add the model file; VibeOps starts and stops it by itself when work needs it. The built-in engine is only for old NVIDIA cards and is not part of the installer. A local lane made before 27 December 2026 works through the Claude program until you press **Use VibeOps' own loop** on its row, which switches it and checks it again.

After an update from an older version, old parts of the search index are converted in the background, with a key through Voyage. The **System status** list on the **Board** shows how many parts are still to be read. Until then only exact words find notes and documents of that time, and nothing finds old session text.

## Your first ticket
1. Click **New ticket** in the sidebar, then choose **Quick create**. The Forge screen has the same composer.
2. Type the task. The first line becomes the title.
3. To attach an image, click **Attach**.
4. Click **Run it** to start the pipeline. Click **Save as draft** to keep the ticket without starting it.

While no agent is set up, **Run it** is off, and the line under the text box says **No agent is set up yet**, with a link to set one up. **Save as draft** still works.

The pipeline runs plan, work and review. A lane with a provider API key (Settings, AI models, Agents) can run all three too. Its work costs money at the provider, and a new key lane takes no role until you tick one there. The Forge log shows each step of a Claude stage (tool calls with their targets) while the stage works; the answer appears when the stage ends. When the run settles, open the Forge screen, select the ticket and click **View diff** to review the proposed changes. **Promote** merges it, and it unlocks after a passing review. If the base branch moved since the review, promote first merges it into the sandbox and runs the project checks there. Failed checks leave your branch untouched, and the ticket stays in review with the check output as a comment. If the review rejected the run, click **Continue** to rework the same sandbox against the review findings. After a refusal by the reviewer, the checks, the gate or the acceptance test, the Forge sends the work back once by itself with the review's points, and the run card says "Round 2, by itself". In Settings, AI models, "Rounds after a refusal" sets how many times this happens (0 switches it off). To send feedback without a rework, type it in the comment box and click **Request changes**. That posts your text as a `CHANGE REQUEST:` comment and moves a review ticket back to planned. A ticket can wait for others (set it on the ticket page), and starting it then waits and begins by itself when the last blocker is closed. **Run anyway** starts it at once and **Take back** removes the waiting start.

Proposed lessons from refused work appear under the ticket list on the Forge screen, where you can **Use**, **Edit**, **Discard**, or **Remove** them. A proposal seen in the refusals of two different tickets is used by itself unless **Use a lesson by itself after two tickets** is switched off in **Settings > AI models**.

For a full walkthrough, see [docs/QUICKSTART.md](QUICKSTART.md). For API details such as run events and listing parameters, see [docs/DEVELOPER.md](DEVELOPER.md).

## Chat
Click **Chat** in the sidebar.
- **New chat**: type a question, pick a project and an agent below it, and click **Send**. The line under the two fields says what this agent can see. With a project, Claude and codex agents read its folder. They cannot change files.
- The list on the left is ordered by day. **Search chats** looks in titles and texts. The menu of a chat (three dots, or right-click) renames it, moves it to another project or deletes it.
- While an answer runs you see its steps; click one for details. **Stop** ends the answer, and what is written so far stays. You can go on typing: waiting messages go out one after the other.
- **Try again** repeats the last answer. When an agent fails, **Use another agent** lets another one answer the same question. **Edit** on your own message sends it again from there; the messages after it are deleted, and the line above the field says how many.
- **Plan first** under the box makes the next message a plan only, with nothing changed. Then **Do it** carries it out.
- **Attach** adds pictures and text files, and `@` names a file.
- **Keys**: `Ctrl+Shift+O` starts a new chat, `Ctrl+Shift+F` searches chats, `Ctrl+P` finds a file in the chat, `ArrowUp` edits the last message, and `Esc` leaves an edit or closes a menu (press twice within two seconds in an empty box to stop an answer).
- When an agent wants to save a rule or a decision or to create a ticket, a card shows the complete text. Nothing is saved before you click. Outside a chat, rules that an agent saves through MCP wait in **Knowledge** above **Notes** until you accept them. **Make a ticket** under an answer opens the ticket form with its text.
- Through the browser extension the agent can read pages, and it can act on them once you grant it. When it wants to act on a site, the answer waits on a card that lists the steps in words (typed text is never shown, only its length). **Allow once** covers one call, **Allow in this chat** covers that site for this chat only, **Always allow** covers every chat, and **No** can carry a reason. A chat set to "Read only" is refused without a card. In a chat that works on its own copy, a program that the chat started on `localhost` needs no card. When a page asks a question in a small window, such as "Delete it?", the agent gets Cancel and reads the text. It gets OK only when it said so before the click.
- **API models**: a key for OpenRouter, Google, Moonshot or OpenAI (Settings, AI models) puts their models into the list. When a provider limits the requests per minute, the chat waits and goes on. OpenRouter models that end in `:free` cost nothing, but their hosts may keep what they get: the chat sends them no memory, only your words and what the model reads for the task, and the Forge only the ticket, the plan and the code: no memory, no lessons, no search in your knowledge. A free model gets nothing from your notes by itself, and the chat asks before it reads notes, tickets, logs or open browser pages.
- **Work freely** allows commands, including inline code such as `node -e` and `python -c`, without a card, until the chat reads foreign text. Commands that name a secret file or something in `~/.ssh`, `~/.aws`, `~/.gnupg` or `~/.config/gh` always ask, and git reading commands that write to a file or run a program are never covered by "always".
- **Web search**: pages built by JavaScript come back almost empty from plain reading. Enter the full path of an installed Obscura under **Settings > AI models > Web search** to read them with it; VibeOps neither ships nor downloads one.
- A program the chat started on this computer, such as a dev server, opens next to the chat with **Open**, in a **Preview** tab with **Reload** and **Open in browser**.
- To go on with a session that stopped elsewhere, click the **Go on with** line under the new-chat box, or open it in **Knowledge** and click **Go on in the chat** or **Copy hand-over**.

Finished answers go into the knowledge index, so you can find them later under **Knowledge**. Deleting a chat removes them there too.

## Council
Council turns an idea into a ticket. Click **New ticket** in the sidebar, then choose **Council**. The other option is **Quick create**. Describe the idea, pick a project, and click **Convene council**. Three personas (believer, investor and skeptic) debate it. A chairman rates the idea and may ask questions. Answer them and click **Submit answers**. When the decision is GO, click **Create ticket**. For any other decision, tick **Create anyway** first.

Right-click a session in the council list to stop it, resume it, retry it or dismiss it. **Resume session**, **Retry (new session)**, **Stop session** and **Dismiss session** are the options. **Dismiss session** applies when the council is waiting for answers.

## Knowledge
Click **Knowledge** in the sidebar. Each project has a brain: everything VibeOps knows about it. It has four tabs: **Search**, **Map**, **Sessions** and **Index**.
- **Search** runs a search over your indexed knowledge. It matches by meaning and also by exact words, so a name in code such as `checkTimeoutMs` is found in documents and notes (not in session transcripts). A result found by its words shows **exact words** in place of the match percentage. Type a query and click **Search**.
- **Map** shows each project's brain and the documents inside it.
- **Sessions** lists indexed agent sessions. Click **Sync sessions** to index new ones. Sessions of every signed-in Claude Code or Codex account are indexed, including `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and accounts managed by VibeOps; a session found in two folders counts once.
- To take one session out of the memory, open it (in the **Index** list or on the **Map**) and click **Take out of the memory**; it is not read in again, and its file on this computer stays. Database snapshots that were made before still hold it until newer ones replace them.
- **Index** lists the indexed sources of the active project, with global notes and the shared vault, and you can filter them by text or kind. The list holds the newest 5000. Open one to read it and to see similar documents. Below the list, counts for all projects show what is indexed per kind, who searches, and how many searches found nothing.
- The **Notes** panel below the tabs has the **New note** form. Pick **Belongs to**: **Everywhere** or a project by name, and click **Add note**. Notes for a ticket are written on the ticket page. When agents save rules outside a chat, a line above **Notes** shows how many wait for you; open it to **Accept**, **Edit** or **Discard** each one. A rule saved with a person's admin key counts at once, and rules that already exist stay as they are. The list shows the notes you wrote; **Show automatic ones** beside **Notes** adds the ones VibeOps captured from chat (marked *automatic*) until you click **Hide automatic ones**. That choice is forgotten when you leave the page.

Working copies of one repository (git worktrees of the same repo) share rules, decisions, notes and search results: a copy's agents get the main project's memory, and the other way round. Each copy keeps its own repo documents, and the lists, counts and maps of the Knowledge page stay per project.

The repo documents of a project with a folder are read only when you ask. On the Knowledge page of that project, the line **The documents of this project were not read yet.** stands above the search, with the button **Read them**; the sidebar menu has the same reading as **Index docs**. Nothing reads them before that. After the first reading, the server reads the changed documents again by itself, 10 minutes after each start and then daily, and not while a Forge run is active.

Agents get your memory unasked: at each prompt (including every follow-up message in chat), and at the start of a session, when the hooks are installed (see [README.md#auto-priming](../README.md#auto-priming)). Short messages without enough meaning (such as "ok" or "thanks") get rules only and run no search. All your rules are included; of the rules that agents saved, the 10 newest. Decisions you wrote come before the ones VibeOps captured on its own.

VibeOps also captures decisions and rules on its own from a chat turn; these notes are marked *automatic*. Forge run reports are not captured, so the notes that come from Forge work are no longer written (since 2026-12-27). The Notes list and the MCP tool `list_notes` leave the automatic notes out unless you ask for them.

## Projects & workspaces
VibeOps organizes work into projects. Click **Add project** in the sidebar to create a new one (the project key is optional), or **Import from folder...** to batch-import existing directories. The sidebar lists the projects you used last first; with more than 10 projects it shows the first 8 and a **Show all** row (with **Show fewer** to fold it again). When you add a project whose folder is not a git repository, **Initialize git** creates one. **Settings > Projects** has one row for each project: open it to change the folder, to create the git repository or to let scripts promote.

## Connect GitHub issues
The token is shared by all projects. Select **All projects** in the sidebar, open **Settings > Integrations**, enter a **Personal access token** in the **GitHub** card and click **Connect GitHub**. A saved card shows **Saved** with **Remove** and **Configure** (**Cancel** leaves editing). Then select your project, set **Repository (e.g. owner/repo)** in the `owner/repo` format and click **Save**, which also syncs. **Sync now** pulls the issues into your VibeOps queue again later.

The sync also pushes. It creates GitHub issues for tickets that have no link yet. When you close a linked ticket here, the next **Sync now** closes its GitHub issue.

The first sync of a repository reads all its issues, also the old ones. Later syncs read only what changed. If you cancel a sync, it stops after the current issue, and the next sync continues from there.

## Knowledge & vault
Each project has its own vault, so knowledge stays separate per repo. The vaults are in your user folder, also when `VIBEOPS_HOME` points elsewhere. Drop markdown or PDF files into a project's vault folder (default `~/.vibeops/vaults/<projectId>`). They are indexed automatically and scoped to that project. A search run for project A never returns project B's vault content. To change a project's vault path, open **Settings > Integrations** while that project is active.

The original shared vault at `~/.vibeops/vault` still works and is indexed as a legacy shared source visible to every project. New content should go to per-project vaults. To limit a top-level folder of that shared vault to one project, set `obsidian.vault_projects` to a JSON map from folder to project key: `PATCH /settings/obsidian.vault_projects` with the body `{"value":"{\"Handbook\":\"vibeops\"}"}`. Files of a mapped folder are found only in that project and in a search without a project. Other folders stay visible everywhere. Saving the map moves the indexed files at once, without new embeddings, and answers with the number of moved files. A project key that does not exist is ignored. Search uses the local search model unless a Voyage key is set. If Voyage fails, search falls back to the local search model for a cooldown, so knowledge search keeps working without a key.

## Going on after an account change
When a Claude Code or Codex session stops because its sign-in changed, it hit a usage limit, or its prompt grew too long, the whole transcript stays on disk. In a new window, under another account, or in another program, ask the agent to call `continue_session` (or follow the line VibeOps shows at session start). It hands over your own messages after the last summary, that summary, the last answers, changed files, and any background commands still running, with secrets redacted.

## Troubleshooting
- **Too Many Requests (429):** The same key failed 20 times within one minute, so the server blocks it for up to a minute. A key stored in the app wins over `credentials.json`, so a restart does not replace a stale one: open **Settings > Local server**, enter the current key or click **Find the local server**, and click **Save**.
- **Red or neutral dot under Agent logins:** Red means the CLI is not found or its tools are not registered; neutral with **Not signed in** means it is installed but not signed in. Sign in with the vendor login command, then click **Run checks**.
- **Lane is paused:** When the last two runs of a lane failed less than an hour ago with the same planner or worker error, a new run on that lane is refused. Choose another lane or fix the cause; the pause ends one hour after the last failure, and **Run anyway (force)** in the Forge starts it all the same.
- **Empty diff on forge run:** This is often caused by missing agent permission flags (e.g., missing `--sandbox` or dangerously flags).
- **Where usage is shown:** Open **Usage** in the sidebar. It reads token usage from local session logs for all projects.
- **Results of the Forge:** The Usage page also shows, per worker, how often a ticket was right at the first try, the median time of the work stage and the most frequent reason for a refusal; a row with fewer than five tickets is marked "few tickets".
- **Temporary files fill the system drive:** Agents and their tests write gigabytes a day into the temporary folder of the system. Under **Settings > Local server > Storage**, enter another folder with at least 2 GB free as "Folder for temporary files"; leaving it empty goes back to the folder of the system.
- **Slow answers:** Keep the data folder on an SSD. One search reads several hundred small blocks of the search index, and indexing one text chunk reads about 1,800. On a hard disk this can block the server for minutes when Windows has not cached the files.
- **Desktop server log:** The desktop app writes the embedded server's output (startup, recovery reports, crashes, database aborts) and one line per server start and exit to `~/.vibeops/logs/sidecar.log` (under `$VIBEOPS_HOME` if set). When it passes 10 MB it is moved to `sidecar.log.1` at the next start of the server; attach both files when reporting a database failure.
- **Server stopped:** The desktop app starts a server that ended by itself again. After the fourth end within ten minutes it stops trying and shows a message: quit VibeOps in the tray and start it again, and check `sidecar.log`.

## Backups and restore
Back up `~/.vibeops` only with the app stopped. Copying the data folder while the app runs can corrupt the original database. **Covered by an export:** projects, actors, tickets, notes, comments, events, settings, project settings, chats and the links to GitHub issues. **Not covered:** keys, tokens and the MCP connections of the chat (enter them again after a restore), because an export may be copied to another drive or a cloud folder; and the search index. It is rebuilt: after a restore notes and chats come back into the search by themselves within minutes, sessions from the transcripts of the last 30 days that are still on the disk, and repository documents with "Index docs" or the first Forge run. With `VIBEOPS_HOME` set, the vault folders and `relay.json` stay in `~/.vibeops` of your user folder, so back up both folders.

Offsite copies, restore steps and database recovery are in [docs/DEVELOPER.md](DEVELOPER.md).
