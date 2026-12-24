// Stands in for src/knowledge/nano-worker.ts. The text is the command: "die", "fail" or "wait:<ms>".
import { getPriority } from "node:os";
let count = 0;
let busy = false;
let loaded = false;
process.on("message", async ({ text, as }) => {
  if (process.env.FAKE_NANO_NEVER_READY) return;
  if (process.env.FAKE_NANO_LOAD_FAILS) return process.send({ error: process.env.FAKE_NANO_LOAD_FAILS });
  if (!loaded) {
    loaded = true;
    await new Promise((r) => setTimeout(r, Number(process.env.FAKE_NANO_LOAD_MS ?? 0)));
    process.send({ ready: true });
  }
  if (busy) return process.send({ error: "two texts at once" });
  if (text === "die") process.exit(3);
  if (text === "fail") return process.send({ error: "boom" });
  busy = true;
  await new Promise((r) => setTimeout(r, Number(/^wait:(\d+)/.exec(text)?.[1] ?? 0)));
  busy = false;
  const vec = new Float32Array(Number(process.env.FAKE_NANO_DIM ?? 5));
  vec.set([++count, process.pid, Number(process.env.VIBEOPS_EMBED_THREADS), as === "query" ? 1 : 0, getPriority()]);
  process.send({ vec });
});
process.on("disconnect", () => process.exit(0));
