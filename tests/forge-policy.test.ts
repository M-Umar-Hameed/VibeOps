import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_PROTECTED_GLOBS, resolveProtectedPaths, parseAllowProtected, evaluateProtectedPaths,
  gateDirectiveLines, parseAllowCommand, stripGateDirectives, parseExportTo, parseEvidence, parseFastPath, matchAny,
} from "../src/forge/policy.js";

describe("forge protected-path policy", () => {
  it("resolveProtectedPaths: null -> defaults", () => {
    expect(resolveProtectedPaths(null)).toEqual(DEFAULT_PROTECTED_GLOBS);
  });
  it("resolveProtectedPaths: valid array overrides (incl. empty)", () => {
    expect(resolveProtectedPaths('["a/**","b.json"]')).toEqual(["a/**", "b.json"]);
    expect(resolveProtectedPaths("[]")).toEqual([]);
  });
  it("resolveProtectedPaths: malformed or non-string-array -> defaults + warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveProtectedPaths("not json")).toEqual(DEFAULT_PROTECTED_GLOBS);
    expect(resolveProtectedPaths('{"a":1}')).toEqual(DEFAULT_PROTECTED_GLOBS);
    expect(resolveProtectedPaths('["ok",2]')).toEqual(DEFAULT_PROTECTED_GLOBS);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("parseAllowProtected: extracts, splits, trims; none -> []", () => {
    expect(parseAllowProtected("preamble\nALLOW-PROTECTED: vitest.config.ts, tests/setup.ts\nmore"))
      .toEqual(["vitest.config.ts", "tests/setup.ts"]);
    expect(parseAllowProtected("no allowance here")).toEqual([]);
  });
  it("flags each default protected glob", () => {
    const flagged = [
      "vitest.config.ts", "jest.config.js", "tests/global-setup.ts", "tests/setup.ts",
      "playwright.config.ts", ".github/workflows/ci.yml", "tsconfig.json", "tsconfig.build.json",
      "package.json", "package-lock.json", "bun.lock", "tests/security-audit.test.ts",
      "tests/no-dangerous-html.test.ts",
    ];
    expect(evaluateProtectedPaths(flagged, DEFAULT_PROTECTED_GLOBS, [])).toEqual(flagged);
  });
  it("passes ordinary src/ and tests/*.test.ts paths", () => {
    const ok = ["src/forge/checks.ts", "src/index.ts", "tests/forge-runs.test.ts", "app/src/routes/list.tsx"];
    expect(evaluateProtectedPaths(ok, DEFAULT_PROTECTED_GLOBS, [])).toEqual([]);
  });
  it("allowance waives a specific protected path", () => {
    expect(evaluateProtectedPaths(["vitest.config.ts", "package.json"], DEFAULT_PROTECTED_GLOBS, ["vitest.config.ts"]))
      .toEqual(["package.json"]);
  });
  it("gateDirectiveLines finds every directive line, trimmed, any case", () => {
    const body = "intro\n  gate-override: all\nALLOW-FILES: a.ts, b.ts\ntext ALLOW-PROTECTED: not-a-directive\nALLOW-PROTECTED: package.json\n";
    expect(gateDirectiveLines(body)).toEqual(["gate-override: all", "ALLOW-FILES: a.ts, b.ts", "ALLOW-PROTECTED: package.json"]);
    expect(gateDirectiveLines("no directives here")).toEqual([]);
    expect(gateDirectiveLines("EXPORT-TO: F:/x")).toHaveLength(1);
    expect(gateDirectiveLines("EVIDENCE: /x")).toHaveLength(1);
  });

  it("ALLOW-COMMAND is a gate directive: listed and stripped", () => {
    expect(gateDirectiveLines("a\nALLOW-COMMAND: git-push\nb")).toEqual(["ALLOW-COMMAND: git-push"]);
    expect(stripGateDirectives("a\nALLOW-COMMAND: git-push\nb")).not.toContain("ALLOW-COMMAND");
  });

  it("stripGateDirectives removes directive lines and keeps the rest", () => {
    const out = stripGateDirectives("plan step 1\nGATE-OVERRIDE: all\nplan step 2\nALLOW-FILES: **\n");
    expect(out).not.toMatch(/GATE-OVERRIDE|ALLOW-FILES/);
    expect(out).toContain("plan step 1");
    expect(out).toContain("plan step 2");
    const odd = stripGateDirectives("a\n GATE-OVERRIDE: all\nb\nALLOW-FILES:\n**\nc");
    expect(odd).not.toMatch(/GATE-OVERRIDE|ALLOW-FILES|\*\*/);
    expect(odd).toContain("a");
    expect(odd).toContain("c");

    const exportOut = stripGateDirectives("header\nEXPORT-TO: F:/x\nfooter");
    expect(exportOut).not.toMatch(/EXPORT-TO/);
    expect(exportOut).toContain("header");
    expect(exportOut).toContain("footer");

    const evidenceOut = stripGateDirectives("a\nEVIDENCE: /x\nb");
    expect(evidenceOut).not.toMatch(/EVIDENCE/);
    expect(evidenceOut).toContain("a");
    expect(evidenceOut).toContain("b");
  });

  it("parseExportTo: returns first line trimmed, null when absent, ignores mid-line", () => {
    expect(parseExportTo("EXPORT-TO: F:/path/to/dest  \nEXPORT-TO: second")).toBe("F:/path/to/dest");
    expect(parseExportTo("no export directive")).toBeNull();
    expect(parseExportTo("some prefix EXPORT-TO: /tmp/not-start-of-line")).toBeNull();
    expect(parseExportTo("  export-to:  /var/out  ")).toBe("/var/out");
  });

  it("parseEvidence: extracts, unquotes, trims, deduplicates, ignores mid-line", () => {
    expect(parseEvidence('EVIDENCE: C:/qa/confirmed.txt\nx\n  evidence: "/tmp/qa dir"\nEVIDENCE: C:/qa/confirmed.txt'))
      .toEqual(["C:/qa/confirmed.txt", "/tmp/qa dir"]);
    expect(parseEvidence("see EVIDENCE: /x")).toEqual([]);
  });
});

describe("parseAllowCommand", () => {
  it("collects ids across lines", () => {
    expect(parseAllowCommand("x\nALLOW-COMMAND: git-push, npm-deploy\nallow-command: ssh")).toEqual(["git-push", "npm-deploy", "ssh"]);
  });
  it("empty body", () => {
    expect(parseAllowCommand("")).toEqual([]);
  });
});

describe("parseFastPath", () => {
  it("matches bare FAST-PATH line case-insensitively with horizontal whitespace", () => {
    expect(parseFastPath("FAST-PATH")).toBe(true);
    expect(parseFastPath("  fast-path  ")).toBe(true);
    expect(parseFastPath("do x\r\nFAST-PATH\r\nALLOW-FILES: x")).toBe(true);
  });

  it("rejects non-bare or partial matches", () => {
    expect(parseFastPath("FAST-PATHS")).toBe(false);
    expect(parseFastPath("use FAST-PATH here")).toBe(false);
    expect(parseFastPath("FAST-PATH: x")).toBe(false);
  });

  it("gateDirectiveLines and stripGateDirectives include FAST-PATH", () => {
    expect(gateDirectiveLines("a\nFAST-PATH\nALLOW-FILES: x")).toContain("FAST-PATH");
    const stripped = stripGateDirectives("header\nFAST-PATH\nfooter");
    expect(stripped).not.toContain("FAST-PATH");
    expect(stripped).toContain("header");
    expect(stripped).toContain("footer");
  });
});

it("**/ in a pattern also stands for no folder at all", () => {
  const globs = ["app/src/components/**/*.test.tsx", "**/secrets.json"];
  expect(matchAny("app/src/components/NotesPanel.test.tsx", globs)).toBe(true);
  expect(matchAny("app/src/components/a/b/X.test.tsx", globs)).toBe(true);
  expect(matchAny("app/src/componentsX/NotesPanel.test.tsx", globs)).toBe(false);
  expect(matchAny("secrets.json", globs)).toBe(true);
  expect(matchAny("deep/er/secrets.json", globs)).toBe(true);
  expect(matchAny("mysecrets.json", globs)).toBe(false);
});
