// Update test: node e2e/upgrade.mjs <old package> <new package>, each made by `node scripts/build-server.mjs --out <folder>`
// in a checkout of its version. A home made by the old version is opened by the new one, then by the old one again, then by
// the new one; and once more after the old server was killed while it wrote. Everything happens in a temporary folder.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [oldPkg, newPkg] = process.argv.slice(2).map((p) => resolve(p));
if (!newPkg) throw new Error("usage: node e2e/upgrade.mjs <old package> <new package>");

const root = mkdtempSync(join(tmpdir(), "vibeops-upgrade-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
let logs = 0;
let running; // the server of the moment; a check that fails must not leave it behind

const call = async (home, method, path, body) => {
  const { apiKey } = JSON.parse(readFileSync(join(home, ".vibeops", "credentials.json"), "utf8"));
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
};

async function start(pkg, home) {
  const temp = join(root, "temp");
  mkdirSync(temp, { recursive: true });
  const log = join(root, `server-${++logs}.log`);
  const out = openSync(log, "w");
  // Only what a program needs: no login, no key and no folder of this computer reaches the servers.
  const pass = Object.fromEntries(["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
  const child = spawn(process.execPath, [join(pkg, "server.mjs")], {
    cwd: home, windowsHide: true, stdio: ["ignore", out, out],
    env: {
      ...pass, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      TEMP: temp, TMP: temp, TMPDIR: temp, PORT: String(port), EMBED_PROVIDER: "fake", VIBEOPS_MIGRATIONS_DIR: join(pkg, "drizzle"),
    },
  });
  const ended = new Promise((r) => child.on("exit", (code) => r(code ?? "killed")));
  running = { child, ended };
  let gone = false;
  void ended.then(() => { gone = true; });
  for (let i = 0; i < 480; i++) {
    if (gone) break;
    if (existsSync(join(home, ".vibeops", "credentials.json")) && (await call(home, "GET", "/system/status").catch(() => null))?.db === "ok") return running;
    await sleep(250);
  }
  throw new Error(`the server did not start:\n${readFileSync(log, "utf8").split("\n").slice(-15).join("\n")}`);
}

async function stop(server, home) {
  await call(home, "POST", "/system/shutdown").catch(() => {});
  const code = await Promise.race([server.ended, sleep(30_000).then(() => { server.child.kill("SIGKILL"); return "no answer to the shutdown"; })]);
  if (code !== 0) throw new Error(`the server ended with ${code}`);
}

const holds = async (home) => {
  const [projects, tickets, notes, chats] = await Promise.all(["/projects", "/tickets?limit=500", "/notes?limit=200", "/chat/sessions"].map((p) => call(home, "GET", p)));
  const talked = tickets.find((t) => t.title === "Ticket 7");
  const found = await call(home, "GET", `/knowledge?q=${encodeURIComponent("zebra rule for invoices")}`);
  return {
    projects: projects.length, tickets: tickets.length, notes: notes.length, chats: (chats.sessions ?? chats).length,
    comments: talked ? (await call(home, "GET", `/tickets/${talked.id}/comments`)).length : 0, found: found.length > 0,
  };
};
const snapshots = (home) => readdirSync(join(home, ".vibeops")).filter((n) => n.startsWith("data.good-")).length;
const same = (what, is, was) => {
  if (JSON.stringify(is) !== JSON.stringify(was)) throw new Error(`${what}: ${JSON.stringify(is)} instead of ${JSON.stringify(was)}`);
  console.log(`ok   ${what}: ${JSON.stringify(is)}`);
};

let failed = false;
try {
  const home = join(root, "home");
  mkdirSync(home);
  let server = await start(oldPkg, home);
  const project = await call(home, "POST", "/projects", { name: "Shop", key: "shop" });
  for (let i = 0; i < 30; i++) {
    const t = await call(home, "POST", "/tickets", { projectId: project.id, title: `Ticket ${i}`, body: `Ticket ${i} about an invoice` });
    for (let k = 0; k < i % 4; k++) await call(home, "POST", `/tickets/${t.id}/comments`, { body: `Comment ${k}` });
    await call(home, "POST", "/notes", { title: `Note ${i}`, body: `The zebra rule for invoices, number ${i}`, ...(i % 2 ? { scope: "project", refId: project.id } : { scope: "global" }) });
  }
  await call(home, "POST", "/chat/sessions", { title: "Chat", projectId: project.id });
  const was = await holds(home);
  await stop(server, home);
  const killed = join(root, "killed");
  cpSync(home, killed, { recursive: true });
  const copies = snapshots(home);

  server = await start(newPkg, home);
  same("the new version shows what the old one held", await holds(home), was);
  same("a snapshot was made before the update", snapshots(home) > copies, true);
  await stop(server, home);

  server = await start(oldPkg, home);
  same("the old version still opens it", await holds(home), was);
  await call(home, "POST", "/tickets", { projectId: project.id, title: "Written after going back", body: "x" });
  await stop(server, home);
  server = await start(newPkg, home);
  same("the new version keeps what was written in between", await holds(home), { ...was, tickets: was.tickets + 1 });
  await stop(server, home);

  server = await start(oldPkg, killed);
  for (let i = 0; i < 20; i++) void call(killed, "POST", "/notes", { title: `Late ${i}`, body: `late ${i}`, scope: "global" }).catch(() => {});
  await sleep(400);
  server.child.kill("SIGKILL");
  await server.ended;
  server = await start(newPkg, killed);
  const after = await holds(killed);
  same("after a hard kill nothing older is lost", { ...after, notes: after.notes >= was.notes }, { ...was, notes: true });
  await stop(server, killed);
} catch (e) {
  failed = true;
  console.error(`FAIL ${e.message}`);
} finally {
  running?.child.kill("SIGKILL");
  await running?.ended;
}
if (failed) console.error(`the logs are in ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
console.log(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
