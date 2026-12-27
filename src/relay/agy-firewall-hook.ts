import { commandRisk } from "./risk.js";
import type { Dialect } from "./firewall.js";

const DIALECT: Dialect = process.platform === "win32" ? "powershell" : "posix";
// Passed by turns.ts from chat.questionWaitMinutes so the hook never aborts while a card waits.
const envTimeoutSec = Number(process.env.VIBEOPS_CHAT_GATE_TIMEOUT_SEC);
const CHAT_GATE_TIMEOUT_MS = Number.isFinite(envTimeoutSec) && envTimeoutSec > 0 ? envTimeoutSec * 1000 : 11 * 60_000;
const out = (d: { decision: "allow" | "deny"; reason?: string }) => process.stdout.write(JSON.stringify(d) + "\n");

async function askChatGate(
  gateUrl: string,
  gateKey: string,
  turn: string,
  toolCall: { name?: unknown; args?: unknown } | undefined,
): Promise<{ decision: "allow" | "deny"; reason?: string }> {
  if (!gateUrl || !gateKey || !turn) {
    return { decision: "deny", reason: "chat gate not configured" };
  }
  const tool = toolCall?.name;
  if (typeof tool !== "string" || !tool.trim()) {
    return { decision: "deny", reason: "chat gate hook error: toolCall.name is missing" };
  }
  const res = await fetch(gateUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ turn, key: gateKey, tool, args: toolCall?.args ?? {} }),
    signal: AbortSignal.timeout(CHAT_GATE_TIMEOUT_MS),
  });
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return { decision: "deny", reason: res.ok ? "chat gate returned invalid JSON" : `chat gate returned HTTP ${res.status}` };
  }
  if (!res.ok) {
    const reason = data && typeof data === "object" && !Array.isArray(data) && typeof (data as { reason?: unknown }).reason === "string"
      ? (data as { reason: string }).reason
      : `chat gate returned HTTP ${res.status}`;
    return { decision: "deny", reason };
  }
  if (data && typeof data === "object" && !Array.isArray(data) && (data as { decision?: unknown }).decision === "allow") {
    return { decision: "allow" };
  }
  const reason = data && typeof data === "object" && !Array.isArray(data) && typeof (data as { reason?: unknown }).reason === "string" && (data as { reason: string }).reason
    ? (data as { reason: string }).reason
    : "chat gate denied";
  return { decision: "deny", reason };
}

try {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { toolCall?: { name?: unknown; args?: { CommandLine?: unknown; Cwd?: unknown } }; cwd?: unknown; workspacePaths?: unknown };
  const gateUrl = process.env.VIBEOPS_CHAT_GATE_URL ?? "";
  const gateKey = process.env.VIBEOPS_CHAT_GATE_KEY ?? "";
  const gateTurn = process.env.VIBEOPS_CHAT_GATE_TURN ?? "";
  if (gateUrl || gateKey || gateTurn) {
    out(await askChatGate(gateUrl, gateKey, gateTurn, input.toolCall));
  } else if (input.toolCall?.name !== "run_command") {
    out({ decision: "allow" });
  } else {
    const cmd = input.toolCall.args?.CommandLine;
    if (typeof cmd !== "string") throw new Error("toolCall.args.CommandLine is not a string");
    const wp = Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" ? input.workspacePaths[0] : "";
    const workspace = wp || (typeof input.cwd === "string" ? input.cwd : "");
    if (!workspace) throw new Error("no workspace: workspacePaths and cwd are unset");
    const lifted = (process.env.VIBEOPS_ALLOW_COMMAND ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const own = process.env.VIBEOPS_OWN_TMP ? [process.env.VIBEOPS_OWN_TMP] : [];
    const hit = commandRisk(cmd, workspace, lifted, DIALECT, own, input.toolCall.args?.Cwd);
    out(hit ? { decision: "deny", reason: `blocked by the forge firewall (${hit.id}): ${hit.reason}` } : { decision: "allow" });
  }
} catch (e) {
  out({ decision: "deny", reason: `forge firewall hook error: ${e instanceof Error ? e.message : String(e)}` });
}
