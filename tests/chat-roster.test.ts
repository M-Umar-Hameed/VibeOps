import { describe, it, expect } from "vitest";
import { buildRoster, laneFiles, laneReadsSecrets, parseModelRef, history, historyText, CHAT_HISTORY_CAP } from "../src/chat/roster.js";
import type { RelayConfig } from "../src/relay/config.js";
import { templates } from "../src/relay/bootstrap-config.js";
import { SECRET_FILE_RULES } from "../src/relay/wall.js";

const config: RelayConfig = {
  workdir: "/tmp",
  agents: {
    "claude-sdk": { cmd: [], type: "sdk", roles: ["work"], models: [{ name: "sonnet", tier: "cheap", quality: 4 }, { name: "opus", tier: "expensive", quality: 5 }] },
    "claude-cli": { cmd: ["claude", "-p", "{promptFile}"], roles: ["work"], mcp: true },
    agy: { cmd: ["agy", "{model}"], roles: ["plan", "work"], models: [{ name: "Gemini 3.7 Flash (High)", tier: "cheap", quality: 3 }] },
    noroles: { cmd: ["x"], roles: [], models: [{ name: "m", tier: "cheap", quality: 1 }] },
  },
};

describe("chat roster", () => {
  it("lists every relay agent with any role; toolCapable only for the sdk lane", () => {
    const roster = buildRoster(config);
    expect(roster.map((r) => r.agent).sort()).toEqual(["agy", "claude-cli", "claude-sdk"]); // noroles excluded
    expect(roster.find((r) => r.agent === "claude-sdk")!.toolCapable).toBe(true);
    expect(roster.find((r) => r.agent === "claude-cli")!.toolCapable).toBe(true); // wired CLI lane
    expect(roster.find((r) => r.agent === "agy")!.toolCapable).toBe(false);       // not wired
    expect(roster.find((r) => r.agent === "agy")!.models).toMatchObject([{ name: "Gemini 3.7 Flash (High)" }]);
  });

  it("claude always has the SDK chat tools; codex has the tools unless the owner turned them off", () => {
    const tools = (cmd: string[], mcp?: boolean) => buildRoster({ workdir: "/tmp", agents: { a: { cmd, roles: ["work"], mcp } } })[0].toolCapable;
    expect([tools(["claude", "-p"]), tools(["codex", "exec"]), tools(["kimi"]), tools(["codex", "exec"], false)]).toEqual([true, true, false, false]);
  });

  it("parseModelRef splits agent::model and maps legacy to the sdk lane", () => {
    expect(parseModelRef("agy::Gemini 3.7 Flash (High)")).toEqual({ agent: "agy", model: "Gemini 3.7 Flash (High)" });
    expect(parseModelRef("opus")).toEqual({ agent: null, model: "opus" });
  });

  it("history drops the oldest at the cap, keeping the first request and the newest", () => {
    const big = "x".repeat(10_000);
    const msgs = [
      { role: "user", body: `OLDEST ${big}` },
      { role: "assistant", body: `MIDDLE ${big}` },
      { role: "user", body: `NEWEST ${big}` },
    ];
    const out = historyText(history([{ role: "user", body: "FIRST" }, ...msgs.slice(1)], 15_000)); // only the newest fits beside the first
    expect(out).toContain("FIRST");
    expect(out).toContain("NEWEST");
    expect(out).toContain("[1 older messages left out]");
    expect(out).not.toContain("MIDDLE");
    expect(out.length).toBeLessThanOrEqual(CHAT_HISTORY_CAP);
  });
});

describe("http lanes in the roster", () => {
  const httpConfig: RelayConfig = {
    workdir: "/tmp",
    agents: {
      openrouter: { cmd: [], type: "http", roles: [], baseUrl: "https://openrouter.ai/api/v1", keySetting: "openrouterApiKey" },
      "claude-sdk": { cmd: [], type: "sdk", roles: ["work"], models: [{ name: "sonnet", tier: "cheap", quality: 4 }] },
    },
  };

  it("includes an http lane despite empty roles, tool-capable, models deferred to the catalog", () => {
    const roster = buildRoster(httpConfig);
    const or = roster.find((r) => r.agent === "openrouter");
    expect(or).toBeDefined();
    expect(or!.toolCapable).toBe(true);
    expect(or!.models).toEqual([]); // filled by the /chat/models route from the provider catalog
  });

  it("an own-loop lane is tool-capable and reads (http, or local with a baseUrl)", () => {
    const httpAgent = { cmd: [], type: "http" as const, roles: [] as ("plan" | "work" | "review")[], baseUrl: "https://example.com/v1" };
    const localWithUrl = { cmd: ["claude", "-p", "{promptFile}"], roles: ["work" as const], local: true, baseUrl: "http://127.0.0.1:8080/v1" };
    const localNoUrl = { cmd: ["claude", "-p", "{promptFile}"], roles: ["work" as const], local: true };
    const roster = buildRoster({
      workdir: "/tmp",
      agents: {
        http: httpAgent,
        localLoop: localWithUrl,
        localPlain: localNoUrl,
      },
    });
    expect(roster.find((r) => r.agent === "http")!.toolCapable).toBe(true);
    expect(laneFiles(httpAgent)).toBe("read");
    expect(roster.find((r) => r.agent === "localLoop")!.toolCapable).toBe(true);
    expect(laneFiles(localWithUrl)).toBe("read");
    expect(roster.find((r) => r.agent === "localPlain")!.toolCapable).toBe(false);
  });
});

describe("what a lane is offered with", () => {
  it("no models for a command that takes none", () => {
    const models = [{ name: "a", tier: "cheap" as const, quality: 3 }];
    const roster = buildRoster({ workdir: "/tmp", agents: { g: { cmd: ["gemini", "prompt", "{prompt}"], roles: ["plan"], models } } });
    expect(roster[0].models).toMatchObject([{ name: "" }]);
  });

  it("the shipped gemini lane takes a model", () => {
    expect(templates().gemini.cmd).toEqual(["gemini", "--model", "{model}", "prompt", "--", "{prompt}"]);
  });

  it("only codex reads files with secrets", () => {
    expect(laneReadsSecrets({ cmd: ["codex", "exec", "{prompt}"], roles: ["work"] })).toBe(true);
    expect(laneReadsSecrets({ cmd: ["claude", "-p", "{promptFile}"], roles: ["work"] })).toBe(false);
  });

  it("names more secret files", () => {
    for (const f of ["id_ecdsa*", ".git-credentials", ".pypirc", "*.ppk", "*.jks", "*.keystore", "secrets.json", "secrets.y*ml", "secrets.toml"]) {
      expect(SECRET_FILE_RULES).toContain(`Read(**/${f})`);
    }
  });
});
