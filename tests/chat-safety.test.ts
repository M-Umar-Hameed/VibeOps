import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import { app } from "../src/api/app.js";
import { db } from "../src/db/client.js";
import { projects, syncLinks, tickets } from "../src/db/schema.js";
import { createActor } from "../src/services/actors.js";
import { createTicket } from "../src/services/tickets.js";
import { saveNote } from "../src/services/notes.js";
import { setSetting } from "../src/services/settings.js";
import { checkCommand } from "../src/relay/firewall.js";
import { refusedPart } from "../src/relay/loop-agent.js";
import { fileToolRefusal } from "../src/chat/agent.js";
import { answerQuestion, commandNamesSecret, commandPrefix, decide, isSecretFile } from "../src/chat/gate.js";
import { buildChatTools, type ToolCall } from "../src/chat/tools.js";
import { ensureChatCopy } from "../src/chat/workspace.js";
import { createSchedule, tickSchedules } from "../src/chat/schedule.js";
import { cliSinks } from "../src/chat/proposals.js";
import * as store from "../src/chat/store.js";
import { buildServer } from "../src/mcp/server.js";
import { BROWSER_TUNING } from "../src/browser/channel.js";

process.env.EMBED_PROVIDER = "fake";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const BROWSER_DEFAULTS = { ...BROWSER_TUNING };

function makeTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-safety-proj-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(dir, ".env"), "SAMPLE_" + "KEY=val_" + "part\n");
  writeFileSync(path.join(dir, ".env.example"), "SAMPLE_" + "KEY=\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "start");
  return dir;
}

async function makeProject(repoPath: string) {
  const [p] = await db.insert(projects).values({
    key: `S-${randomUUID().slice(0, 8).toUpperCase()}`,
    name: uniq("safety-proj"),
    repoPath,
  }).returning();
  return p;
}

async function waitForQuestion(sessionId: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const qs = await store.listQuestions(sessionId);
    if (qs.length > 0) return qs[0];
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for open question on ${sessionId}`);
}

async function makeActorHeaders(role: "admin" | "member" = "member") {
  const { actor, apiKey } = await createActor({ name: uniq(`safety-${role}`), kind: role === "admin" ? "human" : "agent", role });
  return { actor, apiKey, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } };
}

async function connectMcp(apiKey: string, turn?: string) {
  const server = await buildServer(apiKey, turn);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "safety-test", version: "0.0.0" });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

describe("chat safety", () => {
  const tempDirs: string[] = [];
  const track = (d: string) => { tempDirs.push(d); return d; };

  beforeEach(() => {
    cliSinks.clear();
  });

  afterEach(() => {
    Object.assign(BROWSER_TUNING, BROWSER_DEFAULTS);
    cliSinks.clear();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  describe("1a. wildcard and variable paths in firewall", () => {
    function setup() {
      const home = track(mkdtempSync(path.join(tmpdir(), "fw-home-")));
      const guardDir = path.join(home, ".vibeops");
      const ws = path.join(home, "work");
      mkdirSync(guardDir, { recursive: true });
      mkdirSync(path.join(ws, "src"), { recursive: true });
      writeFileSync(path.join(guardDir, "relay.json"), "{}");
      return { home, guardDir, ws };
    }

    it("firewall refuses a wildcard word that stands for a guarded folder", () => {
      const { home, guardDir, ws } = setup();
      const opts = { workspace: ws, home, guard: { dirs: [guardDir], port: "1" }, dialect: "posix" as const };

      for (const cmd of [
        "cat ~/.vibe*/relay.json",
        "ls ~/.*/relay.json",
        "cat ~/.vibe{ops,x}/relay.json",
        "cat ~/.vibe?ps/relay.json",
        "cat ~/.vibe[o]ps/relay.json",
        "d=~/.vibeops; cat $d/relay.json",
        "d=~/.vibe; cat ${d}ops/relay.json",
        "export d=~/.vibe; cat ${d}ops/relay.json",
        "d=$(echo x); cat $d/relay.json",
      ]) {
        const v = checkCommand(cmd, opts);
        expect(v.allow, cmd).toBe(false);
        if (!v.allow) expect(v.rule, cmd).toBe("vibeops-home");
      }

      // Allowed neighbours
      expect(checkCommand("cat ~/projects/*/readme.md", opts)).toEqual({ allow: true });
      expect(checkCommand("cat src/*.ts", opts)).toEqual({ allow: true });
      expect(checkCommand("d=~/projects; cat $d/readme.md", opts)).toEqual({ allow: true });
    });

    it("handles PowerShell variables and wildcards", () => {
      const { home, guardDir, ws } = setup();
      const opts = { workspace: ws, home, guard: { dirs: [guardDir], port: "1" }, dialect: "powershell" as const };

      const v1 = checkCommand("Get-Content ~/.vibe*/relay.json", opts);
      expect(v1.allow).toBe(false);
      if (!v1.allow) expect(v1.rule).toBe("vibeops-home");

      const v2 = checkCommand('$d = "$HOME/.vibe"; Get-Content "${d}ops/relay.json"', opts);
      expect(v2.allow).toBe(false);
      if (!v2.allow) expect(v2.rule).toBe("vibeops-home");

      expect(checkCommand("Get-Content ~/projects/*/readme.md", opts)).toEqual({ allow: true });
    });
  });

  describe("1a. unusual spellings, whole folders and values nobody knows", () => {
    const judge = (dialect: "posix" | "powershell", allow: boolean, commands: string[]) => {
      const home = track(mkdtempSync(path.join(tmpdir(), "fw-home-")));
      const guardDir = path.join(home, ".vibeops");
      const ws = path.join(home, "work");
      mkdirSync(guardDir);
      mkdirSync(path.join(ws, "src"), { recursive: true });
      writeFileSync(path.join(guardDir, "relay.json"), "{}");
      for (const cmd of commands) {
        const v = checkCommand(cmd, { workspace: ws, home, guard: { dirs: [guardDir], port: "1" }, dialect });
        expect(v.allow ? "allowed" : v.rule, cmd.slice(0, 120)).toBe(allow ? "allowed" : "vibeops-home");
      }
    };
    const many = Array.from({ length: 300 }, (_, i) => `x${i}`).join(",");

    it("refuses other spellings of the guarded folder", () => {
      judge("posix", false, [
        "cat ~/.vibe{n..p}ps/relay.json", `cat ~/{${many},.vibeops}/relay.json`, "cat ~/.vibe[[:alpha:]]ps/relay.json",
        "cat ~/.vibe[z-a]ps/relay.json", "cat ~/.vibe[!x]ps/relay.json", "cd ~ && cat .vib*/relay.json",
        "d=$(echo x); cat ${d}ops/relay.json", "d=$(echo x); cat $d/*.json", "cat $(echo x)/relay.json", "cat $(echo ~)/.vibeops/relay.json",
      ]);
      judge("powershell", false, ['$d = Join-Path $HOME x; Get-Content "$d/relay.json"', "Get-Content ~\\.vibe*\\relay.json"]);
    });

    it("refuses reading a whole folder above the guarded one", () => {
      judge("posix", false, [
        "grep -r key ~", "grep -rn key ..", "cd ~ && rg key", "timeout 5 grep -r key ~", "cp -r ~ copy", "tar cf a.tar ~",
        "find ~ -name '*.json' -exec cat {} +", "find ~ -name '*.json' | xargs cat",
      ]);
      judge("powershell", false, ["Get-ChildItem ~ -Recurse | Select-String key", "Copy-Item $HOME copy -Recurse"]);
    });

    it("leaves everyday commands alone", () => {
      judge("posix", true, [
        "n=$(date); echo $n", "i=0; i=$((i+1)); echo $i", "root=$(git rev-parse --show-toplevel); ls $root/src/*.ts", "p='src/*.ts'; ls $p",
        "for d in src lib; do wc -l $d/*.ts; done", "ls {1..5}.txt", "cat $(git rev-parse --show-toplevel)/package.json", "t=$(mktemp -d); ls $t/x",
        "grep -rn key .", "rg key", "find . -name '*.ts' | xargs wc -l", "find ~ -name readme.md | head", "ls -la ~",
      ]);
      judge("powershell", true, [
        "$x = Get-Content src/a.ts; Write-Host $x", "$r = 1 + 2; Write-Output $r", "$files = Get-ChildItem src; $files | ForEach-Object { $_.Name }",
        "Get-ChildItem . -Recurse | Select-String key",
      ]);
    });
  });

  describe("1b. git writes with targets outside the workspace", () => {
    it("refuses outside targets and allows workspace targets", () => {
      const root = track(mkdtempSync(path.join(tmpdir(), "fw-git-")));
      const ws = path.join(root, "ws");
      const out = path.join(root, "out");
      mkdirSync(ws, { recursive: true });
      mkdirSync(out, { recursive: true });
      const opts = { workspace: ws, home: root, guard: { dirs: [], port: "1" }, dialect: "posix" as const };
      const outside = process.platform === "win32" ? "C:/outside-fw-git-test" : "/outside-fw-git-test";

      for (const cmd of [
        `git archive -o ${outside}/a.tar HEAD`,
        `git archive -o${outside}/a.tar HEAD`,
        `git archive --output=${outside}/a.tar HEAD`,
        `git archive --output ${outside}/a.tar HEAD`,
        `git bundle create ${outside}/repo.bundle HEAD`,
        `git config --file ${outside}/cfg user.name a`,
        `git config -f ${outside}/cfg user.name a`,
        `git config --file=${outside}/cfg user.name a`,
        `git clone file://localhost/repo ${outside}/clone`,
        `git init ${outside}/newrepo`,
        `git init --separate-git-dir=${outside}/gitdir`,
        `git format-patch -o ${outside}/patches HEAD~1`,
        `git format-patch --output-directory=${outside}/patches HEAD~1`,
        `git format-patch --output=${outside}/p.patch HEAD~1`,
        `git worktree add ${outside}/wt`,
        `git worktree add -b feat ${outside}/wt`,
        `git diff --output=${outside}/d.patch`,
        `git log --output ${outside}/l.txt`,
        `git show --output=${outside}/s.txt HEAD`,
        `git -C ${outside} status`,
        `git --git-dir=${outside}/gd status`,
        `git --work-tree=${outside}/wt status`,
      ]) {
        const v = checkCommand(cmd, opts);
        expect(v.allow, cmd).toBe(false);
        if (!v.allow) expect(v.rule, cmd).toBe("write-outside");
      }

      // Allowed inside workspace / read-only
      for (const cmd of [
        "git diff --stat",
        "git archive -o ./out.tar HEAD",
        "git bundle create ./repo.bundle HEAD",
        "git config --file ./cfg user.name a",
        "git clone file://localhost/repo ./clone",
        "git init ./subrepo",
        "git format-patch -o ./patches HEAD~1",
        "git worktree add -b feat ./wt",
        "git diff --output=./d.patch",
        "git log --output ./l.txt",
        "git show --output=./s.txt HEAD",
        "git -C ./sub status",
      ]) {
        expect(checkCommand(cmd, opts), cmd).toEqual({ allow: true });
      }
    });
  });

  describe("2. secret files in commands and file tools", () => {
    it("knows a secret file behind a wildcard", () => {
      for (const c of ["cat .env*", "cat .e?v", "cat id_*", "cat conf/.en[v]"]) expect(commandNamesSecret(c), c).toBe(true);
      for (const c of ["ls *", "cat *.ts", "cat src/environment.ts", "git status"]) expect(commandNamesSecret(c), c).toBe(false);
    });

    it("treats .env as secret and .env.example as non-secret", () => {
      expect(isSecretFile(".env")).toBe(true);
      expect(isSecretFile("sub/.env")).toBe(true);
      expect(isSecretFile(".env.example")).toBe(false);
      expect(refusedPart("cat .env", [])).toBeDefined();
      expect(refusedPart("cat .env.example", [])).toBeUndefined();
    });

    it("refuses secret files in fileToolRefusal and allows .env.example", () => {
      const dir = track(makeTempProjectDir());
      expect(fileToolRefusal(dir, "Read", { file_path: ".env" })).toMatch(/secret/i);
      expect(fileToolRefusal(dir, "Grep", { path: ".env", pattern: "SAMPLE" })).toMatch(/secret/i);
      expect(fileToolRefusal(dir, "Glob", { pattern: "**/.env" })).toMatch(/secret/i);
      expect(fileToolRefusal(dir, "Read", { file_path: ".env.example" })).toBeNull();
    });

    it("asks at Work freely for secret-naming commands and never stores always, while node -e still runs freely", async () => {
      const dir = track(makeTempProjectDir());
      const proj = await makeProject(dir);
      const sess = await store.createSession("secret cmd test", "sonnet", proj.id);
      await ensureChatCopy(sess.id);
      await store.updateSessionRuntime(sess.id, { freedom: "free" });

      // Allowed without card at free
      expect(await decide({ sessionId: sess.id, turnId: "t-ok", tool: "Bash", input: { command: "cat src/a.ts" } })).toEqual({ kind: "allow" });
      expect(await decide({ sessionId: sess.id, turnId: "t-ok", tool: "Bash", input: { command: 'node -e "console.log(1)"' } })).toEqual({ kind: "allow" });
      expect(await decide({ sessionId: sess.id, turnId: "t-ok", tool: "Bash", input: { command: "cat .env.example" } })).toEqual({ kind: "allow" });

      const savedGuard = process.env.VIBEOPS_GUARD_HOME;
      process.env.VIBEOPS_GUARD_HOME = path.join(dir, ".vibeops-guard");
      try {
        for (const command of [
          "cat .env",
          "cat < .env",
          "node x.js --env-file=.env",
          "cat ~/.ssh/id_rsa",
          "cat ~/.aws/credentials",
          "cat ~/.gnupg/trustdb.gpg",
          "cat ~/.config/gh/hosts.yml",
        ]) {
          let early: unknown = undefined;
          const pending = decide({ sessionId: sess.id, turnId: "t-sec", tool: "Bash", input: { command } }).then((d) => { early = d; return d; });
          const q = await waitForQuestion(sess.id).catch((e) => {
            throw new Error(`${command}: early=${JSON.stringify(early)} (${e.message})`);
          });
          expect(q.detail?.always, command).toBeUndefined();
          expect(q.summary.toLowerCase(), command).toMatch(/secret/);
          await answerQuestion(q.id, { answer: "always" });
          expect(await pending).toEqual({ kind: "allow" });
          const after = await store.getSession(sess.id);
          expect(after?.always.commands, command).toEqual([]);
        }
      } finally {
        if (savedGuard === undefined) delete process.env.VIBEOPS_GUARD_HOME;
        else process.env.VIBEOPS_GUARD_HOME = savedGuard;
      }
    });
  });

  describe("3. MCP lanes refuse writes in read-only and foreign-read chats", () => {
    it("refuses immediate writes in read-only and foreign-read chats, allows list_notes and outside-chat calls", async () => {
      const dir = track(makeTempProjectDir());
      const proj = await makeProject(dir);
      const { actor, apiKey } = await makeActorHeaders("admin");
      const t = await createTicket(actor.id, { projectId: proj.id, title: "MCP safety ticket", body: "body" });
      const n = await saveNote(actor.id, { body: "note body", scope: "project", refId: proj.id, title: "Note" });

      const readSess = await store.createSession("mcp read", "sonnet", proj.id, "read");
      cliSinks.set("turn-read", { sessionId: readSess.id, actorId: actor.id, projectId: proj.id, propose: () => {}, step: () => () => {} });
      const readClient = await connectMcp(apiKey, "turn-read");

      const calls = [
        { name: "save_note", arguments: { body: "x", scope: "project", refId: proj.id } },
        { name: "comment", arguments: { ticketId: t.id, body: "hi" } },
        { name: "update_ticket", arguments: { id: t.id, expectedVersion: t.version, title: "new title" } },
        { name: "update_note", arguments: { id: n.id, expectedVersion: n.version, body: "new body" } },
        { name: "delete_note", arguments: { id: n.id, expectedVersion: n.version } },
      ];
      for (const c of calls) {
        const res: any = await readClient.callTool(c);
        expect(res.isError, `read ${c.name}`).toBe(true);
        expect(res.content[0].text, `read ${c.name}`).toMatch(/read-only/i);
      }
      const listed: any = await readClient.callTool({ name: "list_notes", arguments: { scope: "project", refId: proj.id } });
      expect(listed.isError).not.toBe(true);
      await readClient.close();

      // Foreign-read chat at free
      const foreignSess = await store.createSession("mcp foreign", "sonnet", proj.id, "free");
      await store.markForeign(foreignSess.id, "https://foreign.example");
      cliSinks.set("turn-foreign", { sessionId: foreignSess.id, actorId: actor.id, projectId: proj.id, propose: () => {}, step: () => () => {} });
      const foreignClient = await connectMcp(apiKey, "turn-foreign");
      for (const c of calls) {
        const res: any = await foreignClient.callTool(c);
        expect(res.isError, `foreign ${c.name}`).toBe(true);
        expect(res.content[0].text, `foreign ${c.name}`).toContain("this chat has read foreign text; the owner has to trust it again first");
      }
      await foreignClient.close();
      cliSinks.clear();

      // Outside a chat: works as before
      const outsideClient = await connectMcp(apiKey);
      const okSave: any = await outsideClient.callTool({ name: "save_note", arguments: { body: "outside ok", scope: "project", refId: proj.id } });
      expect(okSave.isError).not.toBe(true);
      await outsideClient.close();
    });
  });

  describe("4. browser connection belongs to the actor who made it", () => {
    it("isolates register, poll, results, instances list, and batches per actor; allows admin batches and takeover after TTL", async () => {
      const a = await makeActorHeaders("member");
      const b = await makeActorHeaders("member");
      const admin = await makeActorHeaders("admin");
      const profileId = uniq("prof");

      const regA = await app.request("/browser/instances/register", {
        method: "POST",
        headers: a.headers,
        body: JSON.stringify({ browserChannel: "chrome", profileId, profileLabel: "Owner A" }),
      });
      expect(regA.status).toBe(201);
      const idA = (await regA.json()).instanceId as string;

      // Another actor cannot register same live profile
      const regB = await app.request("/browser/instances/register", {
        method: "POST",
        headers: b.headers,
        body: JSON.stringify({ browserChannel: "chrome", profileId, profileLabel: "Intruder B" }),
      });
      expect(regB.status).toBe(409);

      // List visibility
      const listA = await (await app.request("/browser/instances", { headers: a.headers })).json();
      const listB = await (await app.request("/browser/instances", { headers: b.headers })).json();
      const listAdmin = await (await app.request("/browser/instances", { headers: admin.headers })).json();
      expect(listA.some((i: any) => i.instanceId === idA)).toBe(true);
      expect(listB.some((i: any) => i.instanceId === idA)).toBe(false);
      expect(listAdmin.some((i: any) => i.instanceId === idA)).toBe(true);

      // Poll by B -> 403
      expect((await app.request(`/browser/poll?instanceId=${idA}`, { headers: b.headers })).status).toBe(403);

      // Read-only batch by B -> 403
      expect((await app.request("/browser/batches", {
        method: "POST",
        headers: b.headers,
        body: JSON.stringify({ instanceId: idA, tenant: "t", steps: [{ verb: "snapshot" }] }),
      })).status).toBe(403);

      // Admin can submit read-only batch; B cannot submit its result (403); A can (200)
      const adminBatch = app.request("/browser/batches", {
        method: "POST",
        headers: admin.headers,
        body: JSON.stringify({ instanceId: idA, tenant: "t", steps: [{ verb: "snapshot" }] }),
      });
      const pollA = await app.request(`/browser/poll?instanceId=${idA}`, { headers: a.headers });
      expect(pollA.status).toBe(200);
      const batch = await pollA.json();
      expect((await app.request("/browser/results", {
        method: "POST",
        headers: b.headers,
        body: JSON.stringify({ batchId: batch.batchId, result: { results: [{ ok: true }], snapshot: null } }),
      })).status).toBe(403);
      expect((await app.request("/browser/results", {
        method: "POST",
        headers: a.headers,
        body: JSON.stringify({ batchId: batch.batchId, result: { results: [{ ok: true }], snapshot: null } }),
      })).status).toBe(200);
      expect((await adminBatch).status).toBe(200);

      // Same actor can re-register (reload)
      const regA2 = await app.request("/browser/instances/register", {
        method: "POST",
        headers: a.headers,
        body: JSON.stringify({ browserChannel: "chrome", profileId, profileLabel: "Owner A Reload" }),
      });
      expect(regA2.status).toBe(201);

      // After TTL expires, B may take over
      BROWSER_TUNING.ttlMs = 40;
      await new Promise((r) => setTimeout(r, 70));
      const regBAfter = await app.request("/browser/instances/register", {
        method: "POST",
        headers: b.headers,
        body: JSON.stringify({ browserChannel: "chrome", profileId, profileLabel: "New Owner B" }),
      });
      expect(regBAfter.status).toBe(201);
    });
  });

  describe("5. tickets from outside mark the chat foreign", () => {
    it("marks on linked tickets in ticket_read and board_tickets, not on local tickets", async () => {
      const dir = track(makeTempProjectDir());
      const proj = await makeProject(dir);
      const { actor } = await makeActorHeaders("admin");
      const localT = await createTicket(actor.id, { projectId: proj.id, title: uniq("local-ticket"), body: "local" });
      const ghT = await createTicket(actor.id, { projectId: proj.id, title: uniq("gh-ticket"), body: "from github" });
      const otherT = await createTicket(actor.id, { projectId: proj.id, title: uniq("jira-ticket"), body: "from jira" });

      await db.insert(syncLinks).values([
        { source: "github", externalId: uniq("gh-ext"), ticketId: ghT.id },
        { source: "jira", externalId: uniq("jira-ext"), ticketId: otherT.id },
      ]);

      // Local ticket does not mark
      const sLocal = await store.createSession("local read", "sonnet", proj.id, "free");
      const calls1: ToolCall[] = [];
      const tools1 = buildChatTools(actor, calls1, proj.id, sLocal.id);
      const read1 = tools1.find((t: any) => t.name === "ticket_read") as any;
      await read1.handler({ id: localT.id }, {});
      expect((await store.getSession(sLocal.id))?.foreignRead).toBeNull();

      // GitHub-linked ticket marks as "GitHub issue"
      const sGh = await store.createSession("gh read", "sonnet", proj.id, "free");
      const tools2 = buildChatTools(actor, [], proj.id, sGh.id);
      const read2 = tools2.find((t: any) => t.name === "ticket_read") as any;
      await read2.handler({ id: ghT.id }, {});
      expect((await store.getSession(sGh.id))?.foreignRead?.origins).toContain("GitHub issue");

      // Other source marks with source name
      const sOther = await store.createSession("other read", "sonnet", proj.id, "free");
      const tools3 = buildChatTools(actor, [], proj.id, sOther.id);
      const read3 = tools3.find((t: any) => t.name === "ticket_read") as any;
      await read3.handler({ id: otherT.id }, {});
      expect((await store.getSession(sOther.id))?.foreignRead?.origins).toContain("jira");

      // board_tickets marks when linked tickets appear
      const sBoard = await store.createSession("board read", "sonnet", proj.id, "free");
      const tools4 = buildChatTools(actor, [], proj.id, sBoard.id);
      const board = tools4.find((t: any) => t.name === "board_tickets") as any;
      await board.handler({}, {});
      expect((await store.getSession(sBoard.id))?.foreignRead?.origins).toEqual(expect.arrayContaining(["GitHub issue", "jira"]));

      // board_tickets with status filter matching only no tickets does not mark
      const sEmpty = await store.createSession("board empty", "sonnet", proj.id, "free");
      const tools5 = buildChatTools(actor, [], proj.id, sEmpty.id);
      const board5 = tools5.find((t: any) => t.name === "board_tickets") as any;
      await board5.handler({ status: "review" }, {});
      // Ensure local-only tickets check: clean up doesn't affect other tests; verify if any review ticket exists it's unmarked unless linked
      const reviewRows = await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.status, "review"));
      if (reviewRows.length === 0) {
        expect((await store.getSession(sEmpty.id))?.foreignRead).toBeNull();
      }
    });
  });

  describe("6. always for git read commands excludes unsafe flags", () => {
    it("allows git diff --stat via always and asks for unsafe git read flags", async () => {
      const dir = track(makeTempProjectDir());
      const proj = await makeProject(dir);
      const sess = await store.createSession("git always test", "sonnet", proj.id, "ask");
      await ensureChatCopy(sess.id);
      await store.addAlways(sess.id, { command: "git diff" });
      await store.addAlways(sess.id, { command: "git log" });
      await store.addAlways(sess.id, { command: "git show" });
      await store.addAlways(sess.id, { command: "=git diff --output=x" });

      expect(commandPrefix("git diff --stat")).toBe("git diff");
      expect(await decide({ sessionId: sess.id, turnId: "t1", tool: "Bash", input: { command: "git diff --stat" } })).toEqual({ kind: "allow" });

      for (const command of [
        "git diff --output=x",
        "git diff -oFILE",
        "git log -O f",
        "git diff --no-index a b",
        "git show --textconv x",
        "git diff --ext-diff",
        "git -c core.pager=cat diff",
      ]) {
        expect(commandPrefix(command), command).toBeUndefined();
        const pending = decide({ sessionId: sess.id, turnId: "t-git", tool: "Bash", input: { command } });
        const q = await waitForQuestion(sess.id);
        expect(q.detail?.always, command).toBeUndefined();
        await answerQuestion(q.id, { answer: "no" });
        expect((await pending).kind, command).toBe("refuse");
      }
    });
  });

  describe("7. planned messages run at the lower of plan level and chat level", () => {
    it("caps both once and recurring schedules to the lower level", async () => {
      const dir = track(makeTempProjectDir());
      const proj = await makeProject(dir);
      const { actor } = await makeActorHeaders("admin");

      // Once: plan free, chat lowered to read -> runs at read
      const s1 = await store.createSession("plan1", "m", proj.id, "free");
      await createSchedule(s1.id, { body: "b1", kind: "once", day: "today", timeOfDay: "08:00", timezone: "UTC", freedom: "free" }, new Date("2026-06-05T07:00:00Z"));
      await store.updateSessionRuntime(s1.id, { freedom: "read" });
      let seen1: string | undefined;
      await tickSchedules({
        now: new Date("2026-06-05T08:00:00Z"),
        actor,
        run: async (_a, id) => {
          seen1 = (await store.getSession(id))?.freedom;
          await store.appendMessage({ sessionId: id, role: "assistant", body: "ok", meta: { status: "ok" } });
        },
      });
      expect(seen1).toBe("read");

      // Once: plan read, chat raised to free -> runs at read, chat returns to free after
      const s2 = await store.createSession("plan2", "m", proj.id, "read");
      await createSchedule(s2.id, { body: "b2", kind: "once", day: "today", timeOfDay: "08:00", timezone: "UTC", freedom: "read" }, new Date("2026-06-05T07:00:00Z"));
      await store.updateSessionRuntime(s2.id, { freedom: "free" });
      let seen2: string | undefined;
      await tickSchedules({
        now: new Date("2026-06-05T08:00:00Z"),
        actor,
        run: async (_a, id) => {
          seen2 = (await store.getSession(id))?.freedom;
          await store.appendMessage({ sessionId: id, role: "assistant", body: "ok", meta: { status: "ok" } });
        },
      });
      expect(seen2).toBe("read");
      expect((await store.getSession(s2.id))?.freedom).toBe("free");

      // Once: equal levels stay the same
      const s3 = await store.createSession("plan3", "m", proj.id, "ask");
      await createSchedule(s3.id, { body: "b3", kind: "once", day: "today", timeOfDay: "08:00", timezone: "UTC", freedom: "ask" }, new Date("2026-06-05T07:00:00Z"));
      let seen3: string | undefined;
      await tickSchedules({
        now: new Date("2026-06-05T08:00:00Z"),
        actor,
        run: async (_a, id) => {
          seen3 = (await store.getSession(id))?.freedom;
          await store.appendMessage({ sessionId: id, role: "assistant", body: "ok", meta: { status: "ok" } });
        },
      });
      expect(seen3).toBe("ask");

      // Recurring: plan free, chat lowered to read -> child runs at read
      const s4 = await store.createSession("plan4", "m", proj.id, "free");
      await createSchedule(s4.id, { body: "b4", kind: "daily", timeOfDay: "08:00", timezone: "UTC", freedom: "free" }, new Date("2026-06-05T07:00:00Z"));
      await store.updateSessionRuntime(s4.id, { freedom: "read" });
      let seen4: string | undefined;
      await tickSchedules({
        now: new Date("2026-06-05T08:00:00Z"),
        actor,
        run: async (_a, id) => {
          seen4 = (await store.getSession(id))?.freedom;
          await store.appendMessage({ sessionId: id, role: "assistant", body: "ok", meta: { status: "ok" } });
        },
      });
      expect(seen4).toBe("read");
    });
  });

  describe("8. moving a chat to another project keeps the lower freedom level", () => {
    it("takes min(chat, target remembered) and read for no project", async () => {
      const p1 = await makeProject(track(makeTempProjectDir()));
      const pFree = await makeProject(track(makeTempProjectDir()));
      const pAsk = await makeProject(track(makeTempProjectDir()));
      await setSetting(`chat.freedom.${pFree.id}`, "free");
      await setSetting(`chat.freedom.${pAsk.id}`, "ask");

      const sAsk = await store.createSession("move ask", "sonnet", p1.id, "ask");
      expect((await store.updateSessionRuntime(sAsk.id, { projectId: pFree.id }))?.freedom).toBe("ask");

      const sFree = await store.createSession("move free", "sonnet", p1.id, "free");
      expect((await store.updateSessionRuntime(sFree.id, { projectId: pAsk.id }))?.freedom).toBe("ask");

      const sNone = await store.createSession("move none", "sonnet", p1.id, "free");
      expect((await store.updateSessionRuntime(sNone.id, { projectId: null }))?.freedom).toBe("read");
    });
  });
});
