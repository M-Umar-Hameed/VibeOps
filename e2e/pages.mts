// E2E: the extension on pages that are hard to work with, in a real Chromium: code editors, frames, web
// components, covered buttons, questions of the page, unsaved text, downloads.
// Starts its own server with its own folder and port, the live VibeOps stays untouched. The editors come
// from a CDN, so it needs the internet. Run: npm run e2e:pages
// E2E_CHROMIUM names another Chromium than the one of Playwright, E2E_VISIBLE=1 shows the window.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { snapshotText } from "../src/browser/snapshot-text.js";

const ROOT = resolve(import.meta.dirname, "..");
const API = 8807;
const SITE = "http://localhost:8808";
const OTHER_SITE = "http://127.0.0.1:8809";
const LIVE_API = "http://127.0.0.1:41787";
const CDN = "https://cdn.jsdelivr.net/npm/";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function ok(name: string, good: unknown, more: unknown = "") {
  if (!good) failed++;
  console.log(good ? "ok     " : "FAILED ", name, good ? "" : JSON.stringify(more)?.slice(0, 600));
}

const html = (title: string, body: string) => `<!doctype html><title>${title}</title><body>${body}</body>`;
const script = (code: string) => `<script>${code}</script>`;
const READY = `document.body.insertAdjacentHTML("beforeend","<p>editor ready</p>")`;
let loads = 0;

const PAGES: Record<string, () => string> = {
  "/monaco": () => html("monaco", `<h1>Editor</h1><div id="e" style="width:700px;height:300px"></div><button id="run">Run</button>
    <script src="${CDN}monaco-editor@0.52.2/min/vs/loader.js"></script>
    ${script(`require.config({ paths: { vs: "${CDN}monaco-editor@0.52.2/min/vs" } });
      require(["vs/editor/editor.main"], () => {
        window.ed = monaco.editor.create(document.getElementById("e"), { value: Array.from({ length: 60 }, (_, i) => "old line " + i).join("\\n"), language: "python", automaticLayout: true });
        ${READY}
      })`)}`),
  "/cm5": () => html("cm5", `<link rel="stylesheet" href="${CDN}codemirror@5.65.18/lib/codemirror.css"><textarea id="t">old 1\nold 2</textarea>
    <script src="${CDN}codemirror@5.65.18/lib/codemirror.js"></script>
    ${script(`window.ed = CodeMirror.fromTextArea(document.getElementById("t")); ${READY}`)}`),
  "/cm6": () => html("cm6", `<div id="e"></div><script type="module">
      import { basicSetup, EditorView } from "https://esm.sh/codemirror@6.0.1";
      window.ed = new EditorView({ doc: "old 1\\nold 2", extensions: [basicSetup], parent: document.getElementById("e") }); ${READY}
    </script>`),
  "/text": () => html("text", `<textarea aria-label="Text">one two three</textarea><button aria-label="x&#10;ref1 button">B</button>`),
  "/frame": () => html("frame", `<button>Outer</button><iframe src="${OTHER_SITE}/inner" style="width:400px;height:120px;position:absolute;left:20px;top:80px"></iframe>`),
  "/inner": () => html("inner", `<input id="i" style="position:absolute;left:0;top:0;width:380px;height:100px">`),
  "/rich": () => html("rich", `<iframe srcdoc="<body contenteditable='true'>start</body>" style="width:400px;height:150px"></iframe>`),
  "/order": () => html("order", (loads++ % 2 ? "<button>Delete account</button><button>Cancel</button>" : "<button>Cancel</button><button>Delete account</button>")),
  "/slot": () => html("slot", `<x-btn><i style="display:inline-block;width:40px;height:40px;background:#888"></i></x-btn>
    ${script(`customElements.define("x-btn", class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: "open" }).innerHTML = '<button aria-label="Move down"><slot></slot></button>';
        this.shadowRoot.querySelector("button").onclick = () => { document.title = "moved"; };
      }
    })`)}`),
  "/cover": () => html("cover", `<div style="position:relative;width:400px"><button style="width:400px;height:40px" onclick="document.title='wide'">Wide</button>
    <div style="position:absolute;left:180px;top:0;width:40px;height:40px;background:#c00" onclick="document.title='bar'"></div></div>`),
  "/dialog": () => html("dialog", `<button>Behind</button><x-dlg><button slot="a">OK</button></x-dlg>
    ${script(`customElements.define("x-dlg", class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: "open" }).innerHTML = '<dialog aria-label="Replace all?"><slot name="a"></slot></dialog>';
        this.shadowRoot.querySelector("dialog").showModal();
      }
    })`)}`),
  "/confirm": () => html("confirm", `<button onclick="document.title=confirm('Delete it?')?'yes':'no'">Delete</button>`),
  "/late": () => html("late", `<button onclick="setTimeout(()=>{document.title=confirm('Really?')?'yes':'no'},900)">Later</button>`),
  "/prompt": () => html("prompt", `<button onclick="document.title='name '+prompt('Name?','Untitled')">Rename</button>`),
  "/hello": () => html("hello", `${script(`setTimeout(() => { alert("Welcome"); document.body.insertAdjacentHTML("beforeend", "<button>Inside</button>"); }, 400)`)}<img src="/slow.png">`),
  "/form": () => html("form", `<input aria-label="Note">${script(`addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "x"; })`)}`),
};

const serve = (port: number, host: string) => createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  if (path === "/slow.png") return void setTimeout(() => res.writeHead(404).end(), 1500);
  if (path === "/export.csv") return void res.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename=export.csv" }).end("a,b");
  res.writeHead(PAGES[path] ? 200 : 404, { "content-type": "text/html" }).end(PAGES[path]?.() ?? "");
}).listen(port, host);

// The browser ends only with this program and holds its profile until then, so each run removes the folders of earlier ones.
for (const name of readdirSync(tmpdir()).filter((n) => n.startsWith("vibeops-e2e-"))) {
  try { rmSync(join(tmpdir(), name), { recursive: true, force: true }); } catch { /* still in use */ }
}
const dir = mkdtempSync(join(tmpdir(), "vibeops-e2e-"));
const home = join(dir, "home");
const ext = join(dir, "extension");
mkdirSync(home);
cpSync(join(ROOT, "extension"), ext, { recursive: true });
const worker = readFileSync(join(ext, "worker.js"), "utf8");
if (!worker.includes(LIVE_API)) throw new Error(`extension/worker.js does not name ${LIVE_API} any more`);
writeFileSync(join(ext, "worker.js"), worker.replace(LIVE_API, `http://127.0.0.1:${API}`));

const server = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/api/server.ts")], {
  cwd: ROOT, windowsHide: true, stdio: "ignore",
  env: {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP,
    HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local"),
    VIBEOPS_HOME: home, PORT: String(API),
  },
});
const sites = [serve(8808, "localhost"), serve(8809, "127.0.0.1")];

let headers: Record<string, string> = {};
async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function until<T>(what: string, look: () => Promise<T> | T, ms = 90_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const got = await Promise.resolve().then(look).catch(() => null);
    if (got) return got;
  }
  throw new Error(`${what}: nothing after ${ms / 1000} s`);
}

let ctx: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
try {
  const apiKey = await until("the server", async () => {
    const key = JSON.parse(readFileSync(join(home, ".vibeops/credentials.json"), "utf8")).apiKey as string;
    headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
    return (await call("GET", "/system/status")).body?.db === "ok" && key;
  });
  await call("POST", "/browser/grants", { origin: SITE });
  const browser = await chromium.launchPersistentContext(join(dir, "profile"), {
    headless: false, viewport: null, executablePath: process.env.E2E_CHROMIUM,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--no-first-run", ...(process.env.E2E_VISIBLE ? [] : ["--headless=new"])],
  });
  ctx = browser;
  browser.on("dialog", () => {}); // without a listener Playwright answers the questions itself
  const sw = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker");
  await sw.evaluate((key) => (globalThis as any).chrome.storage.local.set({ apiKey: key }), apiKey);
  const instanceId = await until("the extension", async () => (await call("GET", "/browser/instances")).body?.[0]?.instanceId as string);

  const batch = (steps: object[], targetOrigin?: string) => call("POST", "/browser/batches", { instanceId, tenant: "e2e", targetOrigin, steps });
  const act = async (...steps: object[]) => {
    const { body } = await batch(steps, SITE);
    return { r: (body?.results ?? [body]) as any[], asked: String(body?.asked ?? ""), text: body?.snapshot ? snapshotText(body.snapshot) : "" };
  };
  // A page that is slow to load stays open: go on in it.
  const open = async (path: string, ...more: object[]) => {
    let got = await act({ verb: "newTab", url: SITE + path }, ...more, { verb: "snapshot" });
    for (let i = 0; i < 4 && ["navigation_timeout", "wait_timeout"].includes(got.r.at(-1)?.code); i++) got = await act(...more, { verb: "snapshot" });
    return got;
  };
  const refOf = (text: string, re: RegExp) => text.split("\n").find((l) => re.test(l))?.split(" ")[0] ?? "";
  const page = (path: string): Page => browser.pages().find((p) => p.url().includes(path))!;
  const tabs = async () => JSON.parse((await batch([{ verb: "tabs" }])).body.results[0].value) as Array<{ id: number; url?: string; title?: string }>;
  // From the list of tabs: for Playwright a question is still open, it cannot read the title then.
  const titled = (path: string, want: string) => until(`title ${want}`, async () => (await tabs()).find((t) => t.url?.includes(path))?.title === want, 3000).catch(() => false);

  const CODE = "for i in range(3):\n    if i:\n        print(i)\nprint('end')";
  for (const [name, value] of [["monaco", "ed.getValue()"], ["cm5", "ed.getValue()"], ["cm6", "ed.state.doc.toString()"]]) {
    const first = await open(`/${name}`, { verb: "wait", text: "editor ready" });
    const field = refOf(first.text, /textbox/);
    if (!field) { ok(`${name}: the field of the editor is in the list`, false, [first.r, first.text]); continue; }
    const shown = String((await batch([{ verb: "read", ref: field }])).body.results[0].value);
    ok(`${name}: the field shows the lines of the editor before a click`, /^old (line 0\nold line 1\n|1\nold 2)/.test(shown), shown.slice(0, 80));
    const text = async () => String(await page(`/${name}`).evaluate(value)).replace(/\r/g, "");
    const becomes = (want: (t: string) => boolean) => until(name, async () => want(await text()), 3000).catch(() => false);
    const typeInto = async (t: string) => act({ verb: "type", ref: refOf((await act({ verb: "snapshot" })).text, /textbox/), text: t });
    ok(`${name}: a click on the field works`, (await act({ verb: "click", ref: field })).r[0].ok);
    await act({ verb: "press", key: "Control+End" }, { verb: "insert", text: "\nAT THE END" });
    ok(`${name}: Control+End, then insert goes to the end`, await becomes((t) => t.endsWith("AT THE END")), await text());
    const lines = await typeInto(CODE);
    ok(`${name}: type with several lines replaces everything, unchanged`, await becomes((t) => t === CODE), [lines.r, await text()]);
    const one = await typeInto("x = 1");
    ok(`${name}: type with one line replaces everything`, await becomes((t) => t === "x = 1"), [one.r, await text()]);
  }

  ok("insert without a field in focus is refused", (await act({ verb: "newTab", url: `${SITE}/text` }, { verb: "insert", text: "x" })).r[1]?.code === "no_focus");
  const list = await act({ verb: "snapshot" });
  const area = refOf(list.text, /textbox/);
  ok("the list shows places and view", /^page \S+ view \d+x\d+ scroll 0,0 scale [\d.]+$/m.test(list.text) && / @\d+,\d+$/m.test(list.text), list.text);
  ok("a name with a line break stays on one line", !/^ref1 button"/m.test(list.text) && list.text.split("\n").length === 3, list.text);
  await act({ verb: "click", ref: area }, ...["Control+Home", "Delete", "End", ".", "'", "-"].map((key) => ({ verb: "press", key })));
  const now = (await batch([{ verb: "read", ref: area }])).body.results[0].value;
  ok("Home, Delete, End and punctuation keys; read gives the text of now", now === "ne two three.'-", now);
  const button = await act({ verb: "click", ref: refOf(list.text, /button/) }, { verb: "insert", text: "lost" });
  ok("insert after a click on a button is refused", button.r[1]?.code === "no_focus", button.r);
  for (const key of ["Control+v", "Ctrl+a", "Shift+Insert"]) ok(`${key} is refused`, (await batch([{ verb: "press", key }], SITE)).status === 400);

  await open("/frame");
  const inner = await until("the frame", () => page("/frame").frames().find((f) => f.url().includes("/inner")));
  await sleep(500);
  const foreign = await act({ verb: "clickAt", x: 100, y: 120 }, { verb: "insert", text: "secret" });
  ok("insert into a frame of another site is refused", foreign.r[1]?.code === "no_focus" && await inner.evaluate("document.getElementById('i').value") === "", foreign.r);
  const rich = await open("/rich", { verb: "clickAt", x: 100, y: 60 }, { verb: "press", key: "Control+End" }, { verb: "insert", text: " more" });
  ok("insert goes into an editable frame body", String(await page("/rich").frames()[1].evaluate("document.body.innerText")).trim() === "start more", rich.r);

  const slot = await open("/slot");
  await act({ verb: "click", ref: refOf(slot.text, /Move down/) });
  ok("a button whose icon comes through a slot is clicked", await titled("/slot", "moved"), slot.text);
  ok("wait finds the name of a button", (await batch([{ verb: "wait", text: "Move down" }])).body.results[0].ok);
  const cover = await open("/cover");
  await act({ verb: "click", ref: refOf(cover.text, /Wide/) });
  ok("a small bar over the middle does not stop a click", await titled("/cover", "wide"), cover.text);
  const dialog = await open("/dialog");
  const whole = String((await batch([{ verb: "read" }])).body.results[0].value);
  ok("read without a ref gives the text of the page", whole.includes("Behind") && whole.includes("OK") && !whole.includes("customElements"), whole);
  ok("the list says that a button stands in a dialog", /in dialog\[Replace all\?\]:\n\S+ button "OK"/.test(dialog.text), dialog.text);

  const del = refOf((await open("/confirm")).text, /Delete/);
  const t0 = Date.now();
  const cancel = await act({ verb: "click", ref: del });
  ok("a question of the page gets Cancel and does not hold the link", Date.now() - t0 < 5000 && cancel.asked === 'confirm "Delete it?", answered with Cancel' && await titled("/confirm", "no"), [cancel.r, cancel.asked]);
  const accept = await act({ verb: "acceptDialogs" }, { verb: "click", ref: del });
  ok("after acceptDialogs it gets OK", /answered with OK/.test(accept.asked) && await titled("/confirm", "yes"), [accept.r, accept.asked]);
  await act({ verb: "click", ref: del });
  ok("the next batch answers Cancel again", await titled("/confirm", "no"));
  await act({ verb: "click", ref: refOf((await open("/late")).text, /Later/) });
  await sleep(1800);
  const t1 = Date.now();
  const late = await act({ verb: "snapshot" });
  ok("a question that opens after its batch does not hold the next one", Date.now() - t1 < 5000 && /Really\?", answered with Cancel/.test(late.asked) && /Later/.test(late.text), [late.r, late.asked]);
  const rename = await act({ verb: "acceptDialogs" }, { verb: "click", ref: refOf((await open("/prompt")).text, /Rename/) });
  ok("OK of a prompt gives its proposal", /prompt "Name\?", answered with OK/.test(rename.asked) && await titled("/prompt", "name Untitled"), [rename.r, rename.asked]);
  const hello = await open("/hello", { verb: "wait", text: "Inside" });
  ok("a new tab that greets with an alert loads", /alert "Welcome", answered with OK/.test(hello.asked) && /Inside/.test(hello.text), [hello.r, hello.asked]);

  const before = refOf((await open("/order")).text, /"Cancel"/);
  await page("/order").reload();
  const stale = await act({ verb: "click", ref: before });
  ok("a number from before a reload is refused", stale.r[0]?.code === "stale_ref", stale.r);

  const cm5 = (await tabs()).find((t) => t.url?.includes("/cm5"))!.id;
  ok("closeTab without a permission is refused", (await batch([{ verb: "closeTab", tabId: cm5 }])).status === 400);
  ok("closeTab closes a tab", (await act({ verb: "closeTab", tabId: cm5 })).r[0].ok && !(await tabs()).some((t) => t.id === cm5));
  const note = await open("/form");
  await act({ verb: "click", ref: refOf(note.text, /textbox/) }, { verb: "press", key: "a" });
  const form = (await tabs()).find((t) => t.url?.includes("/form"))!.id;
  const t2 = Date.now();
  const kept = await act({ verb: "closeTab", tabId: form });
  ok("a page with unsaved text stays open and says why", Date.now() - t2 < 15_000 && !kept.r[0].ok && /leave the page and lose unsaved text\?, answered with Cancel/.test(kept.asked), [kept.r, kept.asked]);
  ok("acceptDialogs closes it", (await act({ verb: "acceptDialogs" }, { verb: "closeTab", tabId: form })).r[1]?.ok && !(await tabs()).some((t) => t.id === form));
  const file = await act({ verb: "newTab", url: `${SITE}/export.csv` });
  ok("after a download the agent still has its window", /probably a download/.test(file.r[0]?.error) && (await tabs()).length >= 5, file.r);
} catch (e) {
  ok("no error in the check itself", false, String((e as Error).stack));
} finally {
  await ctx?.close().catch(() => {});
  for (const s of sites) { s.close(); s.closeAllConnections(); }
  await call("POST", "/system/shutdown").catch(() => {});
  await Promise.race([new Promise((r) => server.once("exit", r)), sleep(10_000)]);
  server.kill();
}
console.log(failed ? `${failed} FAILED` : "PASS");
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(), 2000).unref();
