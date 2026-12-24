import { describe, it, expect } from "vitest";
import { buildRoster, parseModelRef, history, historyText, CHAT_HISTORY_CAP } from "../src/chat/roster.js";
import type { RelayConfig } from "../src/relay/config.js";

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
    expect(roster.find((r) => r.agent === "agy")!.models).toEqual([{ name: "Gemini 3.7 Flash (High)" }]);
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

  it("includes an http lane despite empty roles, never tool-capable, models deferred to the catalog", () => {
    const roster = buildRoster(httpConfig);
    const or = roster.find((r) => r.agent === "openrouter");
    expect(or).toBeDefined();
    expect(or!.toolCapable).toBe(false);
    expect(or!.models).toEqual([]); // filled by the /chat/models route from the provider catalog
  });
});
