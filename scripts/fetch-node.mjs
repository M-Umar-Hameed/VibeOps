import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";

const VERSION = "22.14.0";
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const target = arg("--target", "win-x64");
const outRoot = arg("--out", "app/src-tauri/resources/node");
const outDir = join(outRoot, target);
const ext = target.startsWith("win") ? ".exe" : "";
const unpacked = join(outDir, `node${ext}`);
// Its own name: `taskkill /IM node.exe` of another project must not end the server.
const binPath = join(outDir, `vibeops-server${ext}`);

function rename() {
  if (existsSync(binPath)) rmSync(unpacked, { force: true });
  else renameSync(unpacked, binPath);
  console.log(`ready: ${binPath}`);
}

if (existsSync(binPath) || existsSync(unpacked)) { rename(); process.exit(0); }
mkdirSync(outDir, { recursive: true });

const base = `https://nodejs.org/dist/v${VERSION}`;
const name = `node-v${VERSION}-${target}`;
const url = target.startsWith("win") ? `${base}/${name}.zip` : `${base}/${name}.tar.xz`;
const archive = join(outDir, target.startsWith("win") ? "node.zip" : "node.tar.xz");

console.log(`downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`download failed: ${res.status}`);
await pipeline(res.body, createWriteStream(archive));

// Supply-chain integrity: verify the archive against Node's published checksums
// before anything from it ships inside the installer.
const shaRes = await fetch(`${base}/SHASUMS256.txt`);
if (!shaRes.ok) throw new Error(`checksum manifest download failed: ${shaRes.status}`);
const manifest = await shaRes.text();
const fileName = url.split("/").pop();
const entry = manifest.split("\n").find((l) => l.trim().endsWith(fileName));
if (!entry) throw new Error(`no checksum entry for ${fileName}`);
const expected = entry.trim().split(/\s+/)[0];
const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
if (actual !== expected) {
  rmSync(archive, { force: true });
  throw new Error(`checksum mismatch for ${fileName}: expected ${expected}, got ${actual}`);
}
console.log(`checksum verified: ${fileName}`);

if (target.startsWith("win")) {
  // ponytail: `unzip` (Git for Windows / MSYS) — this machine's GNU tar can't read zip.
  // npm runs scripts under cmd where unzip is not on PATH; Windows' own bsdtar reads zip.
  try {
    execSync(`unzip -j "${archive}" "${name}/node.exe" -d "${outDir}"`, { stdio: "inherit" });
  } catch {
    const bsdtar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execSync(`"${bsdtar}" -xf "${archive}" -C "${outDir}" --strip-components=1 "${name}/node.exe"`, { stdio: "inherit" });
  }
} else {
  try {
    execSync(`tar -xJf node.tar.xz ${name}/bin/node`, { stdio: "inherit", cwd: outDir });
  } catch {
    console.log("tar -xJf failed, trying WSL fallback");
    execSync(`wsl -e tar -xJf node.tar.xz ${name}/bin/node`, { stdio: "inherit", cwd: outDir });
  }
  renameSync(join(outDir, name, "bin", "node"), unpacked);
  try { chmodSync(unpacked, 0o755); } catch {}
}
rmSync(join(outDir, name), { recursive: true, force: true });
rmSync(archive, { force: true });
rename();
