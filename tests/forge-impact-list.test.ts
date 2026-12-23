import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { extractNames, isImpactOn, buildImpactBlock } from "../src/forge/impact-list.js";

const HEADER = "Files that mention these names (word search, may include comments):";
let dir: string;

function makeRepo(files: Record<string, string>): void {
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "-m", "init"], { cwd: dir });
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "impact-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

describe("impact list", () => {
  it("the impact list names the files that use a function from the ticket", async () => {
    makeRepo({
      "a.ts": "export function computeTotals() { return 1; }\n",
      "b.ts": "import { computeTotals } from './a';\ncomputeTotals();\n",
      "c.ts": "computeTotals();\n",
    });
    const r = await buildImpactBlock(dir, "Fix computeTotals", "");
    expect(r.block.startsWith(HEADER)).toBe(true);
    expect(r.block).toContain("- computeTotals: a.ts, b.ts, c.ts");
    expect(r.names).toBe(1);
    expect(r.files).toBe(3);
  });

  it("skips names with no hit or more than 20 files", async () => {
    const files: Record<string, string> = { "rare.ts": "rareThing();\n" };
    for (let i = 0; i < 21; i++) files[`hot${i}.ts`] = "hotPathFn();\n";
    makeRepo(files);
    const r = await buildImpactBlock(dir, "hotPathFn missingName rareThing", "");
    expect(r.block).toContain("- rareThing: rare.ts");
    expect(r.block).not.toContain("hotPathFn");
    expect(r.block).not.toContain("missingName");
    expect(r.names).toBe(1);
  });

  it("caps the block at 3000 characters on a line boundary", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `fooBar${i + 1}`);
    const files: Record<string, string> = {};
    for (let j = 0; j < 20; j++) files[`f${j}${"p".repeat(40)}.ts`] = names.join(" ") + "\n";
    makeRepo(files);
    const r = await buildImpactBlock(dir, names.join(" "), "");
    expect(r.block.length).toBeLessThanOrEqual(3000);
    const lines = r.block.split("\n");
    expect(lines[0]).toBe(HEADER);
    for (const line of lines.slice(1)) expect(line).toMatch(/^- fooBar\d: (f\d+p+\.ts(, )?)+$/);
    expect(lines.length - 1).toBe(r.names);
  });

  it("returns an empty block with a reason when the workdir is missing", async () => {
    const r = await buildImpactBlock(join(dir, "missing"), "Fix computeTotals", "");
    expect(r).toEqual({ block: "", names: 0, files: 0, reason: "error" });
  });

  it("returns an empty block with reason timeout when the deadline has passed", async () => {
    makeRepo({ "a.ts": "computeTotals();\n" });
    const r = await buildImpactBlock(dir, "Fix computeTotals", "", { timeoutMs: 0 });
    expect(r).toEqual({ block: "", names: 0, files: 0, reason: "timeout" });
  });

  it("names from a ticket are never passed to a shell", async () => {
    makeRepo({ "a.ts": "fixThing();\n" });
    const title = 'fixThing"; touch PWNED; "';
    const body = "$(touch PWNED2) runJob_now && touch PWNED3";
    const names = extractNames(`${title}\n${body}`);
    expect(names).toEqual(["fixThing", "runJob_now"]);
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_]+$/);
    await buildImpactBlock(dir, title, body);
    for (const f of ["PWNED", "PWNED2", "PWNED3"]) {
      expect(existsSync(join(dir, f))).toBe(false);
      expect(existsSync(join(process.cwd(), f))).toBe(false);
    }
  });
});

describe("extractNames", () => {
  it("keeps code-like names of at least 5 chars, deduped, in first-seen order", () => {
    expect(extractNames("Fix computeTotals in parse_row and HttpClient, computeTotals not the Fix")).toEqual(["computeTotals", "parse_row", "HttpClient"]);
  });

  it("returns at most 8 names", () => {
    const text = Array.from({ length: 10 }, (_, i) => `nameThing${i}`).join(" ");
    expect(extractNames(text)).toHaveLength(8);
  });
});

describe("isImpactOn", () => {
  it("is off by default and for any value other than on", () => {
    expect(isImpactOn(undefined, null)).toBe(false);
    expect(isImpactOn("off", "on")).toBe(false);
    expect(isImpactOn("yes", null)).toBe(false);
  });

  it("reads the project value first, then the global value", () => {
    expect(isImpactOn(undefined, "on")).toBe(true);
    expect(isImpactOn("on", "off")).toBe(true);
    expect(isImpactOn(" ON ", null)).toBe(true);
  });
});
