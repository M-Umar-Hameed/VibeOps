import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { loadRelayConfig, validateRelayConfig } from "../src/relay/config.js";

function cfg(agent: Record<string, unknown>) {
  return { workdir: "D:/x", agents: { s: { type: "sdk", roles: ["work"], ...agent } } };
}

describe("relay config executable", () => {
  it("rejects a non-absolute executable", () => {
    expect(() => validateRelayConfig(cfg({ executable: "claude.exe" }), "p")).toThrow(/executable must be an absolute path/);
  });
  it("rejects a non-string executable", () => {
    expect(() => validateRelayConfig(cfg({ executable: 5 }), "p")).toThrow(/executable must be an absolute path/);
  });
  it("rejects executable on a non-sdk lane", () => {
    expect(() => validateRelayConfig({ workdir: "D:/x", agents: { c: { cmd: ["claude"], roles: ["work"], executable: join(tmpdir(), "claude.exe") } } }, "p"))
      .toThrow(/only supported for type "sdk"/);
  });
  it("accepts an absolute executable on an sdk lane", () => {
    expect(() => validateRelayConfig(cfg({ executable: join(tmpdir(), "claude.exe") }), "p")).not.toThrow();
  });
});

describe("relay config local", () => {
  it("rejects non-boolean local", () => {
    expect(() => validateRelayConfig(cfg({ local: "yes" }), "p")).toThrow(/local must be a boolean/);
  });
  it("accepts boolean local", () => {
    expect(() => validateRelayConfig(cfg({ local: true }), "p")).not.toThrow();
  });
});

describe("relay config loop", () => {
  const baseCfg = (agent: Record<string, unknown>) => ({
    workdir: "D:/x",
    agents: { l: { cmd: ["node"], roles: ["work"], ...agent } },
  });

  it("accepts missing loop and loop program", () => {
    expect(() => validateRelayConfig(baseCfg({}), "p")).not.toThrow();
    expect(() => validateRelayConfig(baseCfg({ loop: "program" }), "p")).not.toThrow();
  });

  it("accepts loop own with local: true and baseUrl", () => {
    expect(() => validateRelayConfig(baseCfg({ local: true, loop: "own", baseUrl: "http://127.0.0.1:8080/v1" }), "p")).not.toThrow();
  });

  it("rejects loop own without local or baseUrl", () => {
    expect(() => validateRelayConfig(baseCfg({ loop: "own", baseUrl: "http://127.0.0.1:8080/v1" }), "p"))
      .toThrow(/loop "own" needs local: true and a baseUrl/);
    expect(() => validateRelayConfig(baseCfg({ local: true, loop: "own" }), "p"))
      .toThrow(/loop "own" needs local: true and a baseUrl/);
    expect(() => validateRelayConfig(baseCfg({ local: true, loop: "own", baseUrl: "  " }), "p"))
      .toThrow(/loop "own" needs local: true and a baseUrl/);
  });

  it("rejects invalid loop values", () => {
    expect(() => validateRelayConfig(baseCfg({ loop: "other" }), "p")).toThrow(/loop must be "own" or "program"/);
  });
});

describe("relay config maxTurnTokens", () => {
  it("accepts a positive integer maxTurnTokens", () => {
    expect(() => validateRelayConfig(cfg({ maxTurnTokens: 4096 }), "p")).not.toThrow();
  });
  it.each([0, -1, 1.5, "8", Number.NaN])("rejects invalid maxTurnTokens (%p)", (val) => {
    expect(() => validateRelayConfig(cfg({ maxTurnTokens: val }), "p")).toThrow(/maxTurnTokens must be a positive integer/);
  });
});

describe("relay config stallWindowMs", () => {
  it("accepts a positive integer stallWindowMs", () => {
    expect(() => validateRelayConfig(cfg({ stallWindowMs: 600000 }), "p")).not.toThrow();
  });
  it.each([0, -1, 1.5, "8", Number.NaN])("rejects invalid stallWindowMs (%p)", (val) => {
    expect(() => validateRelayConfig(cfg({ stallWindowMs: val }), "p")).toThrow(/stallWindowMs must be a positive integer/);
  });
});

describe("loadRelayConfig legacy local lanes", () => {
  it("flags deepseek and qwen as local: true when local is omitted, respects local: false, and leaves others unflagged", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-cfg-legacy-"));
    try {
      const cfgPath = join(dir, "relay.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          workdir: "D:/x",
          agents: {
            deepseek: { cmd: ["claude", "-p"], roles: ["work"] },
            qwen: { cmd: ["claude", "-p"], roles: ["work"] },
            custom: { cmd: ["claude", "-p"], roles: ["work"] },
          },
        }),
        "utf-8",
      );
      const loaded = loadRelayConfig(cfgPath);
      expect(loaded.agents.deepseek.local).toBe(true);
      expect(loaded.agents.qwen.local).toBe(true);
      expect(loaded.agents.custom.local).toBeUndefined();

      writeFileSync(
        cfgPath,
        JSON.stringify({
          workdir: "D:/x",
          agents: {
            deepseek: { cmd: ["claude", "-p"], roles: ["work"], local: false },
          },
        }),
        "utf-8",
      );
      const explicitFalse = loadRelayConfig(cfgPath);
      expect(explicitFalse.agents.deepseek.local).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
