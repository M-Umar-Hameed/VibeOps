import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { basename, isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { killTree } from "../relay/invoke.js";
import { fenceUntrusted } from "../relay/prompts.js";
import { getSetting } from "../services/settings.js";
import type { LoopTool } from "./file-tools.js";
import * as store from "./store.js";

export const WEB_TIMEOUT_MS = 15_000;
export const WEB_READ_CAP = 20_000;
export const WEB_SEARCH_CAP = 8;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const READ_PROGRAM_TIMEOUT_MS = 25_000;
const READ_PROGRAM_MIN_TEXT = 400;
const READ_PROGRAM_ENV_KEYS = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "LANG", "LC_ALL",
]);

export type SearchProvider = "none" | "brave" | "searxng";
export type SearchSettings = { provider: SearchProvider; braveKey?: string; searxngUrl?: string; readProgram?: string };

export type LookupEntry = { address: string; family: number };
export type LookupFn = (host: string) => Promise<LookupEntry[]>;
export type HttpResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
export type SendFn = (
  url: URL,
  opts: { headers: Record<string, string>; timeoutMs: number; signal?: AbortSignal; checkAddr?: (addr: string) => boolean },
) => Promise<HttpResponse>;

export type WebToolsOpts = {
  sessionId?: string;
  settings: SearchSettings;
  signal?: AbortSignal;
  ownText?: string; // what the owner wrote in this chat
  ask?: (tool: string, input: unknown) => Promise<{ kind: "allow" } | { kind: "refuse"; text: string }>;
  resolve?: LookupFn;
  send?: SendFn;
  launch?: (program: string, args: string[]) => { file: string; args: string[] };
};

export function parseReadProgram(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed) || !/^obscura(\.exe)?$/i.test(basename(trimmed))) return null;
  return trimmed;
}

export async function loadSearchSettings(): Promise<SearchSettings> {
  const raw = ((await getSetting("chat.search.provider")) ?? "none").trim().toLowerCase();
  const provider: SearchProvider = raw === "brave" || raw === "searxng" ? raw : "none";
  const braveKey = ((await getSetting("chat.search.braveKey")) ?? "").trim() || undefined;
  const searxngUrl = ((await getSetting("chat.search.searxngUrl")) ?? "").trim() || undefined;
  const parsedProgram = parseReadProgram((await getSetting("chat.read.program")) ?? "");
  const readProgram = parsedProgram && statSync(parsedProgram, { throwIfNoEntry: false })?.isFile()
    ? parsedProgram
    : undefined;
  return { provider, braveKey, searxngUrl, readProgram };
}

// An IPv4 address written as IPv6 (::ffff:10.0.0.1) is checked against the IPv4 list by BlockList itself.
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv6");

export function isBlockedAddress(raw: string): boolean {
  const addr = raw.trim().replace(/^\[|\]$/g, "").split("%")[0];
  const kind = isIP(addr);
  return !kind || NOT_PUBLIC.check(addr, kind === 6 ? "ipv6" : "ipv4");
}

// Addresses that a search gave, per chat, for this run of the server.
const found = new Map<string, Set<string>>();

export function noteFound(sessionId: string | undefined, urls: string[]): void {
  if (!sessionId || !urls.length) return;
  const mine = found.get(sessionId) ?? new Set<string>();
  for (const u of urls) if (u) mine.add(u);
  found.set(sessionId, mine);
}

const defaultResolve: LookupFn = async (host) => dnsLookup(host, { all: true, verbatim: true });

const defaultSend: SendFn = (url, opts) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? httpsRequest : httpRequest;
    const reqOpts: Parameters<typeof httpRequest>[1] = {
      method: "GET",
      headers: opts.headers,
      timeout: opts.timeoutMs,
      signal: opts.signal,
    };
    // Re-check resolved addresses at connect time so DNS rebinding cannot slip past the pre-check.
    if (opts.checkAddr) {
      reqOpts.lookup = (hostname, lookupOpts, cb) => {
        dnsLookup(hostname, { all: true, verbatim: true }).then((addrs) => {
          if (!addrs.length || addrs.some((a) => !opts.checkAddr!(a.address))) {
            cb(new Error("refused: private or local address"), "", 4);
            return;
          }
          if ((lookupOpts as { all?: boolean })?.all) {
            (cb as (err: NodeJS.ErrnoException | null, addresses: LookupEntry[]) => void)(null, addrs);
            return;
          }
          const want = (lookupOpts as { family?: number })?.family;
          const pick = (want ? addrs.find((a) => a.family === want) : undefined) ?? addrs[0];
          cb(null, pick.address, pick.family);
        }, (err) => cb(err as NodeJS.ErrnoException, "", 4));
      };
    }
    const req = mod(url, reqOpts, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (total >= MAX_BODY_BYTES) return;
        const take = Math.min(chunk.length, MAX_BODY_BYTES - total);
        chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        total += take;
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`timed out after ${opts.timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });

function headerStr(headers: HttpResponse["headers"], name: string): string {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  const v = key ? headers[key] : undefined;
  return Array.isArray(v) ? v[0] ?? "" : v ?? "";
}

function parseHttpUrl(raw: string): URL | string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "refused: invalid URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return `refused: only http and https URLs are allowed (got ${url.protocol})`;
  }
  if (!url.hostname) return "refused: URL has no host";
  return url;
}

async function checkPublicHost(url: URL, resolve: LookupFn): Promise<string | null> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    return isBlockedAddress(host) ? `refused: private or local address (${host})` : null;
  }
  let addrs: LookupEntry[];
  try {
    addrs = await resolve(host);
  } catch (e) {
    return `refused: could not resolve ${host}: ${(e as Error).message}`;
  }
  if (!addrs.length) return `refused: could not resolve ${host}`;
  for (const a of addrs) {
    if (isBlockedAddress(a.address)) return `refused: private or local address (${host} -> ${a.address})`;
  }
  return null;
}

async function safeFetch(
  rawUrl: string,
  opts: { resolve: LookupFn; send: SendFn; signal?: AbortSignal; timeoutMs: number },
): Promise<{ ok: true; url: URL; res: HttpResponse } | { ok: false; error: string }> {
  const deadline = Date.now() + opts.timeoutMs;
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = parseHttpUrl(current);
    if (typeof parsed === "string") return { ok: false, error: parsed };
    const blocked = await checkPublicHost(parsed, opts.resolve);
    if (blocked) return { ok: false, error: blocked };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, error: `refused: timed out after ${opts.timeoutMs / 1000}s` };
    let res: HttpResponse;
    try {
      res = await opts.send(parsed, {
        headers: { "User-Agent": "VibeOps-Chat/1.0", Accept: "text/html,application/xhtml+xml,text/plain,*/*;q=0.8" },
        timeoutMs: remaining,
        signal: opts.signal,
        checkAddr: (addr) => !isBlockedAddress(addr),
      });
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      if (msg.startsWith("refused:")) return { ok: false, error: msg };
      return { ok: false, error: `refused: request failed: ${msg}` };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = headerStr(res.headers, "location");
      if (!loc) return { ok: false, error: `refused: redirect (${res.status}) missing Location` };
      if (hop === MAX_REDIRECTS) return { ok: false, error: "refused: too many redirects" };
      try {
        current = new URL(loc, parsed).toString();
      } catch {
        return { ok: false, error: "refused: invalid redirect URL" };
      }
      continue;
    }
    return { ok: true, url: parsed, res };
  }
  return { ok: false, error: "refused: too many redirects" };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const n = parseInt(dec, 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : _;
    });
}

export function htmlToText(html: string, max = WEB_READ_CAP): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(p|div|br|li|h[1-6]|tr|section|article|header|footer|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(cleaned)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

function twoLines(raw: string): string {
  const lines = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!lines.length) return "";
  const joined = lines.slice(0, 2).join("\n");
  return joined.length > 320 ? joined.slice(0, 317) + "..." : joined;
}

function hostOf(rawUrl: string, fallback: string): string {
  try {
    return new URL(rawUrl).hostname || fallback;
  } catch {
    return fallback;
  }
}

function buildReadProgramEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && READ_PROGRAM_ENV_KEYS.has(k.toUpperCase())) env[k] = v;
  }
  return env;
}

function runReadProgram(
  program: string,
  url: URL,
  opts: { launch?: WebToolsOpts["launch"]; signal?: AbortSignal },
): Promise<string | null> {
  if (opts.signal?.aborted) return Promise.resolve(null);
  const baseArgs = ["fetch", url.toString(), "--dump", "markdown", "--timeout", "15"];
  const { file, args } = opts.launch ? opts.launch(program, baseArgs) : { file: program, args: baseArgs };
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        env: buildReadProgramEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve(null);
      return;
    }
    const decoder = new StringDecoder("utf8");
    let out = "";
    let settled = false;
    let stopped = false;
    let capped = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const abort = () => {
      if (stopped || settled) return;
      stopped = true;
      void killTree(child).then(() => finish(null));
    };
    const onAbort = () => abort();
    const timer = setTimeout(abort, READ_PROGRAM_TIMEOUT_MS);
    timer.unref();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (capped || stopped || settled) return;
      out += decoder.write(chunk);
      if (out.length >= WEB_READ_CAP) {
        out = out.slice(0, WEB_READ_CAP);
        capped = true;
        void killTree(child).then(() => finish(out.trim() ? out : null));
      }
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (stopped) return finish(null);
      if (capped) return finish(out.trim() ? out : null);
      if (code !== 0) return finish(null);
      out += decoder.end();
      const trimmed = out.trim();
      finish(trimmed ? trimmed.slice(0, WEB_READ_CAP) : null);
    });
  });
}

export function buildWebTools(opts: WebToolsOpts): LoopTool[] {
  const resolve = opts.resolve ?? defaultResolve;
  const send = opts.send ?? defaultSend;
  const { settings, sessionId, signal } = opts;
  const tools: LoopTool[] = [];

  if (settings.provider === "brave" || settings.provider === "searxng") {
    tools.push({
      name: "web_search",
      description: "Search the web (up to 8 results).",
      gated: false,
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      async run(args) {
        const query = (args as { query?: unknown } | null)?.query;
        if (typeof query !== "string" || !query.trim()) return "refused: web_search needs {query}";
        const q = query.trim();

        let target: URL;
        const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "VibeOps-Chat/1.0" };
        if (settings.provider === "brave") {
          if (!settings.braveKey) return "refused: Brave Search API key is not configured in Settings";
          target = new URL("https://api.search.brave.com/res/v1/web/search");
          target.searchParams.set("q", q);
          target.searchParams.set("count", String(WEB_SEARCH_CAP));
          headers["X-Subscription-Token"] = settings.braveKey;
        } else {
          if (!settings.searxngUrl) return "refused: SearXNG URL is not configured in Settings";
          const parsed = parseHttpUrl(settings.searxngUrl);
          if (typeof parsed === "string") return parsed;
          target = new URL(`${parsed.toString().replace(/\/+$/, "")}/search`);
          target.searchParams.set("q", q);
          target.searchParams.set("format", "json");
        }

        let res: HttpResponse;
        try {
          res = await send(target, { headers, timeoutMs: WEB_TIMEOUT_MS, signal });
        } catch (e) {
          return `refused: web search failed: ${(e as Error).message}`;
        }
        if (res.status < 200 || res.status >= 300) {
          return `refused: web search provider returned ${res.status}`;
        }
        let data: any;
        try {
          data = JSON.parse(res.body);
        } catch {
          return "refused: web search provider did not return JSON";
        }

        const rawItems: any[] = settings.provider === "brave"
          ? (Array.isArray(data?.web?.results) ? data.web.results : [])
          : (Array.isArray(data?.results) ? data.results : []);
        const items = rawItems.slice(0, WEB_SEARCH_CAP).map((r) => ({
          title: String(r?.title ?? "").replace(/\s+/g, " ").trim(),
          url: String(r?.url ?? "").trim(),
          snippet: twoLines(String(r?.description ?? r?.content ?? "")),
        }));

        noteFound(sessionId, items.map((it) => it.url));
        const hosts = [...new Set(items.map((r) => hostOf(r.url, target.hostname)))];
        await store.markForeign(sessionId, hosts.length ? hosts : [target.hostname]);

        if (!items.length) return fenceUntrusted("web", "no results");
        const formatted = items
          .map((r, i) => [`${i + 1}. ${r.title || r.url}`, r.url, r.snippet].filter(Boolean).join("\n"))
          .join("\n\n");
        return fenceUntrusted("web", formatted);
      },
    });
  }

  tools.push({
    name: "web_read",
    description: "Read the text of a public http/https page (at most 20,000 chars).",
    gated: false,
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
    async run(args) {
      const rawUrl = (args as { url?: unknown } | null)?.url;
      if (typeof rawUrl !== "string" || !rawUrl.trim()) return "refused: web_read needs {url}";
      const address = rawUrl.trim();
      // An address can carry text of this chat to its server, and a page can ask for that. So after foreign text only
      // an address that the owner wrote or that a search gave is read without a question.
      if (sessionId && !found.get(sessionId)?.has(address) && !opts.ownText?.includes(address) && (await store.getSession(sessionId))?.foreignRead) {
        const d = await opts.ask?.("web_read", { url: address });
        if (d?.kind !== "allow") return `${d?.text ?? "refused"}\nWithout a question you can read addresses that the owner wrote or that web_search gave.`;
      }
      const fetched = await safeFetch(address, { resolve, send, signal, timeoutMs: WEB_TIMEOUT_MS });
      if (!fetched.ok) return fetched.error;
      if (fetched.res.status < 200 || fetched.res.status >= 300) {
        return `refused: page returned ${fetched.res.status}`;
      }
      const ct = headerStr(fetched.res.headers, "content-type").toLowerCase();
      const body = fetched.res.body;
      const isHtml = ct.includes("html") || /^\s*<!doctype|^\s*<html/i.test(body);
      let text = isHtml ? htmlToText(body, WEB_READ_CAP) : body.slice(0, WEB_READ_CAP);
      if (isHtml && text.length < READ_PROGRAM_MIN_TEXT && /<script/i.test(body) && settings.readProgram) {
        const rendered = await runReadProgram(settings.readProgram, fetched.url, { launch: opts.launch, signal });
        if (rendered && rendered.length > text.length) text = rendered.slice(0, WEB_READ_CAP);
      }
      await store.markForeign(sessionId, fetched.url.hostname || "web");
      return fenceUntrusted("web", text);
    },
  });

  return tools;
}

export function buildSdkWebRead(opts: WebToolsOpts) {
  const read = buildWebTools({ ...opts, settings: { ...opts.settings, provider: "none" } })[0];
  return tool(
    "web_read",
    read.description,
    { url: z.string() },
    async ({ url }) => ({ content: [{ type: "text" as const, text: await read.run({ url }) }] }),
  );
}
