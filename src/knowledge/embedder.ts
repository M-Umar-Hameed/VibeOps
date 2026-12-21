import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
  model: string;
  dim: number;
}

export const MODEL_DIMS: Record<string, number> = {
  "voyage-3": 1024,
  "voyage-3-lite": 512,
  "voyage-3.5": 1024,
  "voyage-3.5-lite": 1024,
  "voyage-code-3": 1024,
  "voyage-4-large": 1024,
  "voyage-4": 1024,
  "voyage-4-lite": 1024,
  "voyage-3-large": 1024,
  "voyage-law-2": 1024,
  "voyage-finance-2": 1024,
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-004": 768,
  "all-MiniLM-L6-v2": 384,
  "bge-small-en-v1.5": 384,
  "bge-base-en-v1.5": 768,
  "bge-m3": 1024,
  "nomic-embed-text-v1.5": 768,
  "nomic-embed-text": 768,
  "potion-base-8M": 256,
};

// Matryoshka models accept output_dimension; we pin 1024 to match the vector
// column. Models absent here use their fixed native dim.
const OUTPUT_DIM_MODELS = new Set(["voyage-3.5", "voyage-3.5-lite", "voyage-code-3", "voyage-4-large", "voyage-4", "voyage-4-lite", "voyage-3-large"]);

// Deterministic pseudo-embedding for tests: hash-seeded unit-ish vector.
export class FakeEmbedder implements Embedder {
  model = "fake";
  constructor(public dim = 1024) {}
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const h = createHash("sha256").update(t).digest();
      return Array.from({ length: this.dim }, (_, i) => (h[i % h.length] / 255) * 2 - 1);
    });
  }
}

export function padTo(v: number[], width: number): number[] {
  return v.length >= width ? v : [...v, ...new Array(width - v.length).fill(0)];
}

export function resolveEmbedThreads(raw: string | null): number {
  const n = Math.floor(Number(raw));
  return raw !== null && Number.isFinite(n) ? Math.min(6, Math.max(1, n)) : 6;
}

export function resetLocalPipeline(): void {
  pipePromises.clear();
}

// Xenova/all-MiniLM-L6-v2 main branch commit sha, verified 2026-07-12. Bump deliberately.
const PINNED_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";

// Module-scoped so all LocalEmbedder instances share one pipeline load per model (dedupes
// concurrent first-embed downloads) and a failed load (e.g. offline first-run)
// doesn't stay cached as a rejection forever.
const pipePromises = new Map<string, Promise<(texts: string[], opts: object) => Promise<{ tolist(): number[][] }>>>();

// Zero-key local model. `dim` is the TRUE model dim — the search discriminator —
// while returned vectors are zero-padded to the vector(1024) column width
// (padding shared zeros does not change cosine similarity).
export class LocalEmbedder implements Embedder {
  model: string;
  dim: number;
  constructor(model: string = "all-MiniLM-L6-v2", dim?: number) {
    this.model = model;
    this.dim = dim ?? MODEL_DIMS[model] ?? 384;
  }
  private async load() {
    // Lazy: the server must boot without loading ONNX; first embed pays the cost.
    let p = pipePromises.get(this.model);
    if (!p) {
      p = import("@huggingface/transformers").then(async (t) => {
        t.env.cacheDir = join(homedir(), ".vibeops", "models");
        let threads = 6;
        try {
          const { getSetting } = await import("../services/settings.js");
          threads = resolveEmbedThreads(await getSetting("knowledge.embedThreads"));
        } catch {
          // Fall back to default
        }
        const hfModel = this.model.includes("/")
          ? this.model
          : (this.model.startsWith("nomic") ? `nomic-ai/${this.model}` : `Xenova/${this.model}`);
        const opts: Record<string, unknown> = {
          dtype: "q8",
          session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
        };
        if (this.model === "all-MiniLM-L6-v2") {
          opts.revision = PINNED_REVISION;
        }
        return t.pipeline("feature-extraction", hfModel, opts) as never;
      }).catch((e) => { pipePromises.delete(this.model); throw e; });
      pipePromises.set(this.model, p);
    }
    return p;
  }
  async embed(texts: string[]): Promise<number[][]> {
    const pipe = await this.load();
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += 32) {
      const slice = texts.slice(i, i + 32);
      const out = await pipe(slice, { pooling: "mean", normalize: true });
      results.push(...out.tolist().map((v: number[]) => padTo(v, 1024)));
    }
    return results;
  }
}

// --- Voyage throttle + 429 retry: module-level, one queue per process ---
// ponytail: single promise-chain queue + adaptive interval; per-key queues only if multi-tenant ever matters.
const THROTTLED_INTERVAL_MS = 21_000; // ~3 req/min with margin, set on first 429
const INTERVAL_FLOOR_MS = 2_000;
const HALVE_AFTER_SUCCESSES = 20;
const RETRY_BACKOFF_MS = [30_000, 60_000, 120_000];

let voyageQueue: Promise<unknown> = Promise.resolve();
let adaptiveIntervalMs = 0; // 0 until first 429: paid RPM is high, don't slow the happy path
let successRun = 0;
let lastRequestStart = -Infinity;
let warned429 = false;

// VOYAGE_MIN_INTERVAL_MS forces a fixed interval and disables adaptation.
function forcedIntervalMs(): number | null {
  const raw = process.env.VOYAGE_MIN_INTERVAL_MS;
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function retryAfterMs(res: Response): number | null {
  const h = res.headers.get("retry-after");
  if (h === null || h.trim() === "") return null;
  const n = Number(h);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : null;
}

// Test-only: reset module throttle state between cases.
export function resetVoyageThrottle(): void {
  voyageQueue = Promise.resolve();
  adaptiveIntervalMs = 0;
  successRun = 0;
  lastRequestStart = -Infinity;
  warned429 = false;
}

// OpenAI-compatible embeddings client for a LOCAL static-embedding server such
// as model2vec-serve (a ~30 MB static model behind /v1/embeddings). Opt-in via
// EMBED_PROVIDER=model2vec: it does NOT replace the zero-config local ONNX
// embedder, because model2vec has no Node-native runtime - it runs as a separate
// process the owner starts, the same arrangement as Voyage's API or laya's
// binary. When used, it keeps the ~200 MB ONNX runtime out of the sidecar.
export class HttpEmbedder implements Embedder {
  constructor(
    public model: string,
    public dim: number,
    private baseUrl: string,
    private apiKey?: string,
  ) {
    if (!baseUrl) throw new Error("http embedder requires a base url (EMBED_HTTP_URL)");
  }
  async embed(texts: string[]): Promise<number[][]> {
    const url = `${this.baseUrl.replace(/\/$/, "")}/v1/embeddings`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: this.model, input: texts }) });
    if (!res.ok) throw new Error(`http embed failed: ${res.status}`);
    const body = (await res.json()) as { data?: { embedding: number[] }[] };
    const rows = body.data;
    if (!Array.isArray(rows) || rows.length !== texts.length) {
      throw new Error(`http embed returned ${rows?.length ?? 0} rows for ${texts.length} inputs`);
    }
    // Pad to the vector(1024) column width, identical to the local and Voyage
    // paths; shared zero padding does not change cosine similarity.
    return rows.map((d) => padTo(d.embedding, 1024));
  }
}

export class VoyageEmbedder implements Embedder {
  dim: number;
  constructor(public model: string, private apiKey: string) {
    const d = MODEL_DIMS[model];
    if (!d) throw new Error(`unknown embed model: ${model}`);
    this.dim = d;
  }
  async embed(texts: string[]): Promise<number[][]> {
    // All Voyage requests serialize through the module chain; the chain holds
    // only the newest promise, so memory stays bounded.
    const run = voyageQueue.then(() => this.embedWithRetry(texts));
    voyageQueue = run.catch(() => undefined);
    return run;
  }
  private async embedWithRetry(texts: string[]): Promise<number[][]> {
    for (let attempt = 0; ; attempt++) {
      const wait = lastRequestStart + (forcedIntervalMs() ?? adaptiveIntervalMs) - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestStart = Date.now();
      const res = await this.request(texts);
      if (res.ok) {
        if (forcedIntervalMs() === null && adaptiveIntervalMs > INTERVAL_FLOOR_MS && ++successRun >= HALVE_AFTER_SUCCESSES) {
          adaptiveIntervalMs = Math.max(INTERVAL_FLOOR_MS, adaptiveIntervalMs / 2);
          successRun = 0;
        }
        const data = (await res.json()) as { data: { embedding: number[] }[] };
        // Pad sub-1024 dims to the vector(1024) column width, same as the local
        // embedder — shared zero padding preserves cosine similarity.
        return data.data.map((d) => padTo(d.embedding, 1024));
      }
      // 5xx/other: single failure -> throw (unchanged behavior). 429: retry up
      // to 3 times, so the sticky fallback only sees truly exhausted 429s.
      if (res.status !== 429 || attempt >= RETRY_BACKOFF_MS.length) {
        throw new Error(`voyage embed failed: ${res.status}`);
      }
      successRun = 0;
      if (forcedIntervalMs() === null && adaptiveIntervalMs < THROTTLED_INTERVAL_MS) adaptiveIntervalMs = THROTTLED_INTERVAL_MS;
      if (!warned429) {
        warned429 = true;
        console.warn("voyage 429, retrying with backoff");
      }
      await sleep(retryAfterMs(res) ?? RETRY_BACKOFF_MS[attempt]);
    }
  }
  private async request(texts: string[]): Promise<Response> {
    const body: Record<string, unknown> = { input: texts, model: this.model };
    if (OUTPUT_DIM_MODELS.has(this.model)) body.output_dimension = this.dim;
    return fetch("https://api.voyageai.com/v1/embeddings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
    });
  }
}

// Sticky process-wide fallback: after the first Voyage embed failure (429, 5xx,
// network) the whole process embeds locally for the rest of its lifetime, so new
// rows and queries stay in one vector space. Voyage rows written earlier keep
// their 1024-dim tag and are simply not queried again (dim discriminator).
// A Voyage failure used to latch local embeddings for the whole process. With
// the sidecar now always-on in the tray, one transient 429 could mean days on the
// local model. Instead, a failure starts a cooldown: local for the window, then
// the next call re-probes Voyage. The downgrade is bounded by the outage plus the
// window, not by when the user happens to restart the app.
//
// Local and Voyage occupy different embedding spaces (local is 384 padded to the
// 1024 column, Voyage is native 1024), so any fallback already mixes spaces in the
// index. Re-probing does not worsen that - it just makes future docs correct again
// once Voyage recovers - which is why a bounded cooldown beats a permanent latch.
let voyageFallbackUntil = 0;

// Read per call (like the throttle's forcedIntervalMs) so tests and a live
// restart-free settings change both take effect without reloading the module.
function voyageCooldownMs(): number {
  const raw = Number(process.env.VIBEOPS_VOYAGE_COOLDOWN_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 300_000;
}

function voyageInFallback(now = Date.now()): boolean {
  return now < voyageFallbackUntil;
}

// Test-only: clear the cooldown between cases in a shared module instance.
export function resetVoyageFallback(): void {
  voyageFallbackUntil = 0;
}

export class VoyageWithLocalFallback implements Embedder {
  model: string;
  dim: number;
  private local?: Embedder;
  constructor(private primary: Embedder, private makeLocal: () => Embedder = () => new LocalEmbedder()) {
    this.model = primary.model;
    this.dim = primary.dim;
  }
  async embed(texts: string[]): Promise<number[][]> {
    if (!voyageInFallback()) {
      try {
        return await this.primary.embed(texts);
      } catch (e) {
        // Sync check-and-set in the catch: at most one warn per transition into
        // fallback even under concurrent in-flight batches (no await between the
        // check and the set). A re-probe that fails after the window warns again,
        // which is at most once per cooldown window, not per doc.
        if (!voyageInFallback()) {
          const cooldown = voyageCooldownMs();
          voyageFallbackUntil = Date.now() + cooldown;
          console.warn(`${(e as Error).message}, falling back to local embedder for ${Math.round(cooldown / 1000)}s`);
        }
      }
    }
    const local = (this.local ??= this.makeLocal());
    this.model = local.model;
    this.dim = local.dim;
    return local.embed(texts);
  }
}

export function getEmbedder(): Embedder {
  const provider = process.env.EMBED_PROVIDER
    ?? (process.env.VOYAGE_API_KEY ? "voyage" : "local");
  if (provider === "fake") return new FakeEmbedder(1024);
  if (provider === "local") {
    const model = process.env.EMBED_MODEL ?? "all-MiniLM-L6-v2";
    return new LocalEmbedder(model);
  }
  if (provider === "model2vec" || provider === "http") {
    // True model dim is the search discriminator; vectors are padded to 1024.
    const model = process.env.EMBED_MODEL ?? "model2vec";
    const dim = Number(process.env.EMBED_DIM) || (MODEL_DIMS[model] ?? 256);
    return new HttpEmbedder(model, dim, process.env.EMBED_HTTP_URL ?? "", process.env.EMBED_HTTP_KEY);
  }
  const model = process.env.VOYAGE_MODEL ?? process.env.EMBED_MODEL ?? "voyage-3";
  if (!MODEL_DIMS[model]) throw new Error(`unknown embed model: ${model}`);
  if (provider === "voyage") {
    if (voyageInFallback()) return new LocalEmbedder();
    return new VoyageWithLocalFallback(new VoyageEmbedder(model, process.env.VOYAGE_API_KEY ?? ""));
  }
  throw new Error(`unsupported EMBED_PROVIDER: ${provider}`);
}
