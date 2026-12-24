// Own process of the local embedding model. onnxruntime computes on the thread that calls it, so inside the server it would
// stop every request and the database.
import { homedir } from "node:os";
import { join } from "node:path";
import { removeDeadDownloads } from "./partial-downloads.js";

const PROMPT = {
  query: "Represent the query for retrieving supporting documents: ",
  document: "Represent the document for retrieval: ",
};

async function load() {
  const t = await import("@huggingface/transformers");
  t.env.cacheDir = join(homedir(), ".vibeops", "models");
  const id = "onnx-community/voyage-4-nano-ONNX";
  // Pinned: vectors of another file may not fit to the stored ones.
  const revision = "fb6f32cceb63b6eac92e1fdc08e00d03c41cdf5a";
  removeDeadDownloads(join(t.env.cacheDir, id));
  const threads = Number(process.env.VIBEOPS_EMBED_THREADS) || 2;
  const [tokenizer, model] = await Promise.all([
    t.AutoTokenizer.from_pretrained(id, { revision }),
    t.AutoModel.from_pretrained(id, { revision, dtype: "q4", session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 } }),
  ]);
  process.send!({ ready: true });
  return { tokenizer, model };
}

let loaded: ReturnType<typeof load> | undefined;

process.on("message", async ({ text, as }: { text: string; as: keyof typeof PROMPT }) => {
  try {
    const { tokenizer, model } = await (loaded ??= load());
    // Memory grows with the square of the length: 700 MB for 1,024 tokens, 3.7 GB for 3,000.
    const { pooler_output } = await model(await tokenizer(PROMPT[as] + text.slice(0, 8000), { truncation: true, max_length: 1024 }));
    // The first 1,024 of 2,048 numbers are a complete vector of the same space (Matryoshka).
    const v = pooler_output.data.slice(0, 1024) as Float32Array;
    const norm = Math.hypot(...v);
    process.send!({ vec: v.map((x) => x / norm) });
  } catch (e) {
    loaded = undefined;
    process.send!({ error: (e as Error).message });
  }
});
process.on("disconnect", () => process.exit(0));
