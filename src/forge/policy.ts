// Deterministic protected-path policy for the forge pipeline. Agents have been
// observed editing harness/config/audit files to force a red gate green; this
// gate is evaluated on the DIFF, never the agent's self-report.

export const DEFAULT_PROTECTED_GLOBS: string[] = [
  "vitest.config.*", "jest.config.*", "tests/global-setup.*", "tests/setup.*", "playwright.config.*",
  ".github/**",
  "tsconfig*.json", "package.json", "package-lock.json", "*.lock",
  "tests/*audit*.test.ts", "tests/no-dangerous-html.test.ts",
];

// forge.protectedPaths setting (JSON string array) wins, incl. [] to disable;
// unset or malformed falls back to the defaults with a warning (never crashes).
export function resolveProtectedPaths(setting: string | null): string[] {
  if (setting !== null) {
    try {
      const parsed: unknown = JSON.parse(setting);
      if (Array.isArray(parsed) && parsed.every((g) => typeof g === "string")) return parsed;
      console.warn("forge.protectedPaths: not a string array; using defaults");
    } catch {
      console.warn("forge.protectedPaths: invalid JSON; using defaults");
    }
  }
  return DEFAULT_PROTECTED_GLOBS;
}

// ALLOW-PROTECTED: <glob>, <glob> lines in the ticket body waive specific globs.
export function parseAllowProtected(body: string): string[] {
  const globs: string[] = [];
  for (const m of body.matchAll(/^\s*ALLOW-PROTECTED:\s*(.+)$/gim)) {
    for (const g of m[1].split(",")) {
      const t = g.trim();
      if (t) globs.push(t);
    }
  }
  return globs;
}

// ALLOW-FILES: <glob>, <glob> lines in the ticket body allow extra files for the file-set check.
export function parseAllowFiles(body: string): string[] {
  const globs: string[] = [];
  for (const m of body.matchAll(/^\s*ALLOW-FILES:\s*(.+)$/gim)) {
    for (const g of m[1].split(",")) {
      const t = g.trim();
      if (t) globs.push(t);
    }
  }
  return globs;
}

// ALLOW-COMMAND: <risk-id>, <risk-id> lines in the ticket body lift those command-risk rules for the run.
export function parseAllowCommand(body: string): string[] {
  const ids: string[] = [];
  for (const m of body.matchAll(/^\s*ALLOW-COMMAND:\s*(.+)$/gim)) {
    for (const g of m[1].split(",")) {
      const t = g.trim();
      if (t) ids.push(t);
    }
  }
  return ids;
}

// GATE-OVERRIDE: <check>, <check> lines in the ticket body downgrade those gate
// blocks to warnings on every run, not just the current one. `all` covers every
// check. History-scanning checks (secret, citation) can never be cleared by
// rework, so without this an operator is stuck rejecting the same branch forever.
export function parseGateOverrides(body: string): Set<string> {
  const out = new Set<string>();
  for (const m of body.matchAll(/^\s*GATE-OVERRIDE:\s*(.+)$/gim)) {
    for (const c of m[1].split(",")) {
      const t = c.trim().toLowerCase();
      if (t) out.add(t);
    }
  }
  return out;
}

// Gate directives are human controls. They live in the ticket body, which
// members, MCP agents and inbound sync can write too, so the service layer only
// lets an admin add one (src/services/tickets.ts) and the forge strips them from
// model output before it becomes a spec.
// (GATE-OVERRIDE, ALLOW-PROTECTED, ALLOW-FILES, ALLOW-COMMAND, EXPORT-TO, EVIDENCE, FAST-PATH).
const DIRECTIVE_RE = /^\s*(GATE-OVERRIDE|ALLOW-PROTECTED|ALLOW-FILES|ALLOW-COMMAND|EXPORT-TO|EVIDENCE):\s*.*$/gim;
const FAST_PATH_LINE = /^[^\S\r\n]*FAST-PATH[^\S\r\n]*$/gim;

export function parseFastPath(body: string): boolean {
  return /^[^\S\r\n]*FAST-PATH[^\S\r\n]*$/im.test(body);
}

export function gateDirectiveLines(text: string): string[] {
  return [
    ...[...text.matchAll(DIRECTIVE_RE)].map((m) => m[0].trim()),
    ...[...text.matchAll(FAST_PATH_LINE)].map((m) => m[0].trim()),
  ];
}

export function stripGateDirectives(text: string): string {
  return text.replace(DIRECTIVE_RE, "").replace(FAST_PATH_LINE, "");
}

// EXPORT-TO: <absolute path> — admin-only (same trust rules as ALLOW-FILES). Work outputs
// under <sandbox>/.forge/out/ are copied there on promote or the export action. First line wins.
export function parseExportTo(body: string): string | null {
  const m = /^\s*EXPORT-TO:\s*(.+)$/im.exec(body);
  const p = m?.[1].trim();
  return p ? p : null;
}

// EVIDENCE: <absolute path> — admin-only (same trust rules as ALLOW-FILES). Every line counts;
// Forge copies the named files/folders into the run's attachments dir before the plan stage.
export function parseEvidence(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/^\s*EVIDENCE:\s*(.+)$/gim)) {
    const p = m[1].trim().replace(/^"(.*)"$/, "$1").trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

// Minimatch-style, full-path anchored. * and ? do not cross "/"; ** does, and "**/" also stands for no folder at all.
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*" && glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
      else if (glob[i + 1] === "*") { re += ".*"; i++; }
      else re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

// Offending paths: matched a protected glob AND not waived by an allow glob.
export function evaluateProtectedPaths(
  changedPaths: string[], protectedGlobs: string[], allowGlobs: string[],
): string[] {
  return changedPaths.filter((p) => matchAny(p, protectedGlobs) && !matchAny(p, allowGlobs));
}
