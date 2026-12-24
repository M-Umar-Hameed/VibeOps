import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// UserPromptSubmit hook: Claude Code pipes {"prompt": "..."} on stdin; whatever
// we print is injected as context. Must never break a session: every failure
// prints nothing and exits 0, same contract as prime.mjs.
try {
  // On a TTY there is no piped prompt to read, so reading stdin would block
  // forever; without a prompt there is nothing to recall, so exit quietly.
  if (process.stdin.isTTY) process.exit(0);
  const vibeopsHome = process.env.VIBEOPS_HOME;
  const credsPath = [
    process.env.VIBEOPS_CREDENTIALS,
    vibeopsHome && join(vibeopsHome, ".vibeops", "credentials.json"),
    join(homedir(), ".vibeops", "credentials.json"),
  ].find((p) => p && existsSync(p));
  const { baseUrl, apiKey } = JSON.parse(readFileSync(credsPath, "utf-8"));
  const input = JSON.parse(readFileSync(0, "utf-8"));
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  if (!prompt.trim()) process.exit(0);
  const params = new URLSearchParams({ q: prompt.slice(0, 2000) });
  if (typeof input.cwd === "string" && input.cwd) params.set("cwd", input.cwd);
  if (process.env.VIBEOPS_PROJECT) params.set("project", process.env.VIBEOPS_PROJECT);
  const res = await fetch(`${baseUrl}/recall?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(3000),
  });
  if (res.ok) process.stdout.write(await res.text());
} catch {
  // no creds, server down, bad stdin: silent, exit 0
}
