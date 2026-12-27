// E2E: the first start on a computer with no agent program. Welcome dialog, a project with a folder, the three
// ways, "Local models" leads to its card, the model is added there, the chat answers with it, and a Forge ticket
// runs with it to review. Starts its own server, empty home, temp folder, ports and a scripted OpenAI-compatible
// model server. PATH holds only the system folders and git, so no agent program is found. The installed VibeOps
// stays untouched.
// Run: npx tsx e2e/first-run.mts
// E2E_CHROMIUM names the Chromium binary, E2E_VISIBLE=1 shows the window.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, join, normalize, resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";

const ROOT = resolve(import.meta.dirname, "..");
const SHOTS_DIR = join(tmpdir(), "vibeops-e2e-first-run-shots");
const PROJECT_NAME = "E2E First Start";
const LANE = "e2e-local";
const MODEL = "e2e-model";
const CHAT_MARK = "E2E chat check";
const CHAT_ANSWER = "Hello from the local model.";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
  ".ico": "image/x-icon",
};

const API_PREFIXES = [
  "/chat", "/projects", "/tickets", "/forge", "/events", "/system", "/browser", "/relay",
  "/knowledge", "/settings", "/actors", "/search", "/mcp", "/skills", "/council", "/export",
  "/jobs", "/engine", "/local-engine", "/local-llm", "/health",
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runStart = Date.now();
let failed = 0;

function record(name: string, good: unknown, ms: number, detail = "") {
  if (!good) failed++;
  const secs = (ms / 1000).toFixed(1);
  console.log(`${good ? "ok  " : "FAIL"} ${name} (${secs}s)${!good && detail ? `: ${detail.replace(/\s+/g, " ").slice(0, 300)}` : ""}`);
}

function listenFree(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePort((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function isApiPath(pathname: string, req: IncomingMessage): boolean {
  if (pathname.startsWith("/events")) return true;
  if (req.method !== "GET" && req.method !== "HEAD") return true;
  if ((req.headers.accept ?? "").includes("text/event-stream")) return true;
  if ((req.headers.accept ?? "").includes("text/html")) return false;
  return API_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

// The built app is served from its own port; its API calls go to the server of this run.
function createStaticProxy(distDir: string, apiPort: number): Server {
  return createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0];
    if (isApiPath(pathname, req)) {
      const proxyReq = httpRequest(
        { hostname: "127.0.0.1", port: apiPort, path: rawUrl, method: req.method, headers: req.headers },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on("error", (e) => {
        if (!res.headersSent) sendJson(res, 502, { error: `proxy error: ${e.message}` });
        else res.end();
      });
      req.on("aborted", () => proxyReq.destroy());
      res.on("close", () => { if (!res.writableEnded) proxyReq.destroy(); });
      req.pipe(proxyReq);
      return;
    }
    const rel = pathname === "/" ? "index.html" : normalize(pathname).replace(/^([/\\])+/, "");
    const candidate = join(distDir, rel);
    const inside = resolve(candidate).startsWith(resolve(distDir));
    const file = inside && existsSync(candidate) && !candidate.endsWith("/") && extname(candidate) ? candidate : join(distDir, "index.html");
    try {
      res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream" });
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404).end("not found");
    }
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

// The folders the server may find programs in: the system folders and the folder of git, nothing else.
function allowedFolders(): string[] {
  const finder = process.platform === "win32" ? "where" : "which";
  const gitDir = dirname(execFileSync(finder, ["git"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0].trim());
  const sysRoot = process.env.SYSTEMROOT ?? process.env.WINDIR ?? "";
  const system = process.platform === "win32"
    ? (sysRoot ? [join(sysRoot, "System32"), sysRoot] : [])
    : ["/usr/bin", "/bin"];
  return [...system, gitDir];
}

function toolCallReply(name: string, args: unknown) {
  return {
    id: "chatcmpl-e2e",
    object: "chat.completion",
    model: MODEL,
    choices: [{
      index: 0,
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: `call_${Math.random().toString(36).slice(2, 10)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  };
}

function textReply(content: string) {
  return {
    id: "chatcmpl-e2e",
    object: "chat.completion",
    model: MODEL,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n");
  return "";
}

async function until<T>(what: string, look: () => Promise<T> | T, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    const got = await Promise.resolve().then(look).catch(() => null);
    if (got) return got;
  }
  throw new Error(`${what}: nothing after ${ms / 1000} s`);
}

function buildApp(distDir: string, apiBase: string, apiKey: string): Promise<void> {
  const viteBin = join(ROOT, "app", "node_modules", "vite", "bin", "vite.js");
  return new Promise((resolveBuild, reject) => {
    const child = spawn(process.execPath, [viteBin, "build", "--outDir", distDir, "--emptyOutDir"], {
      cwd: join(ROOT, "app"),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, VITE_API_BASE: apiBase, VITE_API_KEY: apiKey },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { out += d.toString("utf8"); });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolveBuild();
      else reject(new Error(`vite build exited ${code}:\n${out.slice(-2000)}`));
    });
  });
}

// The scripted model. It answers the chat, the Forge work stage (one write_file call, then its report) and the
// Forge review (a passing verdict). Requests are told apart by their text and tools.
const modelServer = createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0].replace(/^\/v1(?=\/)/, "");
  if (req.method === "GET" && path === "/models") {
    sendJson(res, 200, { data: [{ id: MODEL, context_length: 32768 }] });
    return;
  }
  if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const body = await readJsonBody(req);
  const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
  const all = messages.map((m) => textOf(m.content)).join("\n");
  const tools: string[] = (Array.isArray(body.tools) ? body.tools : []).map((t: any) => t?.function?.name);
  if (all.includes(CHAT_MARK)) {
    sendJson(res, 200, textReply(CHAT_ANSWER));
    return;
  }
  if (tools.includes("write_file")) {
    const wrote = messages.some((m) => m.role === "tool");
    sendJson(res, 200, wrote
      ? textReply("REPORT:\nCreated forge.txt with one line.")
      : toolCallReply("write_file", { path: "forge.txt", content: "built\n" }));
    return;
  }
  if (all.includes("VERDICT: PASS or VERDICT: FAIL")) {
    sendJson(res, 200, textReply("Diff looks clean.\n\nVERDICT: PASS"));
    return;
  }
  sendJson(res, 200, textReply("Plan to create forge.txt in the project.\n1. Create forge.txt with one line.\n\nFiles: forge.txt\nACCEPTANCE-TEST: none (e2e first start)"));
});

let apiPort = 0;
let appPort = 0;
let modelPort = 0;
let appServer: Server | undefined;
let server: ChildProcess | undefined;
let ctx: BrowserContext | undefined;
let headers: Record<string, string> = {};
let openPage: Page | undefined;
const consoleErrors: string[] = [];

function watchPage(p: Page) {
  p.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(`console: ${msg.text()}`);
  });
  p.on("pageerror", (err) => {
    consoleErrors.push(`pageerror: ${err.message}`);
  });
}

async function apiCall(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${apiPort}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: join(SHOTS_DIR, name) });
}

// A step that throws fails; page errors are printed with it, they do not fail a step on their own.
async function runStep(name: string, fn: () => Promise<void>) {
  const t0 = Date.now();
  const errStart = consoleErrors.length;
  try {
    await fn();
    const seen = consoleErrors.slice(errStart);
    record(name, true, Date.now() - t0, seen.length ? `(${seen.length} page errors: ${seen[0]})` : "");
  } catch (e) {
    if (openPage) await shot(openPage, `failed-${name.split(".")[0]}.png`).catch(() => {});
    record(name, false, Date.now() - t0, String((e as Error)?.message ?? e));
  }
}

const dir = mkdtempSync(join(tmpdir(), "vibeops-e2e-first-run-"));
const home = join(dir, "home");
const projectDir = join(dir, "project");
const distDir = join(dir, "app");
const relayConfigPath = join(dir, "relay.json");

mkdirSync(home, { recursive: true });
mkdirSync(projectDir, { recursive: true });
rmSync(SHOTS_DIR, { recursive: true, force: true });
mkdirSync(SHOTS_DIR, { recursive: true });

// Project fixture: a git repository with one file.
git(projectDir, "init", "-b", "main");
git(projectDir, "config", "user.email", "e2e@example.invalid");
git(projectDir, "config", "user.name", "E2E");
git(projectDir, "config", "core.autocrlf", "false");
writeFileSync(join(projectDir, "README.md"), "# First start\n", "utf8");
git(projectDir, "add", "-A");
git(projectDir, "commit", "-m", "initial fixture");

try {
  modelPort = await listenFree(modelServer);
  const tmpApi = createServer();
  apiPort = await listenFree(tmpApi);
  await closeServer(tmpApi);
  const tmpApp = createServer();
  appPort = await listenFree(tmpApp);
  await closeServer(tmpApp);

  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    VIBEOPS_HOME: home,
    VIBEOPS_RELAY_CONFIG: relayConfigPath,
    PORT: String(apiPort),
    EMBED_PROVIDER: "fake",
    PATH: allowedFolders().join(delimiter),
    APPDATA: join(home, "AppData/Roaming"),
    LOCALAPPDATA: join(home, "AppData/Local"),
  };
  for (const k of ["SYSTEMROOT", "TEMP", "TMP"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }

  server = spawn(process.execPath, ["--import", "tsx", join(ROOT, "src/api/server.ts")], {
    cwd: ROOT,
    windowsHide: true,
    stdio: "ignore",
    env,
  });

  const apiKey = await until("the server", async () => {
    const credPath = join(home, ".vibeops", "credentials.json");
    if (!existsSync(credPath)) return null;
    const key = JSON.parse(readFileSync(credPath, "utf8")).apiKey as string;
    headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
    return (await apiCall("GET", "/system/status")).body?.db === "ok" ? key : null;
  }, 90_000);

  const appOrigin = `http://127.0.0.1:${appPort}`;
  await buildApp(distDir, appOrigin, apiKey);
  appServer = createStaticProxy(distDir, apiPort);
  await new Promise<void>((resolveListen, reject) => {
    appServer!.once("error", reject);
    appServer!.listen(appPort, "127.0.0.1", () => { appServer!.off("error", reject); resolveListen(); });
  });

  const browser = await chromium.launchPersistentContext(join(dir, "profile"), {
    headless: false,
    viewport: { width: 1280, height: 800 },
    executablePath: process.env.E2E_CHROMIUM,
    args: ["--no-first-run", ...(process.env.E2E_VISIBLE ? [] : ["--headless=new"])],
  });
  ctx = browser;
  const page = browser.pages()[0] ?? await browser.newPage();
  openPage = page;
  watchPage(page);
  await page.goto(`${appOrigin}/`, { waitUntil: "domcontentloaded" });

  await runStep("1. the welcome dialog opens on a computer with no agent program", async () => {
    await page.getByRole("heading", { name: "Welcome to VibeOps" }).waitFor({ state: "visible", timeout: 60_000 });
    await shot(page, "01-welcome.png");
  });

  await runStep("2. the project with its folder is made, and step 2 asks who does the work", async () => {
    await page.getByLabel("Project name").fill(PROJECT_NAME);
    await page.getByLabel("Project folder").fill(projectDir);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.getByText("Step 2 of 2: who does the work").waitFor({ state: "visible", timeout: 30_000 });
  });

  await runStep("3. the three ways are shown", async () => {
    for (const text of ["A program with your own subscription:", "A model on this computer:", "An API key, for example from OpenRouter:"]) {
      await page.getByText(text).first().waitFor({ state: "visible", timeout: 30_000 });
    }
    await page.getByRole("button", { name: "Open the chat" }).waitFor({ state: "visible", timeout: 10_000 });
    await shot(page, "03-three-ways.png");
  });

  await runStep("4. Local models ends the welcome dialog and opens its card in view", async () => {
    await page.getByRole("link", { name: "Local models" }).click();
    await page.waitForURL(/\/settings\?tab=ai#local-models$/, { timeout: 15_000 });
    await page.getByRole("heading", { name: "Local models" }).waitFor({ state: "visible", timeout: 15_000 });
    await until("the card in view", async () => (await page.locator("#local-models").evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return top >= 0 && top < window.innerHeight;
    })) ? true : null, 10_000);
    if (await page.locator("dialog[open]").count()) throw new Error("the welcome dialog is still open");
    await shot(page, "04-local-models.png");
  });

  await runStep("5. the model is added on the page", async () => {
    await page.locator("#local-lane-name").fill(LANE);
    await page.locator("#local-lane-url").fill(`http://127.0.0.1:${modelPort}/v1`);
    await page.locator("#local-lane-model").fill(MODEL);
    await page.getByRole("button", { name: "Add and check" }).click();
    await page.locator("#local-models").getByText(LANE, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    const agents = await apiCall("GET", "/forge/agents");
    if (!Array.isArray(agents.body) || !agents.body.some((a: any) => a.name === LANE)) throw new Error(`lane ${LANE} is not in /forge/agents`);
    await shot(page, "05-model-added.png");
  });

  await runStep("6. the chat answers with the model", async () => {
    await page.getByRole("link", { name: /Chat$/ }).click();
    const message = page.locator('textarea[aria-label="Message"]');
    await message.waitFor({ state: "visible", timeout: 30_000 });
    const project = page.locator('select[aria-label="Project"]');
    if (await project.count()) await project.selectOption({ label: PROJECT_NAME });
    await page.locator('select[aria-label="Agent"]').selectOption(`${LANE}::${MODEL}`);
    await message.fill(`${CHAT_MARK}: say hello`);
    await page.locator("button", { hasText: /^Send$/ }).last().click();
    await page.getByText(CHAT_ANSWER).first().waitFor({ state: "visible", timeout: 60_000 });
    await shot(page, "06-chat.png");
  });

  await runStep("7. a ticket on the Forge page runs with the model to review", async () => {
    await page.getByRole("link", { name: /Forge$/ }).click();
    await page.getByPlaceholder("Describe the work. First line becomes the title.").fill("Add forge.txt\nCreate forge.txt with one line.");
    await page.getByRole("button", { name: "Run it" }).click();
    await page.getByRole("heading", { name: "Review (1)" }).waitFor({ state: "visible", timeout: 180_000 });
    await shot(page, "07-forge-review.png");
  });
} catch (e) {
  record("setup/runtime", false, Date.now() - runStart, String((e as Error)?.stack ?? e));
} finally {
  await ctx?.close().catch(() => {});
  await Promise.all([closeServer(appServer), closeServer(modelServer)]);
  if (apiPort && headers.authorization) {
    await apiCall("POST", "/system/shutdown").catch(() => {});
  }
  if (server && server.exitCode === null) {
    await Promise.race([new Promise((r) => server!.once("exit", r)), sleep(10_000)]);
    server.kill();
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const totalSecs = ((Date.now() - runStart) / 1000).toFixed(1);
console.log(`shots: ${SHOTS_DIR}`);
console.log(`total: ${totalSecs}s`);
console.log(failed ? `${failed} FAILED` : "PASS");
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(), 2000).unref();
