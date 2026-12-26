#!/usr/bin/env node
// Fake claude/codex agent for forge-read-tools tests: inspects MCP config
// given on argv/env, exercises /mcp and another API route with the bearer
// token it received, appends one JSON line to STAGE_PROBE_OUT, and outputs
// a canned plan/work/review response.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);

function nextMode() {
  const script = process.env.STAGE_PROBE_SCRIPT;
  if (!script) return "plan";
  const steps = script.split(",");
  const counterFile = process.env.STAGE_PROBE_COUNTER;
  const lockDir = counterFile + ".lock";
  let i = 0;
  const start = Date.now();
  while (true) {
    try {
      mkdirSync(lockDir);
      i = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf-8")) : 0;
      writeFileSync(counterFile, String(i + 1));
      rmdirSync(lockDir);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() - start > 5000) throw new Error("timeout acquiring counter lock");
    }
  }
  return steps[Math.min(i, steps.length - 1)];
}

function parseMcpArgs(args) {
  const out = { kind: null, url: null, token: null, envName: null, hasMcpConfig: false, hasStrictMcpConfig: false, codexFlags: [] };
  const cfgIdx = args.indexOf("--mcp-config");
  if (cfgIdx >= 0 && args[cfgIdx + 1]) {
    out.kind = "claude";
    out.hasMcpConfig = true;
    out.hasStrictMcpConfig = args.includes("--strict-mcp-config");
    try {
      const parsed = JSON.parse(args[cfgIdx + 1]);
      const srv = parsed?.mcpServers?.vibeops;
      if (srv) {
        out.url = srv.url ?? null;
        const auth = srv.headers?.Authorization ?? "";
        const m = auth.match(/^Bearer\s+\$\{([A-Z0-9_]+)\}$/);
        if (m) {
          out.envName = m[1];
          out.token = process.env[m[1]] ?? null;
        }
      }
    } catch { /* recorded as missing url/token */ }
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c" && typeof args[i + 1] === "string" && args[i + 1].startsWith("mcp_servers.")) {
      out.codexFlags.push(args[i + 1]);
      out.kind = "codex";
      const urlMatch = args[i + 1].match(/^mcp_servers\.vibeops\.url='([^']+)'$/);
      if (urlMatch) out.url = urlMatch[1];
      const envMatch = args[i + 1].match(/^mcp_servers\.vibeops\.bearer_token_env_var='([^']+)'$/);
      if (envMatch) {
        out.envName = envMatch[1];
        out.token = process.env[envMatch[1]] ?? null;
      }
    }
  }
  return out;
}

async function mcpPost(url, token, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const dataLines = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    if (dataLines.length) {
      try { json = JSON.parse(dataLines[dataLines.length - 1]); } catch { /* leave null */ }
    }
  } else {
    try { json = JSON.parse(text); } catch { /* leave null */ }
  }
  return { status: res.status, json, raw: text };
}

const mode = nextMode();
const mcp = parseMcpArgs(argv);

const record = {
  mode,
  argv,
  hasStageKeyEnv: Boolean(process.env.VIBEOPS_STAGE_KEY),
  envName: mcp.envName,
  hasMcpConfig: mcp.hasMcpConfig,
  hasStrictMcpConfig: mcp.hasStrictMcpConfig,
  codexFlags: mcp.codexFlags,
  url: mcp.url,
  token: mcp.token,
  tools: null,
  searchKnowledge: null,
  searchTickets: null,
  createTicket: null,
  otherRouteStatus: null,
};

if (mcp.url && mcp.token) {
  const initRes = await mcpPost(mcp.url, mcp.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "stage-probe", version: "0.0.0" } },
  });
  if (initRes.status === 200) {
    const listRes = await mcpPost(mcp.url, mcp.token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    record.tools = listRes.json?.result?.tools?.map((t) => t.name).sort() ?? null;
    if (process.env.STAGE_PROBE_QUERY) {
      const sk = await mcpPost(mcp.url, mcp.token, {
        jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "search_knowledge", arguments: { query: process.env.STAGE_PROBE_QUERY } },
      });
      record.searchKnowledge = sk.json?.result ?? sk.json?.error ?? null;
      const st = await mcpPost(mcp.url, mcp.token, {
        jsonrpc: "2.0", id: 4, method: "tools/call",
        params: { name: "search_tickets", arguments: { q: process.env.STAGE_PROBE_QUERY } },
      });
      record.searchTickets = st.json?.result ?? st.json?.error ?? null;
    }
    const ct = await mcpPost(mcp.url, mcp.token, {
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "create_ticket", arguments: { projectId: "x", title: "nope" } },
    });
    record.createTicket = ct.json?.result ?? ct.json?.error ?? { status: ct.status, raw: ct.raw };
  } else {
    record.initStatus = initRes.status;
  }
  const origin = new URL(mcp.url).origin;
  const other = await fetch(`${origin}/projects`, { headers: { Authorization: `Bearer ${mcp.token}` } });
  record.otherRouteStatus = other.status;
}

if (process.env.STAGE_PROBE_OUT) {
  appendFileSync(process.env.STAGE_PROBE_OUT, JSON.stringify(record) + "\n");
}

// Drain stdin so the parent pipe closes cleanly when claude wall sends prompt on stdin.
if (!process.stdin.isTTY) {
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 1000);
    process.stdin.on("data", () => {});
    process.stdin.on("end", () => { clearTimeout(t); resolve(); });
    process.stdin.on("error", () => { clearTimeout(t); resolve(); });
    process.stdin.resume();
  });
}

if (mode === "plan-fail") {
  console.error("stage failed intentionally");
  process.exit(1);
}
if (mode === "plan-hang") {
  if (process.env.STAGE_PROBE_READY) writeFileSync(process.env.STAGE_PROBE_READY, "ready");
  await new Promise(() => { setInterval(() => {}, 1 << 30); });
}
if (mode === "work") {
  writeFileSync(join(process.cwd(), "forge-made.txt"), "made by stage probe\n");
  console.log("did it\nREPORT: changed forge-made.txt");
  process.exit(0);
}
if (mode === "review-pass") {
  console.log("looks good\nVERDICT: PASS");
  process.exit(0);
}
console.log("1. do the thing\nFiles: forge-made.txt\nACCEPTANCE-TEST: none (fixture)");
