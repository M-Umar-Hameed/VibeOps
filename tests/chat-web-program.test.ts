import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "../src/api/app.js";
import * as store from "../src/chat/store.js";
import { buildWebTools, WEB_READ_CAP, type HttpResponse } from "../src/chat/web.js";
import { createActor } from "../src/services/actors.js";
import { getSetting, setSetting } from "../src/services/settings.js";

process.env.EMBED_PROVIDER = "fake";

const STUB = resolvePath(fileURLToPath(new URL("./fixtures/chat-web-program-stub.mjs", import.meta.url)));
const FAKE_SERVER_KEY = "srv_" + "secret_value";
const FAKE_VIBEOPS_VAR = "vo_" + "internal_value";
const PUBLIC_DNS = async (host: string) => {
  if (host === "internal.example") return [{ address: "10.0.0.9", family: 4 }];
  return [{ address: "93.184.216.34", family: 4 }];
};

function makeLaunch(calls: { program: string; args: string[] }[]) {
  return (program: string, args: string[]) => {
    calls.push({ program, args });
    return { file: process.execPath, args: [STUB, ...args] };
  };
}

function stripFence(raw: string): string {
  return raw.replace(/^<UNTRUSTED label="web">\n/, "").replace(/\n<\/UNTRUSTED>$/, "");
}

describe("chat web read program", () => {
  let prevKey: string | undefined;
  let prevVo: string | undefined;
  let dir: string;

  beforeEach(() => {
    prevKey = process.env.TEST_API_KEY;
    prevVo = process.env.VIBEOPS_TEST_SECRET;
    process.env.TEST_API_KEY = FAKE_SERVER_KEY;
    process.env.VIBEOPS_TEST_SECRET = FAKE_VIBEOPS_VAR;
    dir = mkdtempSync(join(tmpdir(), "web-prog-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (prevKey === undefined) delete process.env.TEST_API_KEY;
    else process.env.TEST_API_KEY = prevKey;
    if (prevVo === undefined) delete process.env.VIBEOPS_TEST_SECRET;
    else process.env.VIBEOPS_TEST_SECRET = prevVo;
    rmSync(dir, { recursive: true, force: true });
    await setSetting("chat.read.program", "");
  });

  it("a page that needs JavaScript is read with the installed program", async () => {
    const sess = await store.createSession("js read", "loc::local-test");
    const calls: { program: string; args: string[] }[] = [];
    const tools = buildWebTools({
      sessionId: sess.id,
      settings: { provider: "none", readProgram: "/opt/obscura" },
      resolve: PUBLIC_DNS,
      launch: makeLaunch(calls),
      send: async (url): Promise<HttpResponse> => {
        if (url.hostname === "start.example") {
          return { status: 302, headers: { location: "https://final.example/app" }, body: "" };
        }
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<html><head><script src='/app.js'></script></head><body><div id='root'>Loading</div></body></html>",
        };
      },
    });
    const read = tools.find((t) => t.name === "web_read")!;
    const out = await read.run({ url: "https://start.example/go" });

    expect(out).toMatch(/^<UNTRUSTED label="web">\n# Rendered/);
    expect(calls).toEqual([
      { program: "/opt/obscura", args: ["fetch", "https://final.example/app", "--dump", "markdown", "--timeout", "15"] },
    ]);

    const inner = stripFence(out);
    const jsonLine = inner.split("\n").find((l) => l.startsWith("{"))!;
    const parsed = JSON.parse(jsonLine) as { argv: string[]; env: Record<string, string> };
    expect(parsed.argv).toEqual(["fetch", "https://final.example/app", "--dump", "markdown", "--timeout", "15"]);
    expect(parsed.env.TEST_API_KEY).toBeUndefined();
    expect(Object.keys(parsed.env).some((k) => k.toUpperCase().startsWith("VIBEOPS_"))).toBe(false);
    expect(Object.values(parsed.env)).not.toContain(FAKE_SERVER_KEY);
    expect(Object.values(parsed.env)).not.toContain(FAKE_VIBEOPS_VAR);

    const after = await store.getSession(sess.id);
    expect(after?.foreignRead?.origins).toContain("final.example");
  });

  it("does not launch for a full page, plain text page, or HTML without a script", async () => {
    const calls: { program: string; args: string[] }[] = [];
    const responses: Record<string, HttpResponse> = {
      "/full": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: `<html><head><script>1</script></head><body><p>${"word ".repeat(120)}</p></body></html>`,
      },
      "/plain": {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "<script>not html</script> tiny",
      },
      "/noscript": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: "<html><body><p>Short static page</p></body></html>",
      },
    };
    const [read] = buildWebTools({
      settings: { provider: "none", readProgram: "/opt/obscura" },
      resolve: PUBLIC_DNS,
      launch: makeLaunch(calls),
      send: async (url) => responses[url.pathname],
    });

    expect(await read.run({ url: "https://site.example/full" })).toContain("word");
    expect(await read.run({ url: "https://site.example/plain" })).toContain("tiny");
    expect(await read.run({ url: "https://site.example/noscript" })).toContain("Short static page");
    expect(calls).toHaveLength(0);
  });

  it("never reaches the program for a private address or a redirect to one", async () => {
    const calls: { program: string; args: string[] }[] = [];
    const [read] = buildWebTools({
      settings: { provider: "none", readProgram: "/opt/obscura" },
      resolve: PUBLIC_DNS,
      launch: makeLaunch(calls),
      send: async () => ({ status: 302, headers: { location: "http://internal.example/secret" }, body: "" }),
    });

    expect(await read.run({ url: "http://127.0.0.1/app" })).toMatch(/^refused:/);
    expect(await read.run({ url: "http://internal.example/app" })).toMatch(/^refused:/);
    expect(await read.run({ url: "https://bounce.example/app" })).toMatch(/^refused:/);
    expect(calls).toHaveLength(0);
  });

  it("keeps plain text when the program fails, returns less, or hangs, and cuts big output", async () => {
    const plain = "Plain fallback text here";
    const calls: { program: string; args: string[] }[] = [];
    const [read] = buildWebTools({
      settings: { provider: "none", readProgram: "/opt/obscura" },
      resolve: PUBLIC_DNS,
      launch: makeLaunch(calls),
      send: async () => ({
        status: 200,
        headers: { "content-type": "text/html" },
        body: `<html><head><script src='/a.js'></script></head><body><p>${plain}</p></body></html>`,
      }),
    });

    expect(stripFence(await read.run({ url: "https://site.example/fail" }))).toBe(plain);
    expect(stripFence(await read.run({ url: "https://site.example/short" }))).toBe(plain);

    const big = stripFence(await read.run({ url: "https://site.example/big" }));
    expect(big.length).toBe(WEB_READ_CAP);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hangPromise = read.run({ url: "https://site.example/hang" });
    await vi.advanceTimersByTimeAsync(25_000);
    const hung = await hangPromise;
    expect(stripFence(hung)).toBe(plain);
  });

  it("validates chat.read.program via PATCH /settings/chat.read.program", async () => {
    const { apiKey } = await createActor({ name: `web-prog-admin-${Date.now()}`, kind: "human", role: "admin" });
    const patch = (value: string) =>
      app.request("/settings/chat.read.program", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ value }),
      });

    const wrongName = join(dir, "other.exe");
    writeFileSync(wrongName, "");
    const folder = join(dir, "obscura");
    mkdirSync(folder);
    const missing = join(dir, "missing", "obscura");
    const valid = join(dir, "sub");
    mkdirSync(valid);
    const validExe = join(valid, "obscura.exe");
    writeFileSync(validExe, "");

    for (const bad of [wrongName, "obscura", "./obscura", missing, folder]) {
      const res = await patch(bad);
      expect(res.status, bad).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toMatch(/obscura/i);
    }

    const ok = await patch(validExe);
    expect(ok.status).toBe(200);
    expect(await getSetting("chat.read.program")).toBe(validExe);

    const cleared = await patch("");
    expect(cleared.status).toBe(200);
    expect(await getSetting("chat.read.program")).toBe("");
  });
});
