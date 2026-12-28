import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, rmSync, readFileSync, mkdtempSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, execSync } from "node:child_process";
import { stripDeadWeight } from "./prune-platform.mjs";

const outDir = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : "dist-server";

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// ponytail: cjs format errors on the server graph's top-level await (not just
// import.meta, which esbuild shims fine) -- esm output + createRequire banner
// for the external pglite require is the documented fallback (see brief).
await build({
  entryPoints: ["src/api/server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: join(outDir, "server.mjs"),
  // claude-agent-sdk spawns its own cli.js and resolves it relative to its
  // package dir, so it must stay on disk rather than be inlined.
  external: ["@electric-sql/pglite", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"],
  // Aliased: esbuild cannot see banner text, so a bundled module importing createRequire would redeclare it.
  banner: { js: "import { createRequire as __bannerCreateRequire } from 'node:module'; const require = __bannerCreateRequire(import.meta.url);" },
  logLevel: "info",
});

await build({
  entryPoints: ["src/relay/firewall-hook.ts"], bundle: true, platform: "node", format: "esm", target: "node20",
  outfile: join(outDir, "firewall-hook.mjs"), logLevel: "info",
});

await build({
  entryPoints: ["src/relay/agy-firewall-hook.ts"], bundle: true, platform: "node", format: "esm", target: "node20",
  outfile: join(outDir, "agy-firewall-hook.mjs"), logLevel: "info",
});

// The local embedding model runs in a process of its own (src/knowledge/nano.ts).
await build({
  entryPoints: ["src/knowledge/nano-worker.ts"], bundle: true, platform: "node", format: "esm", target: "node20",
  outfile: join(outDir, "nano-worker.mjs"), external: ["@huggingface/transformers"], logLevel: "info",
});

cpSync("node_modules/@electric-sql/pglite", join(outDir, "node_modules", "@electric-sql", "pglite"), { recursive: true });
cpSync("node_modules/@anthropic-ai/claude-agent-sdk", join(outDir, "node_modules", "@anthropic-ai", "claude-agent-sdk"), { recursive: true });
// The local-lane check shells out to tsc; resolved via createRequire(server.mjs).
for (const f of ["package.json", "bin", "lib"]) cpSync(join("node_modules/typescript", f), join(outDir, "node_modules", "typescript", f), { recursive: true });
cpSync("drizzle", join(outDir, "drizzle"), { recursive: true });
cpSync("prompts", join(outDir, "prompts"), { recursive: true });

// node-target -> npm platform-override flags. Matches prune-platform.mjs KEEP and
// the release matrix node-target vocabulary. Default target is the host so
// `build:sidecar:server` and the payload smoke test resolve the running platform.
const NPM_FLAGS = {
  "win-x64": "--os=win32 --cpu=x64",
  "linux-x64": "--os=linux --cpu=x64 --libc=glibc",
  "darwin-arm64": "--os=darwin --cpu=arm64",
};
const hostTarget = `${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
const target = process.argv.includes("--target")
  ? process.argv[process.argv.indexOf("--target") + 1]
  : hostTarget;
const npmFlags = NPM_FLAGS[target];
if (!npmFlags) throw new Error(`build-server: unknown --target ${target} (expected ${Object.keys(NPM_FLAGS).join(", ")})`);

// Single-target native install: npm resolves only this leg's optionalDependencies
// (@img/sharp-*), so the payload carries one platform's sharp tree instead of the
// old win+linux merge. onnxruntime-node and the agent-sdk ripgrep vendor bundle
// every platform inside one package (not optional deps), so prune-platform.mjs
// still strips their foreign binaries in CI.
const tfVersion = JSON.parse(readFileSync("package.json", "utf-8")).dependencies["@huggingface/transformers"];
const tfPrefix = mkdtempSync(join(tmpdir(), "vibeops-tf-"));
try {
  execSync(`npm install --prefix "${tfPrefix}" --no-save --omit=dev ${npmFlags} @huggingface/transformers@${tfVersion}`, { stdio: "inherit" });
  cpSync(join(tfPrefix, "node_modules"), join(outDir, "node_modules"), { recursive: true });
} finally {
  rmSync(tfPrefix, { recursive: true, force: true });
}

// npm writes node_modules/.bin as SYMLINKS on POSIX (real .cmd shims on Windows).
// Copying them out of the temp prefix leaves the links pointing at paths that no
// longer resolve, and tauri.conf.json globs resources/server/**/* — so the bundler
// walks a dangling link and fails with "resource path ... doesn't exist". First
// seen on the macOS build (semver). The sidecar require()s packages and never
// execs these bins, so the whole directory is dead weight in the payload.
rmSync(join(outDir, "node_modules", ".bin"), { recursive: true, force: true });

// onnxruntime's GPU provider libs (CUDA/TensorRT) reference libcublas.so.12,
// which linuxdeploy tries to resolve on a runner with no CUDA - that single
// unresolvable dependency is what killed every AppImage build. The sidecar
// only ever uses the CPU provider (inside libonnxruntime itself), so the GPU
// providers are dead weight on every platform.
const onnxBin = join(outDir, "node_modules", "onnxruntime-node", "bin");
try {
  for (const entry of readdirSync(onnxBin, { recursive: true })) {
    const name = String(entry);
    if (/libonnxruntime_providers_(cuda|tensorrt)/.test(name)) {
      rmSync(join(onnxBin, name), { force: true });
      console.log(`stripped GPU provider: ${name}`);
    }
  }
} catch { /* package layout changed; the AppImage step will say so */ }

// onnxruntime needs C++ files of Microsoft that a new Windows does not have: without them the search model does not load
// there, and only exact words are found. Visual Studio brings them for this use, and Rust on Windows needs it anyway.
if (target === "win-x64" && process.platform === "win32") {
  const vswhere = join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const version = (file) => file.split("\\MSVC\\")[1];
  const newest = execFileSync(vswhere, ["-products", "*", "-find", "VC\\Redist\\MSVC\\*\\x64\\Microsoft.VC*.CRT\\vcruntime140.dll"], { encoding: "utf8" })
    .split(/\r?\n/).filter(Boolean).sort((a, b) => version(a).localeCompare(version(b), "en", { numeric: true })).at(-1);
  if (!newest) throw new Error("build-server: Visual Studio has no C++ redistributable files (VC\\Redist)");
  for (const name of ["msvcp140", "msvcp140_1", "msvcp140_atomic_wait", "vcruntime140", "vcruntime140_1"]) {
    copyFileSync(join(dirname(newest), `${name}.dll`), join(onnxBin, "napi-v6", "win32", "x64", `${name}.dll`));
  }
  console.log(`added the C++ files ${version(newest).split("\\")[0]}`);
}
 
stripDeadWeight(outDir);

console.log(`payload ready: ${outDir}`);
