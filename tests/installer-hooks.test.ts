import { expect, test } from "vitest";
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`../app/src-tauri/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the installer hooks pack our scripts as files, and no text that NSIS would cut", () => {
  const nsh = read("windows/hooks.nsh");
  expect([...nsh.matchAll(/!insertmacro VIBEOPS_RUN (\S+)/g)].map((m) => m[1])).toEqual(["stop-server.ps1", "keepalive-setup.ps1", "keepalive-remove.ps1"]);
  expect(nsh).toContain('File "${VIBEOPS_HOOKS}\\${SCRIPT}"');
  expect(nsh).not.toMatch(/EncodedCommand|powershell [^`]*-File /);
  // A name like O'Brien in the folder would end a quoted text.
  expect(nsh).not.toMatch(/'\$(LOCALAPPDATA|INSTDIR|PLUGINSDIR)/);
  // The NSIS that Tauri brings has NSIS_MAX_STRLEN=1024 (makensis -HDRINFO) and cuts a longer text without an error.
  expect(Math.max(...nsh.split("\n").map((l) => l.length))).toBeLessThan(1000);
});

test("setup and uninstall keep the watchdog quiet before they stop a server", () => {
  const nsh = read("windows/hooks.nsh");
  const macro = (name: string) => nsh.split(`!macro ${name}\n`)[1]!.split("!macroend")[0]!;
  expect(macro("VIBEOPS_STOP")).toMatch(/FileOpen \$0 "\$LOCALAPPDATA\\VibeOps\\stopped-by-user" w[\s\S]*VIBEOPS_RUN stop-server\.ps1/);
  for (const hook of ["NSIS_HOOK_PREINSTALL", "NSIS_HOOK_PREUNINSTALL"]) expect(macro(hook)).toContain("!insertmacro VIBEOPS_STOP");
});

test("the stop step leaves a server alone while its app runs, and sees 64-bit programs", () => {
  const ps = read("windows/stop-server.ps1");
  expect(ps).toContain('$ours.Name -notcontains "VibeOps.exe"');
  expect(ps).toContain("Get-CimInstance Win32_Process");
  expect(ps.replace(/^#.*$/gm, "")).not.toContain("Get-Process");
});

test("every account of a computer has its own watchdog task", () => {
  for (const script of ["keepalive-setup.ps1", "keepalive-remove.ps1"]) expect(read(`windows/${script}`)).toContain('-TaskName "VibeOps $env:USERNAME"');
});

// Runs the watchdog's own script against stand-ins for what Windows gives it.
const watch = (now: { quit?: boolean; running?: number }) => {
  const script = read("windows/keepalive-setup.ps1").split("@'\n")[1]!.split("\n'@")[0]!;
  const started: unknown[][] = [], asked: string[] = [];
  const ActiveXObject = function (name: string) {
    return name === "WScript.Shell"
      ? { ExpandEnvironmentStrings: (s: string) => s.replace("%LOCALAPPDATA%", "C:\\Users\\O'Brien\\Local"), Run: (...how: unknown[]) => { started.push(how); } }
      : { FileExists: (path: string) => { asked.push(path); return Boolean(now.quit); } };
  };
  const GetObject = (name: string) => { asked.push(name); return { ExecQuery: () => ({ Count: now.running ?? 0 }) }; };
  new Function("ActiveXObject", "GetObject", "WScript", script)(ActiveXObject, GetObject, { Arguments: () => "C:\\Programs\\VibeOps.exe" });
  return { started, asked };
};

test("the watchdog starts a crashed app, but not after Quit and not while the app or an installer runs", () => {
  expect(watch({}).started).toEqual([['"C:\\Programs\\VibeOps.exe" --minimized', 0, false]]);
  expect(watch({ running: 1 }).started).toEqual([]);
  expect(watch({ quit: true }).started).toEqual([]);
  // The first is the file that Quit writes.
  expect(watch({}).asked).toEqual(["C:\\Users\\O'Brien\\Local\\VibeOps\\stopped-by-user", "winmgmts:\\\\.\\root\\cimv2"]);
  expect(read("src/lib.rs")).toContain('.join("stopped-by-user")');
});

test("the watchdog runs without VBScript, and also where an editor has taken over .js files", () => {
  const ps = read("windows/keepalive-setup.ps1");
  expect(ps).toContain("//E:JScript");
  expect(ps).not.toContain("CreateObject(");
  // The old task needs the old script until the new one is there.
  expect(ps.indexOf('"keepalive.vbs"')).toBeGreaterThan(ps.indexOf("Register-ScheduledTask"));
  expect(read("windows/keepalive-remove.ps1")).toContain('"keepalive.js", "keepalive.vbs"');
});

test("only one VibeOps at a time: the old one lets go before it starts the new one", () => {
  // start_again (lib.rs) runs in the callback for the end of the program. This library drops its lock before that callback
  // up to 2.4, and after it from 2.5 on: then the new one finds the old one, ends, and nobody is left. With a newer
  // version call tauri_plugin_single_instance::destroy(app) at the top of start_again, then change this line.
  expect(read("Cargo.lock")).toMatch(/name = "tauri-plugin-single-instance"\nversion = "2\.4\./);
});

test("the autostart is switched on once, and an uninstall forgets that", () => {
  const rust = read("src/lib.rs");
  expect(rust).toContain('once(&dir.join("autostart-set"), || app.autolaunch().enable().is_ok());');
  expect(rust).not.toContain("is_enabled()");
  const body = read("windows/hooks.nsh").split("!macro NSIS_HOOK_POSTUNINSTALL\n")[1]!.split("!macroend")[0]!;
  // An update keeps the startup entry, so it keeps this file too.
  const gone = body.split("${If} $UpdateMode <> 1\n")[1]!.split("${EndIf}")[0]!;
  expect(gone).toContain('Delete "$APPDATA\\${BUNDLEID}\\autostart-set"');
  // The autostart library writes there when the app runs as administrator, and Tauri's uninstaller does not look there.
  expect(gone).toContain('DeleteRegValue HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${PRODUCTNAME}"');
});
