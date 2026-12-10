import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Relative import specifiers in `from "x"`, `import("x")`, `vi.mock("x")`, `require("x")`.
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bvi\.mock\(\s*|\brequire\(\s*)["']([^"']+)["']/g;

export function changedFiles(base, cwd = process.cwd()) {
  const r = spawnSync("git", ["diff", "--name-only", "--no-renames", "--diff-filter=ACMR", base], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git diff ${base} failed: ${r.stderr}`);
  return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

function walkTests(root, rel = "tests") {
  if (!existsSync(path.join(root, rel))) return [];
  const out = [];
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const p = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...walkTests(root, p));
    else if (e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

export function findRelatedTests(root, changedSrc, changedTests = [], cap = 40) {
  const targets = new Set();
  for (const f of changedSrc) {
    if (!/^src\/.*\.ts$/.test(f)) continue;
    const noExt = f.replace(/\.ts$/, "");
    targets.add(noExt);
    if (/\/index$/.test(noExt)) targets.add(noExt.replace(/\/index$/, ""));
  }
  const related = [];
  for (const t of walkTests(root)) {
    if (changedTests.includes(t)) continue;
    const src = readFileSync(path.join(root, t), "utf8");
    for (const m of src.matchAll(SPEC)) {
      if (!m[1].startsWith(".")) continue;
      const resolved = path.posix.join(path.posix.dirname(t), m[1]).replace(/\.(js|mjs|ts)$/, "");
      if (targets.has(resolved)) { related.push(t); break; }
    }
  }
  const sorted = related.sort();
  // ponytail: cap 40 related test files; one level of import matching only, upgrade path = a real module graph, once it can run through test-lane
  if (sorted.length > cap) console.log(`related tests capped at ${cap} of ${sorted.length}`);
  return sorted.slice(0, cap);
}

function main() {
  const [base = "master", ...flags] = process.argv.slice(2);
  const changed = changedFiles(base);
  const changedTests = changed.filter((f) => /^tests\/.*\.test\.ts$/.test(f));
  const changedSrc = changed.filter((f) => /^src\/.*\.ts$/.test(f));
  console.log(`changed test files: server ${changedTests.length}`);

  let files = changedTests;
  if (flags.includes("--related")) {
    const related = findRelatedTests(process.cwd(), changedSrc, changedTests);
    console.log(`related test files (${related.length}):`);
    for (const f of related) console.log(f);
    files = [...new Set([...changedTests, ...related])];
  }
  if (files.length === 0) {
    console.log("no changed test files");
    process.exit(0);
  }
  console.log(`== server tests: node scripts/test-lane.mjs ${files.join(" ")}`);
  const r = spawnSync(process.execPath, ["scripts/test-lane.mjs", ...files], { stdio: "inherit", env: process.env });
  process.exit(r.status ?? 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
