import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((a) => a !== "--dry-run");

function usage() {
  console.error("Usage: node scripts/lesson-ab.mjs <projectId> <candidate-index> <ticketId...> [--dry-run]");
}

if (positional.length < 3) {
  usage();
  process.exit(2);
}

const [projectId, indexRaw, ...ticketIds] = positional;
const index = Number(indexRaw);
if (!projectId || !Number.isInteger(index) || index < 0 || ticketIds.length === 0) {
  usage();
  process.exit(2);
}

if (dryRun) {
  console.log(`GET /forge/lessons/candidates?projectId=${projectId}`);
  const candidatePrompt = `Prompting lesson to follow: <candidate ${index}>`;
  for (let i = 0; i < ticketIds.length; i++) {
    const ticketId = ticketIds[i];
    const arms = i % 2 === 0 ? ["candidate", "baseline"] : ["baseline", "candidate"];
    for (let a = 0; a < arms.length; a++) {
      const arm = arms[a];
      const body = {
        ticketId,
        planAgent: "auto",
        workAgent: "auto",
        reviewAgent: "auto",
        ...(arm === "candidate" ? { extraPrompt: candidatePrompt } : {}),
      };
      console.log(`POST /forge/pipeline ${JSON.stringify(body)}`);
      console.log(`POST /forge/tickets/${ticketId}/discard`);
      console.log(`PATCH /tickets/${ticketId} ${JSON.stringify({ status: "open" })}`);
    }
  }
  process.exit(0);
}

const credPath = process.env.VIBEOPS_CREDENTIALS || join(homedir(), ".vibeops", "credentials.json");
const creds = JSON.parse(readFileSync(credPath, "utf8"));
const baseUrl = String(creds.baseUrl || "").replace(/\/+$/, "");
const apiKey = String(creds.apiKey || "");
const pollMs = Number(process.env.LESSON_AB_POLL_MS || 5000);
const MAX_POLL_WAIT_MS = 90 * 60 * 1000;

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  return res;
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function resetTicket(ticketId) {
  const sbRes = await api(`/forge/tickets/${ticketId}/sandbox`);
  if (sbRes.ok) {
    const sb = await sbRes.json();
    if (sb?.exists) {
      await api(`/forge/tickets/${ticketId}/discard`, { method: "POST", body: "{}" });
    }
  }
  const tRes = await api(`/tickets/${ticketId}`);
  if (tRes.ok) {
    const ticket = await tRes.json();
    if (ticket && ticket.status !== "open") {
      await api(`/tickets/${ticketId}`, {
        method: "PATCH",
        body: JSON.stringify({ expectedVersion: ticket.version, status: "open" }),
      });
    }
  }
}

async function runArm(ticketId, extraPrompt) {
  const body = {
    ticketId,
    planAgent: "auto",
    workAgent: "auto",
    reviewAgent: "auto",
    ...(extraPrompt ? { extraPrompt } : {}),
  };
  const res = await api("/forge/pipeline", { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) return "error";
  const { runId } = await res.json();
  if (!runId) return "error";

  const deadline = Date.now() + MAX_POLL_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const runsRes = await api(`/forge/runs?ticketId=${encodeURIComponent(ticketId)}`);
    if (!runsRes.ok) continue;
    const runs = await runsRes.json();
    const run = Array.isArray(runs) ? runs.find((r) => r.id === runId) : null;
    if (run && run.status !== "running") return run.status;
  }
  return "error";
}

const candRes = await api(`/forge/lessons/candidates?projectId=${encodeURIComponent(projectId)}`);
if (!candRes.ok) {
  console.error(`Failed to fetch candidates: HTTP ${candRes.status}`);
  process.exit(1);
}
const { candidates } = await candRes.json();
const candidateLine = Array.isArray(candidates) ? candidates[index] : undefined;
if (!candidateLine) {
  console.error(`Candidate index ${index} not found`);
  process.exit(1);
}

const extraPrompt = `Prompting lesson to follow: ${candidateLine}`;
const rows = [];
let wins = 0;
let losses = 0;
let ties = 0;

for (let i = 0; i < ticketIds.length; i++) {
  const ticketId = ticketIds[i];
  const candidateFirst = i % 2 === 0;
  let baseline = "error";
  let candidate = "error";

  await resetTicket(ticketId);
  if (candidateFirst) {
    candidate = await runArm(ticketId, extraPrompt);
    await resetTicket(ticketId);
    baseline = await runArm(ticketId, undefined);
    await resetTicket(ticketId);
  } else {
    baseline = await runArm(ticketId, undefined);
    await resetTicket(ticketId);
    candidate = await runArm(ticketId, extraPrompt);
    await resetTicket(ticketId);
  }

  let result = "tie";
  if (baseline !== "error" && candidate !== "error") {
    if (candidate === "passed" && baseline !== "passed") {
      result = "win";
      wins++;
    } else if (baseline === "passed" && candidate !== "passed") {
      result = "loss";
      losses++;
    } else {
      ties++;
    }
  } else {
    ties++;
  }
  rows.push({ ticketId, baseline, candidate, result });
}

console.log("ticket | baseline | candidate | result");
for (const r of rows) {
  console.log(`${r.ticketId} | ${r.baseline} | ${r.candidate} | ${r.result}`);
}
console.log(`${wins}/${losses}/${ties}`);

if (wins > losses) {
  const payload = JSON.stringify({ projectId, index, line: candidateLine });
  console.log(
    `curl -X POST ${baseUrl}/forge/lessons/promote -H "Authorization: Bearer $VIBEOPS_API_KEY" -H "Content-Type: application/json" -d '${payload}'`,
  );
}
