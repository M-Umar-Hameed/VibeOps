import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { validateRelayConfig } from "../src/relay/config.js";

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
