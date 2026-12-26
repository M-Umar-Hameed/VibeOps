import { open, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vibeopsHome } from "../runtime/home.js";
import { errorReason } from "../services/errors.js";

export type AgentTokens = {
  inputTokens: number; outputTokens: number; totalTokens: number; sessions: number;
  freshTokens?: number; cacheReadTokens?: number; today?: number;
};
export type AgentKind = "claude" | "codex" | "antigravity";
type Used = { input: number; output: number; cached: number };
// What is known of one file. A file that only grows is read on from `offset`.
type FileCount = { size: number; mtimeMs: number; offset: number; days: Map<string, Used>; last: Map<string, Used & { day: string }>; total: Used };

const CHUNK = 1024 * 1024;
const SLICE_MS = 10; // other requests wait at most this long
const REMEMBERED_IDS = 64;
const files = new Map<string, FileCount>();

// The counts outlive a restart: the first count of a computer in daily use reads gigabytes.
const store = () => join(vibeopsHome(), ".vibeops", "usage-counts.json");
let loaded = false;
async function load(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(await readFile(store(), "utf8")) as Record<string, Omit<FileCount, "days" | "last"> & { days: [string, Used][] }>;
    for (const [path, f] of Object.entries(saved)) files.set(path, { ...f, days: new Map(f.days), last: new Map() });
  } catch { /* none yet, or not readable: count again */ }
}
async function save(): Promise<void> {
  const oldest = Date.now() - 60 * 86_400_000;
  const out = Object.fromEntries([...files].filter(([, f]) => f.mtimeMs > oldest).map(([path, { last: _last, ...f }]) => [path, { ...f, days: [...f.days] }]));
  try {
    await writeFile(`${store()}.tmp`, JSON.stringify(out));
    await rename(`${store()}.tmp`, store());
  } catch (e) {
    console.warn(`usage: counts not saved: ${errorReason(e)}`);
  }
}

const breathe = () => new Promise<void>((r) => setImmediate(r));
// The day on this computer's clock.
const localDay = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const dayOf = (t: unknown, fallback: number) => localDay((typeof t === "string" && Date.parse(t)) || fallback);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function add(f: FileCount, day: string, u: Used, sign = 1): void {
  const d = f.days.get(day) ?? { input: 0, output: 0, cached: 0 };
  f.days.set(day, { input: d.input + sign * u.input, output: d.output + sign * u.output, cached: d.cached + sign * u.cached });
}

// `input` holds all tokens that went in, the cached ones among them.
const READ: Record<AgentKind, { mark: string; line: (d: any, f: FileCount) => void }> = {
  // One message is written once per part, each time with its newest numbers.
  claude: { mark: '"usage"', line: (d, f) => {
    const u = d?.message?.usage;
    if (!u) return;
    const cached = num(u.cache_read_input_tokens), day = dayOf(d.timestamp, f.mtimeMs), id = d.message.id;
    const now = { input: num(u.input_tokens) + num(u.cache_creation_input_tokens) + cached, output: num(u.output_tokens), cached };
    if (typeof id === "string") {
      const before = f.last.get(id);
      if (before) add(f, before.day, before, -1);
      f.last.delete(id);
      f.last.set(id, { ...now, day });
      if (f.last.size > REMEMBERED_IDS) f.last.delete(f.last.keys().next().value!);
    }
    add(f, day, now);
  } },
  // The numbers are the sum of the session so far.
  codex: { mark: '"token_count"', line: (d, f) => {
    const t = d?.payload?.type === "token_count" ? d.payload.info?.total_token_usage : null;
    if (!t || num(t.input_tokens) + num(t.output_tokens) <= f.total.input + f.total.output) return;
    const now = { input: num(t.input_tokens), output: num(t.output_tokens), cached: num(t.cached_input_tokens) };
    add(f, dayOf(d.timestamp, f.mtimeMs), { input: now.input - f.total.input, output: now.output - f.total.output, cached: now.cached - f.total.cached });
    f.total = now;
  } },
  antigravity: { mark: '"output_tokens"', line: (d, f) => {
    if (typeof d?.output_tokens !== "number") return;
    const cached = num(d.cache_read_tokens);
    add(f, dayOf(d.created_at, f.mtimeMs), { input: num(d.input_tokens) + cached, output: d.output_tokens, cached });
  } },
};

async function* walk(dir: string, wanted: (name: string) => boolean): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* walk(path, wanted);
    else if (wanted(e.name)) yield path;
  }
}

async function countFile(kind: AgentKind, path: string, size: number, mtimeMs: number): Promise<FileCount> {
  const known = files.get(path);
  if (known && known.size === size && known.mtimeMs === mtimeMs) return known;
  const f: FileCount = known && size >= known.offset && known.size <= size
    ? { ...known, size, mtimeMs }
    : { size, mtimeMs, offset: 0, days: new Map(), last: new Map(), total: { input: 0, output: 0, cached: 0 } };
  const { mark, line } = READ[kind];
  const handle = await open(path, "r");
  try {
    let rest = Buffer.alloc(0), since = performance.now();
    for (let at = f.offset; ;) {
      const chunk = Buffer.allocUnsafe(CHUNK);
      const { bytesRead } = await handle.read(chunk, 0, CHUNK, at);
      if (!bytesRead) break;
      at += bytesRead;
      const text = rest.length ? Buffer.concat([rest, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const end = text.lastIndexOf(10) + 1;
      for (let hit = text.indexOf(mark); hit !== -1 && hit < end; ) {
        const stop = text.indexOf(10, hit);
        try { line(JSON.parse(text.toString("utf8", text.lastIndexOf(10, hit) + 1, stop)), f); } catch { /* not a line of this kind */ }
        if (performance.now() - since > SLICE_MS) { await breathe(); since = performance.now(); }
        hit = text.indexOf(mark, stop);
      }
      rest = Buffer.from(text.subarray(end));
      f.offset += end;
    }
    // A last line without its line break may still be growing: it is read again next time, but counted when it is whole.
    if (rest.length && rest.indexOf(mark) !== -1) {
      try { const d = JSON.parse(rest.toString("utf8")); line(d, f); f.offset += rest.length; } catch { /* still being written */ }
    }
  } finally {
    await handle.close();
  }
  files.set(path, f);
  return f;
}

// ponytail: the same message in two files (a resumed session) counts twice; keep the ids of all files if it matters.
async function countHome(kind: AgentKind, dirs: string[], sinceMs: number): Promise<AgentTokens> {
  const t: Required<AgentTokens> = { inputTokens: 0, outputTokens: 0, totalTokens: 0, sessions: 0, freshTokens: 0, cacheReadTokens: 0, today: 0 };
  const first = localDay(sinceMs), today = localDay(Date.now());
  const wanted = kind === "antigravity" ? (n: string) => n === "transcript.jsonl" : (n: string) => n.endsWith(".jsonl");
  for (const dir of dirs) {
    for await (const path of walk(dir, wanted)) {
      try {
        const st = await stat(path);
        if (st.mtimeMs < sinceMs) continue;
        let hit = false;
        for (const [day, u] of (await countFile(kind, path, st.size, st.mtimeMs)).days) {
          if (day < first) continue;
          hit = true;
          t.inputTokens += u.input;
          t.outputTokens += u.output;
          t.cacheReadTokens += u.cached;
          if (day === today) t.today += u.input + u.output;
        }
        if (hit) t.sessions++;
      } catch (e) {
        console.warn(`usage: ${path} skipped: ${errorReason(e)}`);
      }
    }
  }
  t.totalTokens = t.inputTokens + t.outputTokens;
  t.freshTokens = t.totalTokens - t.cacheReadTokens;
  return t;
}

export type AgentHome = { kind: AgentKind; label: string; dirs: string[] };
export type HomeTokens = { kind: AgentKind; label: string; tokens: AgentTokens };

let running: Promise<HomeTokens[]> | undefined;
let latest: { key: string; at: number; homes: HomeTokens[] } | undefined;
const failed = new Set<AgentKind>();
const FRESH_MS = 30_000;
const zeroTokens = (): AgentTokens => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0, sessions: 0, freshTokens: 0, cacheReadTokens: 0, today: 0 });

export function countFailures(): AgentKind[] {
  return [...failed];
}

// One count at a time. A folder that two homes share counts for the first one.
async function countAll(homes: AgentHome[], sinceDays: number): Promise<HomeTokens[]> {
  await load();
  const seen = new Set<string>(), out: HomeTokens[] = [], failedNow = new Set<AgentKind>();
  for (const h of homes) {
    const dirs: string[] = [];
    for (const d of h.dirs) {
      const real = await realpath(d).catch(() => null);
      if (real && !seen.has(real)) { seen.add(real); dirs.push(real); }
    }
    try {
      out.push({ kind: h.kind, label: h.label, tokens: await countHome(h.kind, dirs, Date.now() - sinceDays * 86_400_000) });
    } catch (e) {
      console.warn(`usage: ${h.kind} counting failed: ${errorReason(e)}`);
      failedNow.add(h.kind);
      out.push({ kind: h.kind, label: h.label, tokens: zeroTokens() });
    }
  }
  for (const h of homes) failed.delete(h.kind);
  for (const k of failedNow) failed.add(k);
  await save();
  return out;
}

export async function homeTokens(homes: AgentHome[], sinceDays: number, waitMs = 1_000): Promise<{ homes: HomeTokens[]; counting: boolean; failed: AgentKind[] }> {
  const key = JSON.stringify([homes, sinceDays]);
  if (latest?.key === key && Date.now() - latest.at < FRESH_MS) return { homes: latest.homes, counting: false, failed: countFailures() };
  const mine = (running ??= countAll(homes, sinceDays).then((r) => { latest = { key, at: Date.now(), homes: r }; return r; }).finally(() => { running = undefined; }));
  mine.catch((e) => {
    for (const h of homes) failed.add(h.kind);
    console.warn(`usage: counting failed: ${errorReason(e)}`);
  });
  const done = await Promise.race([mine.then(() => true, () => true), new Promise<false>((r) => setTimeout(() => r(false), waitMs))]);
  return { homes: latest?.key === key ? latest.homes : [], counting: !done, failed: countFailures() };
}
