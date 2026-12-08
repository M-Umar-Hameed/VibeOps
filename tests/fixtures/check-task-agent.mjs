#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const prompt = Buffer.concat(chunks).toString("utf-8");

if (process.env.FAKE_CWD_OUT) {
  writeFileSync(process.env.FAKE_CWD_OUT, process.cwd(), "utf-8");
}
if (process.env.FAKE_PROMPT_OUT) {
  writeFileSync(process.env.FAKE_PROMPT_OUT, prompt, "utf-8");
}

const mode = process.env.FAKE_TASK_MODE ?? "fix";
const addPath = join(process.cwd(), "src", "add.ts");

if (mode === "hang") {
  setInterval(() => {}, 60_000);
} else {
  if (mode === "fix") {
    writeFileSync(addPath, "export function add(a: number, b: number): number { return a + b; }\n", "utf-8");
  } else if (mode === "sig") {
    writeFileSync(addPath, "export function add(a: number, b: number): string { return String(a + b); }\n", "utf-8");
  }
  console.log(JSON.stringify({ type: "result", subtype: "success", num_turns: 3, result: "ok" }));
}
