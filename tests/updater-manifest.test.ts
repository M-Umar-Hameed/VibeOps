import { expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("every package of a release has its own address in the update file", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-manifest-"));
  try {
    const packages = {
      "darwin-aarch64": "VibeOps.app.tar.gz",
      "windows-x86_64": "VibeOps_1.2.3_x64-setup.exe",
      "linux-x86_64": "VibeOps_1.2.3_amd64.AppImage",
      "linux-x86_64-deb": "VibeOps_1.2.3_amd64.deb",
    };
    for (const file of Object.values(packages)) writeFileSync(join(dir, `${file}.sig`), `signature of ${file}\n`);
    const out = join(dir, "latest.json");
    execFileSync(process.execPath, ["scripts/updater-manifest.mjs", "--dir", dir, "--version", "1.2.3", "--repo", "a/b", "--out", out], { windowsHide: true });
    const manifest = JSON.parse(readFileSync(out, "utf8"));
    expect(manifest.version).toBe("1.2.3");
    expect(manifest.platforms).toEqual(Object.fromEntries(Object.entries(packages).map(([key, file]) => [key, {
      signature: `signature of ${file}`,
      url: `https://github.com/a/b/releases/download/v1.2.3/${file}`,
    }])));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
