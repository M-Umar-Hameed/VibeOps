import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { pathToFileURL } from "node:url";

// Relative import specifiers in `from "x"`, `import("x")`, `vi.mock("x")`, `require("x")`.
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bvi\.mock\(\s*|\brequire\(\s*)["']([^"']+)["']/g;

function walkTests(root, rel = "tests") {
  if (!existsSync(join(root, rel))) return [];
  const out = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const p = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...walkTests(root, p));
    else if (e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

// Plain import-path matching, one level deep: a test is related when one of its relative
// specifiers resolves to a changed src/**/*.ts (extension dropped), or to the directory of a
// changed src/**/index.ts.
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
    const src = readFileSync(join(root, t), "utf8");
    for (const m of src.matchAll(SPEC)) {
      if (!m[1].startsWith(".")) continue;
      const resolved = path.posix.join(path.posix.dirname(t), m[1]).replace(/\.(js|mjs|ts)$/, "");
      if (targets.has(resolved)) { related.push(t); break; }
    }
  }
  const sorted = related.sort();
  // ponytail: cap 40 related test files; one level of import matching only, upgrade path = a real module graph once it can run through test-lane
  if (sorted.length > cap) console.log(`related tests capped at ${cap} of ${sorted.length}`);
  return sorted.slice(0, cap);
}

// ponytail: fixed number, right for 12 cores and one check at a time; derive it from the core count if checks overlap often
const LANES = 6;
const SLOW = "tests/forge-runs.test.ts"; // takes about 17 minutes alone, so every lane runs a share of it (FORGE_RUNS_SHARD)

// shardable: false for a sandbox whose copy of the slow file does not know FORGE_RUNS_SHARD yet.
export function splitLanes(files, shardable, max = LANES) {
  const slow = shardable && files.includes(SLOW);
  const rest = files.filter((f) => !slow || f !== SLOW);
  const n = slow ? max : Math.min(max, rest.length);
  return Array.from({ length: n }, (_, i) => [...(slow ? [SLOW] : []), ...rest.filter((_, j) => j % n === i)]);
}

export function failedFiles(out) {
  const plain = out.replace(/\x1b\[[0-9;]*m/g, "");
  return [...new Set([...plain.matchAll(/^\s*FAIL\s+(?:\|\w+\|\s+)?(tests\/\S+\.test\.ts)/gm)].map((m) => m[1]))];
}

// test-lane.mjs gives each lane its own home and embedded database.
function runLane(files, i, n, env) {
  return new Promise((resolve) => {
    const child = spawn("node", ["scripts/test-lane.mjs", ...files], {
      env: { ...env, FORGE_RUNS_SHARD: `${i + 1}/${n}` },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("error", (e) => { out += String(e); });
    child.on("close", (code) => {
      const ok = code === 0;
      resolve({ ok, files: failedFiles(out), text: `\n== server tests, lane ${i + 1} of ${n}: ${ok ? "passed" : `FAILED (exit ${code})`}\n${ok ? out.trimEnd().split("\n").slice(-5).join("\n") : out}` });
    });
  });
}

async function main() {
  // Forge check for the VibeOps repo: runs the test files a ticket changed (server tests in tests/
  // with the root vitest config, GUI tests in app/ with app's own config), plus the server tests
  // that import a changed src file when --related is passed (capped so it stays under Forge's 300s check limit).
  // Usage (from the sandbox root): node <this file> [baseRef] [--related]
  const tmpHome = mkdtempSync(join(tmpdir(), "vibeops-test-home-"));

  const base = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "master";
  const related = process.argv.includes("--related");
  const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
  let mergeBase;
  try { mergeBase = sh("git", ["merge-base", "HEAD", base]); } catch { mergeBase = sh("git", ["rev-parse", "HEAD~1"]); }
  const changed = [...new Set(sh("git", ["diff", "--name-only", "--diff-filter=AMR", `${mergeBase}..HEAD`]).split(/\r?\n/)
    .concat(sh("git", ["diff", "--name-only", "--diff-filter=AMR"]).split(/\r?\n/))
    .concat(sh("git", ["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/))
    .filter(Boolean))];
  const server = changed.filter((f) => /^tests\/.*\.test\.ts$/.test(f));
  const gui = changed.filter((f) => /^app\/src\/.*\.test\.tsx?$/.test(f)).map((f) => f.slice("app/".length));
  console.log(`changed test files: server ${server.length}, app ${gui.length}`);
  let failed = false;
  // safecrlf off: hundreds of git line-ending warnings pushed the test results out of the tail that Forge keeps.
  const env = { ...process.env, VIBEOPS_HOME: tmpHome, VIBEOPS_TEST_EMBEDDED: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.safecrlf", GIT_CONFIG_VALUE_0: "false" };
  delete env.DATABASE_URL;
  const run = (label, cmd, args, cwd) => {
    console.log(`\n== ${label}: ${cmd} ${args.join(" ")}`);
    const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: true, env });
    if (r.status !== 0) failed = true;
  };
  const sources = changed.filter((f) => /^src\/.*\.ts$/.test(f));
  const relatedFiles = related ? findRelatedTests(".", sources, server) : [];
  if (related) {
    console.log(`related test files (${relatedFiles.length}):`);
    for (const f of relatedFiles) console.log(f);
  }
  const serverFiles = [...new Set([...server, ...relatedFiles])];
  if (serverFiles.length) {
    if (existsSync("scripts/test-lane.mjs")) {
      const lanes = splitLanes(serverFiles, existsSync(SLOW) && readFileSync(SLOW, "utf8").includes("FORGE_RUNS_SHARD"));
      const results = await Promise.all(lanes.map((files, i) => runLane(files, i, lanes.length, env)));
      // Six lanes on a busy machine push some tests over their time limits. The failed files get one more
      // run, alone; a real fault fails again.
      for (const [i, l] of results.entries()) {
        if (l.ok || !l.files.length) continue;
        const again = await runLane(l.files, i, lanes.length, env);
        results[i] = { ok: again.ok, text: `\n== failed in the first run, run again alone: ${l.files.join(", ")}${again.text}` };
      }
      // Failed lanes last: Forge keeps only the end of the output.
      for (const l of results.sort((a, b) => Number(b.ok) - Number(a.ok))) console.log(l.text);
      if (results.some((l) => !l.ok)) failed = true;
    } else {
      run("server tests", "npx", ["vitest", "run", "--no-file-parallelism", ...serverFiles], ".");
    }
  }
  if (gui.length) run("app tests", "npx", ["vitest", "run", ...gui], "app");
  if (!serverFiles.length && !gui.length) console.log("no changed test files");
  try { rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
