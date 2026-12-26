import { createHash } from "node:crypto";
import { embedNano } from "./nano.js";
import { providerKey } from "../relay/provider-keys.js";

export interface Embedder {
  // as "query": a question. Without it the texts are documents. waitMs: how long a question waits for the local model.
  embed(texts: string[], as?: "query", waitMs?: number): Promise<number[][]>;
  model: string;
  // True size of the model and the mark of its vector space: a search compares only rows with the same dim.
  dim: number;
}

export const MODEL_DIMS: Record<string, number> = {
  "text-embedding-004": 768,
  "bge-small-en-v1.5": 384,
  "bge-base-en-v1.5": 768,
  "bge-m3": 1024,
  "nomic-embed-text-v1.5": 768,
  "nomic-embed-text": 768,
  "potion-base-8M": 256,
};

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

// OpenAI-compatible embeddings client for a LOCAL static-embedding server such
// as model2vec-serve (a ~30 MB static model behind /v1/embeddings). Opt-in via
// EMBED_PROVIDER=model2vec: it does NOT replace the zero-config local
// embedder, because model2vec has no Node-native runtime - it runs as a separate
// process the owner starts, the same arrangement as Voyage's API or laya's
// binary.
export class HttpEmbedder implements Embedder {
  constructor(
    public model: string,
    public dim: number,
    private baseUrl: string,
    private apiKey?: string,
  ) {
    if (!baseUrl) throw new Error("http embedder requires a base url (EMBED_HTTP_URL)");
  }
  // A whole document can have hundreds of parts: each slice has its own time limit.
  async embed(texts: string[], as?: "query", waitMs?: number): Promise<number[][]> {
    const ms = as === "query" && waitMs !== undefined ? waitMs : 60_000;
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 32) out.push(...(await this.post(texts.slice(i, i + 32), ms)));
    return out;
  }
  private async post(texts: string[], ms: number): Promise<number[][]> {
    const url = `${this.baseUrl.replace(/\/$/, "")}/v1/embeddings`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let res: Response;
    let body: { data?: { embedding: number[] }[] };
    try {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: AbortSignal.timeout(ms),
      });
      if (!res.ok) throw new Error(`http embed failed: ${res.status}`);
      body = (await res.json()) as { data?: { embedding: number[] }[] };
    } catch (err) {
      if ((err as { name?: string } | null)?.name === "TimeoutError") {
        throw new Error(`http embed: no answer within ${ms} ms`);
      }
      throw err;
    }
    const rows = body.data;
    if (!Array.isArray(rows) || rows.length !== texts.length) {
      throw new Error(`http embed returned ${rows?.length ?? 0} rows for ${texts.length} inputs`);
    }
    // Pad to the vector(1024) column width; shared zero padding does not change cosine similarity.
    return rows.map((d) => padTo(d.embedding, 1024));
  }
}

// voyage-4-nano (local) and these API models make vectors of one space.
export const VOYAGE_4 = { model: "voyage-4-family", dim: 2048 };
export const VOYAGE_MODELS = ["voyage-4-large", "voyage-4", "voyage-4-lite"];

export class NanoEmbedder implements Embedder {
  model = VOYAGE_4.model;
  dim = VOYAGE_4.dim;
  // One after the other: the parts of a long document must not fill the queue before the notes and chats of others.
  async embed(texts: string[], as?: "query", waitMs?: number): Promise<number[][]> {
    const vectors: number[][] = [];
    for (const t of texts) vectors.push(await embedNano(t, as ?? "document", waitMs));
    return vectors;
  }
}

async function embedVoyage(texts: string[], model: string, key: string): Promise<number[][]> {
  const request = () => fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    // Voyage refuses an empty text.
    body: JSON.stringify({ input: texts.map((t) => t.trim() ? t : "."), model, input_type: "document", output_dimension: 1024 }),
    signal: AbortSignal.timeout(60_000),
  });
  let res: Response;
  try {
    res = await request();
  } catch (e) {
    // fetch reports a lost connection as a TypeError.
    if (!(e instanceof TypeError)) throw e;
    await new Promise((r) => setTimeout(r, 1_000));
    res = await request();
  }
  if (!res.ok) throw new Error(`voyage embed failed: ${res.status}`);
  const { data } = (await res.json()) as { data: { embedding: number[] }[] };
  if (data.length !== texts.length) throw new Error(`voyage returned ${data.length} vectors for ${texts.length} texts`);
  return data.map((d) => d.embedding);
}

// Voyage refuses more than 1,000 texts or 120,000 tokens in one request.
const VOYAGE_SLICE = 100;
const VOYAGE_PAUSE_MS = 5 * 60_000;
let voyagePausedUntil = 0;

export class HybridEmbedder implements Embedder {
  model = VOYAGE_4.model;
  dim = VOYAGE_4.dim;
  constructor(private local: Embedder = new NanoEmbedder()) {}
  // Key and model are read at each use: a watcher or a sync keeps its instance, and the key can be removed meanwhile.
  get voyageModel(): string {
    // Settings of older versions hold other model names.
    const model = process.env.VOYAGE_MODEL ?? process.env.EMBED_MODEL ?? "";
    return VOYAGE_MODELS.includes(model) ? model : VOYAGE_MODELS[0];
  }
  async embed(texts: string[], as?: "query", waitMs?: number): Promise<number[][]> {
    if (as) return this.local.embed(texts, as, waitMs);
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += VOYAGE_SLICE) {
      const key = providerKey("VOYAGE_API_KEY");
      if (!key || Date.now() < voyagePausedUntil) return this.local.embed(texts);
      try {
        vectors.push(...await embedVoyage(texts.slice(i, i + VOYAGE_SLICE), this.voyageModel, key));
      } catch (e) {
        const { message, cause } = e as Error & { cause?: { code?: string } };
        // 400: one request that Voyage refuses is no reason to leave it.
        const refused = message.endsWith(": 400");
        if (!refused) voyagePausedUntil = Date.now() + VOYAGE_PAUSE_MS;
        // The message of an invalid header holds the key.
        console.warn(`${message.split(key).join("[key]")}${cause?.code ? ` (${cause.code})` : ""}, the local model does ${refused ? "these documents" : "the documents for 5 minutes"}`);
        return this.local.embed(texts);
      }
    }
    return vectors;
  }
}

export function getEmbedder(): Embedder {
  const key = providerKey("VOYAGE_API_KEY");
  const provider = process.env.EMBED_PROVIDER ?? (key ? "voyage" : "local");
  if (provider === "fake") return new FakeEmbedder(1024);
  if (provider === "model2vec" || provider === "http") {
    // True model dim is the search discriminator; vectors are padded to 1024.
    const model = process.env.EMBED_MODEL ?? "model2vec";
    const dim = Number(process.env.EMBED_DIM) || (MODEL_DIMS[model] ?? 256);
    return new HttpEmbedder(model, dim, process.env.EMBED_HTTP_URL ?? "", process.env.EMBED_HTTP_KEY);
  }
  if (provider !== "local" && provider !== "voyage") throw new Error(`unsupported EMBED_PROVIDER: ${provider}`);
  return provider === "local" || !key ? new NanoEmbedder() : new HybridEmbedder();
}

export function embedderTitle(): string {
  const e = getEmbedder();
  if (e instanceof NanoEmbedder) return "voyage-4-nano (local)";
  if (e instanceof HybridEmbedder) return `${e.voyageModel}, questions local`;
  return e.model;
}
