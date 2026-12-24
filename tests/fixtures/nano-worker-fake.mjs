// Stands in for src/knowledge/nano-worker.ts. The text is the command: "die", "fail" or "wait:<ms>".
let count = 0;
let busy = false;
let loaded = false;
process.on("message", async ({ text, as }) => {
  if (process.env.FAKE_NANO_NEVER_READY) return;
  if (!loaded) { loaded = true; process.send({ ready: true }); }
  if (busy) return process.send({ error: "two texts at once" });
  if (text === "die") process.exit(3);
  if (text === "fail") return process.send({ error: "boom" });
  busy = true;
  await new Promise((r) => setTimeout(r, Number(/^wait:(\d+)/.exec(text)?.[1] ?? 0)));
  busy = false;
  process.send({ vec: Float32Array.from([++count, process.pid, Number(process.env.VIBEOPS_EMBED_THREADS), as === "query" ? 1 : 0]) });
});
process.on("disconnect", () => process.exit(0));
