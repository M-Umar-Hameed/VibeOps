import { expect, test } from "vitest";
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real HTTP integration: /mcp cannot be exercised via app.fetch (it needs the
// node-server raw req/res), so boot the dev entrypoint on an ephemeral port.
test("MCP over HTTP: 401 keyless, tools listed with key, config + install endpoints", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "vibeops-mcp-http-"));
  const env = { ...process.env, HOME: home, USERPROFILE: home, PORT: "0" };
  delete (env as Record<string, unknown>).DATABASE_URL;
  delete (env as Record<string, unknown>).VITEST;
  delete (env as Record<string, unknown>).VIBEOPS_HOME;
  const child: ChildProcess = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/api/server.ts"], { env, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout!.on("data", (d) => { out += String(d); });
  try {
    let port = 0;
    let key = "";
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (!port) {
        const m = out.match(/api on :(\d+)/);
        if (m) port = Number(m[1]);
      }
      if (!port) continue;
      try {
        key = JSON.parse(readFileSync(join(home, ".vibeops", "credentials.json"), "utf-8")).apiKey;
        const ping = await fetch(`http://127.0.0.1:${port}/projects`, { headers: { Authorization: `Bearer ${key}` } });
        if (ping.status === 200) break;
      } catch { /* not up yet */ }
    }
    expect(port).not.toBe(0);
    expect(key).not.toBe("");

    // 401 without key
    const noAuth = await fetch(`http://127.0.0.1:${port}/mcp/config`);
    expect(noAuth.status).toBe(401);

    // config endpoint holds only the placeholder command and no client snippets, never a key
    const cfgRes = await fetch(`http://127.0.0.1:${port}/mcp/config`, { headers: { Authorization: `Bearer ${key}` } });
    expect(cfgRes.status).toBe(200);
    const cfg = await cfgRes.json();
    expect(cfg.url).toBe(`http://127.0.0.1:${port}/mcp`);
    expect(cfg.claudeCode.command).toContain("Bearer <your key>");
    expect(cfg.claudeCode.command).not.toContain(key);
    expect(Object.keys(cfg).sort()).toEqual(["claudeCode", "url"]);

    // admin command endpoint carries the member lane key, never the caller's (owner admin) key
    const cmdRes = await fetch(`http://127.0.0.1:${port}/mcp/command`, { headers: { Authorization: `Bearer ${key}` } });
    expect(cmdRes.status).toBe(200);
    const cmd = await cmdRes.json();
    expect(cmd.command).toContain(`http://127.0.0.1:${port}/mcp`);
    expect(cmd.command).toContain("Bearer ");
    expect(cmd.command).not.toContain("<your key>");
    expect(cmd.command).not.toContain(key);

    // real MCP handshake via SDK client
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client({ name: "test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    expect(names).toEqual(["browser_act", "browser_marks", "browser_read", "browser_snapshot", "browser_tabs", "browser_wait", "comment", "continue_session", "create_ticket", "delete_note", "fetch_docs", "get_ticket", "get_ticket_history", "laya_decide", "list_notes", "list_projects", "read_source", "save_decision", "save_note", "save_rule", "search_knowledge", "search_tickets", "update_note", "update_ticket"].sort());
    await client.close();

    // install endpoint writes into (temp) HOME
    const inst = await fetch(`http://127.0.0.1:${port}/mcp/install`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client: "cursor" }),
    });
    expect(inst.status).toBe(200);
    const written = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf-8"));
    expect(written.mcpServers.vibeops.url).toBe(`http://127.0.0.1:${port}/mcp`);

    const bad = await fetch(`http://127.0.0.1:${port}/mcp/install`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client: "nope" }),
    });
    expect(bad.status).toBe(400);
    const badBody = await bad.json();
    expect(badBody.error).toContain("cursor");
    expect(badBody.error).toContain("gemini");

    const codexInst = await fetch(`http://127.0.0.1:${port}/mcp/install`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client: "codex" }),
    });
    expect(codexInst.status).toBe(400);
    expect((await codexInst.json()).error).toContain("codex");
  } finally {
    child.kill();
    try { execSync(process.platform === "win32" ? `taskkill /pid ${child.pid} /T /F` : `kill -9 ${child.pid}`); } catch { /* already dead */ }
  }
});
