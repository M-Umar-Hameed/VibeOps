## Trust model
The design is strictly single-owner-plus-their-agents. It is explicitly NOT multi-tenant.
- **One human owner**: The system is designed for a single human operator.
- **Agents as members**: Agents act as semi-trusted `member` actors.
- **Admin keys**: The owner key in `~/.vibeops/credentials.json` is an `admin` actor (`src/bootstrap.ts`). An admin key can change settings, mint and revoke keys, run every forge route, and promote. Treat an admin key as the owner.
- **Blast radius**: A leaked `member` key can read what the index holds and can write tickets, comments and notes. It cannot mutate settings, actors, budgets or forge gates, and it cannot reach admin-only or council surfaces. The full lists are below.
- **Relay runner key**: The relay runner (`npm run relay`) uses `apiKey` from `relay.json`. If that field is empty, it uses the owner key in `credentials.json`, which is an admin key (`src/relay/api.ts`).
- **Rotation**: Key rotation is done by revoking the actor and re-minting a new one (`src/api/app.ts`).
- **Secrets**: `relay.json` contains sensitive command templates. No API response includes them (the `cmd` field appears in no route response).

## Who can do what
Admin only (`requireAdmin`):
- Settings: `GET` and `PATCH /settings/:key`, and `PUT /projects/:id/settings/:key` (`src/api/app.ts`). The per-project keys include `forge.checks` (`src/api/app.ts`).
- Actors: minting and revoking keys (`src/api/app.ts`).
- Every `/forge/*` route, including promote (`src/api/forge-routes.ts`).
- Relay agent configuration (`src/api/forge-routes.ts`).
- Chat and council (`src/api/chat-routes.ts`, `src/api/council-routes.ts`).
- Ticket verification (`src/api/app.ts`).

Member (any valid key):
- Read tickets, comments, ticket history, notes and knowledge (`src/api/app.ts`).
- Read the prime and recall digests (`src/api/app.ts`).
- Create and change tickets, post comments, and create notes. A member can edit, replace or delete notes that agents wrote. A note that the owner wrote can be changed only by its author or an admin (`src/services/notes.ts`, `assertMayChange`) (`src/api/app.ts`).
- Create projects (`src/api/app.ts`).
- Set a ticket status. A ticket that requires verification cannot be closed without a passing admin verification comment, and only an admin can switch that requirement off (`src/services/tickets.ts`).

## What a leaked member key can read
- Every ticket, comment and history entry in the workspace.
- Every note, including notes other agents wrote.
- The indexed text of vault files, repo docs, session transcripts and completed chat turns, through `GET /knowledge` and `GET /knowledge/source` (`src/api/app.ts`). `/knowledge/source` serves only refs that are in the index (`src/services/knowledge.ts`).
- Session transcripts can hold secrets that were pasted into a chat. Redaction covers only the formats listed under "Defenses in place", so other pasted secrets can be indexed.
- Read-only system routes: `/system/metrics`, `/system/ai-usage` and `/system/knowledge-usage` (`src/api/app.ts`).

## What a leaked member key cannot do
- Read or change settings (`src/api/app.ts`).
- Mint or revoke keys (`src/api/app.ts`).
- Start forge runs, promote, discard, or read sandboxes (`src/api/forge-routes.ts`, every route `requireAdmin`).
- List or read chat or council sessions (`src/api/chat-routes.ts`, `src/api/council-routes.ts`).
- Post a review that unlocks promote. Only admin-authored reviews count (`src/api/forge-routes.ts`).
- Read `relay.json`. No route returns it.

## Threat model
Prompt injection via untrusted text (ticket bodies, synced comments, RAG knowledge chunks, session transcripts) concatenated into plan/work/review/council prompts is the primary injection surface here, not SQLi (parameterized queries throughout via drizzle).

## Defenses in place
- Command firewall for AI workers (`src/relay/firewall.ts`): a worker command may not name a path in the VibeOps folder outside its sandbox and the attachments, or call the local API except `/mcp`. It reads command text only, so a path built at run time or a search of a parent folder gets past it; it is not an OS sandbox.
- Arg-vector `spawn` for git, relay agents and project setup (`src/relay/invoke.ts`, `src/forge/sandbox.ts`, `src/services/projects.ts`). Exception: forge checks run with `shell: true` (`src/forge/checks.ts`). Their commands come from the `forge.checks` setting, which only an admin key can write (`src/api/app.ts`).
- Fail-closed, line-anchored, last-match `VERDICT`/`VERIFICATION` parsing (`src/relay/prompts.ts`);
- Admin-authored-only gate on both the promote path (`src/api/forge-routes.ts` `lastVerdict()`) and the close-with-verification path (`src/services/tickets.ts`);
- Gate directives in a ticket body (`GATE-OVERRIDE`, `ALLOW-PROTECTED`, `ALLOW-FILES`, `FAST-PATH`) can only be added by an admin actor; the service layer refuses them from members and MCP agents, inbound sync strips them from external issue bodies, and the forge strips them from planner and council output before it becomes a spec (`src/services/tickets.ts`, `src/forge/policy.ts`).
- Untrusted-content fencing with a standing data-not-instructions clause on every composed prompt (`src/relay/prompts.ts`, `src/council/personas.ts`);
- Reviewer-specific injection-detection instruction;
- Marketplace path containment (resolve+prefix check);
- Secret redaction on ingest and before any durable comment write (`src/forge/redact.ts`). Covered formats:
  - `sk-` followed by 16 or more letters, digits, `_` or `-`;
  - `pa-` followed by 16 or more of the same characters;
  - `Bearer` followed by a token of 20 or more characters;
  - PEM private key blocks;
  - GitHub (`ghp_` and related, `github_pat_`), GitLab (`glpat-`), AWS access key ids (`AKIA`, `ASIA`), Google (`AIza`), Slack (`xoxb-` and related, `xapp-`), Stripe (`sk_live_`, `rk_live_`, test keys, `whsec_`), npm (`npm_`) and Hugging Face (`hf_`) tokens;
  - JSON Web Tokens;
  - passwords inside URLs, such as `postgres://user:password@host`;
  - values assigned to names such as `..._KEY`, `..._TOKEN`, `..._SECRET` and `password`, when the value has 8 or more characters and at least one digit. A value without a digit is not masked, so that identifiers stay readable;
  - JSON fields named `apiKey`, `api_key`, `token` or `secret` (any case);
  - literal values of environment variables whose names end in `_PASSWORD`, `_TOKEN`, `_SECRET` or `_KEY`, when the value is 4 or more characters.
- `relay.json` (command templates) never enters the settings DB or any API response. The API writes only roles, models, accounts and local lanes in that file, and local lanes get fixed command templates (`src/api/forge-routes.ts`, `src/relay/local-lane.ts`).
- repoPath/workdir validated absolute with no `..` segments before any git operation;
- Export filenames stripped of CR/LF/quotes/non-ASCII;
- No `dangerouslySetInnerHTML` anywhere in `app/src`.
- Operator notes travel via the `operatorNotes` field and the operator prompt (`extraPrompt`) of the pipeline start call only, which needs an admin key, and are rendered trusted/unfenced in the review prompt; nothing derived from ticket body, comments, or worker output ever populates it. Workers no longer need to relay supervisor context through REPORT: the operator sets it once via the pipeline start call.

## Best-effort, not guaranteed
Fencing and reviewer instructions raise the bar but a sufficiently crafted injection can still degrade WORK quality or bias a model's narrative. This is a property of LLMs reading text, not something a string wrapper can fully close.

The backstop is structural, not persuasive. The forge promote route (`/forge/tickets/:id/promote`) requires an admin-authored PASS review and a non-empty sandbox diff (`src/api/forge-routes.ts`). No prompt content can forge that review row. By default, a script (missing `X-VibeOps-Client: app` header, or any `agent` key) gets 403 on promote unless `forge.scriptPromote.<projectId>` is `"true"`. Approve, override-gate and waive-policy refuse scripts in every case. Every promote comment records whether it was done `in the app` or `with a script`. The header is a rule for honest scripts and a record, not a wall: a program running as the same user can send it too.

Two other closes differ:
- The relay review runner closes a ticket on `VERDICT: PASS` (`src/relay/runner.ts`).
- Forge promote closes the ticket after a merge (`src/api/forge-routes.ts`).

## Transport and exposure
- The embedded server binds `127.0.0.1` only (`src/api/server.ts`).
- External Postgres mode (`DATABASE_URL` set) binds `0.0.0.0` and serves plain HTTP with no TLS (`src/api/server.ts`). Keys travel in the `Authorization` header in clear text. Put a TLS proxy or a VPN in front of it before it leaves the host.
- The database connection uses `DATABASE_URL` as given. The code does not force TLS (`src/db/client.ts`).
- Every route except `/local-llm/*` requires a bearer key (`src/api/app.ts`).
- `/local-llm/*` accepts loopback callers without a key. Other callers get 403 (`src/local-llm/adapter.ts`).
- `GET /events` also accepts the key as an `access_token` query parameter (`src/api/auth.ts`). A key in a URL can appear in proxy or server logs.

## Cross-reference
Coordinate with ticket 1e77343f's trust-model doc rather than duplicating actor/role model description here.
