import { expect, test } from "vitest";
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`../app/src-tauri/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the installer hooks carry the two watchdog scripts, and no text that NSIS would cut", () => {
  const nsh = read("windows/hooks.nsh");
  expect(nsh).toContain('File "/oname=$PLUGINSDIR\\keepalive-setup.ps1" "${VIBEOPS_HOOKS}\\keepalive-setup.ps1"');
  expect(nsh).toContain('-File "$PLUGINSDIR\\keepalive-setup.ps1" "$INSTDIR\\VibeOps.exe"');
  const blocks = [...nsh.matchAll(/-EncodedCommand ([A-Za-z0-9+/=]+)/g)]
    .map((m) => Buffer.from(m[1]!, "base64").toString("utf16le").replace(/\r\n/g, "\n"));
  expect(blocks).toEqual([read("windows/keepalive-remove.ps1")]);
  // The NSIS that Tauri brings has NSIS_MAX_STRLEN=1024 (makensis -HDRINFO) and cuts a longer text without an error.
  expect(Math.max(...nsh.split("\n").map((l) => l.length))).toBeLessThan(1000);
});

test("setup and uninstall keep the watchdog quiet before they end the app", () => {
  const nsh = read("windows/hooks.nsh");
  for (const hook of ["NSIS_HOOK_PREINSTALL", "NSIS_HOOK_PREUNINSTALL"]) {
    const body = nsh.split(`!macro ${hook}\n`)[1]!.split("!macroend")[0]!;
    expect(body).toMatch(/FileOpen \$0 "\$LOCALAPPDATA\\VibeOps\\stopped-by-user" w[\s\S]*Stop-Process/);
  }
});

test("the watchdog looks for the file that Quit writes", () => {
  expect(read("src/lib.rs")).toContain('.join("stopped-by-user")');
  expect(read("windows/keepalive-setup.ps1")).toContain("\\VibeOps\\stopped-by-user");
  // With one backslash GetObject fails and the watchdog ends before it starts anything.
  expect(read("windows/keepalive-setup.ps1")).toContain("winmgmts:\\\\.\\root\\cimv2");
});
