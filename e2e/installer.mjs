// Installer test: node e2e/installer.mjs <folder with the new package> [<folder with the version before, Windows only>]
// It installs VibeOps for real, crashes it and removes it again, so it runs only on GitHub's throwaway machines
// (.github/workflows/installer-test.yml). Windows: the version before, then the new one the way the updater does it.
// macOS and Linux: the package is installed and the window opens. Pictures go to ./shots.
// node e2e/installer.mjs update <folder with the packages of a release> <folder with a window program for this test>
// The update out of the running program (app/src/lib/updater.ts, .github/workflows/update-test.yml): the release is
// installed, its window program is replaced by one that asks this test for updates, somebody presses "Yes", and
// afterwards the release has to run with all its data.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("this installs, crashes and removes VibeOps on this computer; it is for throwaway machines only");
const updating = process.argv[2] === "update";
const [newDir, oldDir] = process.argv.slice(updating ? 3 : 2);
const PORT = 41787;
const PORT_BEFORE_0_3 = 8787;
const home = join(homedir(), ".vibeops");
mkdirSync("shots", { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const find = (dir, end) => {
  const name = readdirSync(dir, { recursive: true }).map(String).find((n) => n.endsWith(end) && !n.includes(".app"));
  if (!name) throw new Error(`no *${end} in ${dir}`);
  return resolve(dir, name);
};
const versionOf = (file) => basename(file).match(/_(\d+\.\d+\.\d+)_/)[1];
const run = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 300_000, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};
const must = (cmd, args, opts) => {
  const r = run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} ended with ${r.code}: ${r.out.slice(-600)}`);
  return r.out;
};
let count = 0;
const check = (text, good, detail = "") => {
  if (!good) throw new Error(`${text}${detail && `: ${detail}`}`);
  console.log(`ok   ${++count}. ${text}`);
};

const call = async (port, method, path, body) => {
  const { apiKey } = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8"));
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
};
// A new connection each time: a kept one that ended while a PowerShell call held this test up looks like a server that is off.
const serves = (port) => fetch(`http://127.0.0.1:${port}/projects`, { headers: { connection: "close" } }).then((r) => r.status === 401, () => false);
const up = async (what, seconds, ports = [PORT]) => {
  const started = Date.now();
  while (Date.now() - started < seconds * 1000) {
    for (const port of ports) {
      if (await serves(port) && (await call(port, "GET", "/system/status").catch(() => null))?.db === "ok") {
        console.log(`     ${what}: answers after ${((Date.now() - started) / 1000).toFixed(0)} s`);
        return port;
      }
    }
    await sleep(500);
  }
  throw new Error(`${what}: no answer within ${seconds} s`);
};
const until = async (what, seconds, test) => {
  for (let i = 0; i < seconds * 2; i++) { if (await test()) return; await sleep(500); }
  throw new Error(`${what}: not within ${seconds} s`);
};

const fill = async (port) => {
  const project = await call(port, "POST", "/projects", { name: "Shop", key: "shop" });
  for (let i = 0; i < 5; i++) await call(port, "POST", "/tickets", { projectId: project.id, title: `Ticket ${i}`, body: "An invoice" });
  await call(port, "POST", "/notes", { title: "Zebra", body: "The zebra rule for invoices", scope: "global" });
};
const holds = async () => {
  const [projects, tickets, notes] = await Promise.all(["/projects", "/tickets?limit=50", "/notes?limit=50"].map((p) => call(PORT, "GET", p)));
  return projects.some((p) => p.key === "shop") && tickets.filter((t) => t.title.startsWith("Ticket ")).length === 5 && notes.some((n) => n.title === "Zebra");
};

const ps = (script) => run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]).out;

async function windows() {
  const app = join(process.env.LOCALAPPDATA, "VibeOps");
  const exe = join(app, "VibeOps.exe");
  const start = (...args) => spawn(exe, args, { detached: true, stdio: "ignore" }).unref();
  const kill = (...names) => ps(`Get-Process -Name ${names.join(",")} -ErrorAction SilentlyContinue | Stop-Process -Force`);
  // What Windows sends to the windows of a program when the person signs out.
  const signOut = (id) => ps(`Add-Type -Namespace Win -Name Msg -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string type, string title); [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int id); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l);'; $h = [IntPtr]::Zero; while (($h = [Win.Msg]::FindWindowEx([IntPtr]::Zero, $h, 'Tao Thread Event Target', [NullString]::Value)) -ne [IntPtr]::Zero) { $of = 0; [void][Win.Msg]::GetWindowThreadProcessId($h, [ref]$of); if ($of -eq ${id}) { [Win.Msg]::PostMessage($h, 0x16, [IntPtr]1, [IntPtr]::Zero) } }`);
  // The startup entry is one for the whole computer when the program runs as administrator, as it does on GitHub's machines.
  // Windows marks an entry that a person switched off with a 3. A new computer does not have the folder of the marks yet.
  const ENTRY = `$at = 'HKCU:', 'HKLM:' | ForEach-Object { "$_\\Software\\Microsoft\\Windows\\CurrentVersion" } | Where-Object { (Get-ItemProperty "$_\\Run" -ErrorAction SilentlyContinue).VibeOps } | Select-Object -First 1; $marks = "$at\\Explorer\\StartupApproved\\Run"`;
  const startup = () => ps(`${ENTRY}; $mark = (Get-ItemProperty $marks -ErrorAction SilentlyContinue).VibeOps; if (-not $at) { 'no entry' } elseif ($mark -and $mark[0] -eq 3) { 'off' } else { 'on' }`);
  const setup = find(newDir, "-setup.exe");

  if (oldDir) {
    const before = find(oldDir, "-setup.exe");
    run(before, ["/S"]);
    check(`version ${versionOf(before)} installs`, existsSync(exe));
    start("--minimized");
    const port = await up("the version before", 240, [PORT, PORT_BEFORE_0_3]);
    await fill(port);
    // As app/src/lib/updater.ts does it, then as the updater calls the installer.
    await call(port, "POST", "/system/shutdown").catch(() => {});
    await until("the server before ends", 60, async () => !(await serves(port)));
    run(setup, ["/P", "/R", "/UPDATE"]);
    await up("after the update", 240);
    check("the update keeps project, tickets and notes", await holds());
    if (port !== PORT) check("connected agents still reach the old address", await serves(port));
    check("the server program of the version before is gone", !existsSync(join(app, "resources", "node", "win-x64", "node.exe")));
  } else {
    run(setup, ["/S"]);
    start("--minimized");
    await up("first start", 240);
    await fill(PORT);
  }
  const installed = ps(`(Get-Item '${exe}').VersionInfo.FileVersion`);
  check(`version ${versionOf(setup)} is installed`, installed === versionOf(setup), installed);
  // GitHub's machines have these files in Windows itself, a new computer does not.
  check("the search model brings the C++ files it needs", existsSync(join(app, "resources", "server", "node_modules", "onnxruntime-node", "bin", "napi-v6", "win32", "x64", "vcruntime140.dll")));
  // The server starts helpers of its own under the same name.
  const running = ps("$p = Get-CimInstance Win32_Process; \"$(@($p | Where-Object Name -eq 'VibeOps.exe').Count) $(@($p | Where-Object { $_.Name -eq 'vibeops-server.exe' -and $_.CommandLine -match 'server\\.mjs' }).Count)\"");
  check("one window program and one server run", running === "1 1", running);
  check("the watchdog is registered", ps("@(Get-ScheduledTask -TaskName \"VibeOps $env:USERNAME\" -ErrorAction SilentlyContinue).Count") === "1");

  kill("vibeops-server");
  await until("the killed server is gone", 20, async () => !(await serves(PORT)));
  await up("after a crash of the server", 90);
  check("a crashed server starts again by itself, nothing is lost", await holds());

  kill("VibeOps", "vibeops-server");
  await up("after a crash of the whole program", 180);
  check("the watchdog starts a crashed program again", await holds());
  check("it runs with normal priority", ps("(Get-Process VibeOps).PriorityClass") === "Normal");

  start("--minimized");
  await sleep(5_000);
  check("a second start by the autostart opens no window", !ps("(Get-Process VibeOps).MainWindowTitle").includes("VibeOps"));

  start();
  await until("the window shows", 60, () => ps("(Get-Process VibeOps).MainWindowTitle").includes("VibeOps"));
  await sleep(10_000);
  ps("Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $p = New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($p).CopyFromScreen(0,0,0,0,$p.Size); $p.Save((Join-Path (Get-Location) 'shots\\windows.png'))");
  check("the window opens", true);

  signOut(ps("(Get-Process VibeOps).Id"));
  await until("the program ends at a sign-out", 60, () => ps("@(Get-Process VibeOps -ErrorAction SilentlyContinue).Count") === "0");
  await sleep(75_000);
  check("after a sign-out the watchdog leaves the start to the autostart", !(await serves(PORT)));
  check("VibeOps starts with the computer", startup() === "on", startup());
  ps(`${ENTRY}; if (-not (Test-Path $marks)) { New-Item -Force $marks | Out-Null }; Set-ItemProperty $marks VibeOps ([byte[]](3,0,0,0,1,1,1,1,1,1,1,1))`);
  start("--minimized");
  await up("after the next sign-in", 120);
  check("not any more once a person switched that off", startup() === "off", startup());

  run(join(app, "uninstall.exe"), ["/S"]);
  await until("the program is removed", 90, () => !existsSync(exe));
  check("removing the program ends the server", !(await serves(PORT)));
  // The last thing the uninstaller does; it goes on in the background.
  await until("the watchdog goes with it", 90, () => ps("@(Get-ScheduledTask -TaskName \"VibeOps $env:USERNAME\" -ErrorAction SilentlyContinue).Count") === "0");
  check("the watchdog goes with it", true);
  check("the startup entry too", startup() === "no entry", startup());
  check("removing the program keeps the data", existsSync(join(home, "data", "PG_VERSION")));
  run(setup, ["/S"]);
  start("--minimized");
  await up("after installing again", 180);
  check("installed again, it finds everything", await holds());
  check("and starts with the computer again", startup() === "on", startup());
}

async function mac() {
  const app = "/Applications/VibeOps.app";
  const dmg = find(newDir, ".dmg");
  must("hdiutil", ["attach", "-nobrowse", "-mountpoint", "/tmp/vibeops-dmg", dmg]);
  must("cp", ["-R", "/tmp/vibeops-dmg/VibeOps.app", "/Applications/"]);
  must("hdiutil", ["detach", "/tmp/vibeops-dmg"]);
  const installed = must("defaults", ["read", `${app}/Contents/Info`, "CFBundleShortVersionString"]);
  check(`version ${versionOf(dmg)} is installed`, installed === versionOf(dmg), installed);
  must("open", [app]);
  await up("first start", 240);
  check("the window program and its server run", true);
  await fill(PORT);
  await sleep(10_000);
  run("screencapture", ["-x", "shots/macos.png"]);
  must("pkill", ["-9", "-f", "vibeops-server"]);
  await until("the killed server is gone", 20, async () => !(await serves(PORT)));
  await up("after a crash of the server", 90);
  check("a crashed server starts again by itself, nothing is lost", await holds());
  must("pkill", ["-TERM", "-x", "VibeOps"]);
  await until("the server ends with the window program", 60, async () => !(await serves(PORT)));
  check("the server ends with the window program", true);
  must("open", [app]);
  await up("second start", 120);
  check("opened again, it finds everything", await holds());
}

async function linux() {
  const deb = find(newDir, ".deb");
  must("sudo", ["apt-get", "update", "-q"], { stdio: ["ignore", "ignore", "inherit"] });
  must("sudo", ["apt-get", "install", "-y", deb, "xvfb", "dbus-x11", "x11-utils", "imagemagick"], { stdio: ["ignore", "ignore", "inherit"] });
  const env = { ...process.env, DISPLAY: ":99" };
  spawn("Xvfb", [":99", "-screen", "0", "1280x900x24"], { detached: true, stdio: "ignore" }).unref();
  await sleep(2_000);
  const log = openSync("shots/linux-window.log", "a");
  const open = (cmd, args = []) => spawn("dbus-run-session", ["--", cmd, ...args], { detached: true, stdio: ["ignore", log, log], env }).unref();
  const window = () => run("xwininfo", ["-root", "-tree"], { env }).out.includes('"VibeOps"');
  const shot = (name) => run("import", ["-window", "root", `shots/${name}.png`], { env });

  open("VibeOps");
  await up("first start", 240);
  await until("the window shows", 60, window);
  check("the package installs and its window opens", true);
  await fill(PORT);
  await sleep(10_000);
  shot("linux-deb");
  must("pkill", ["-9", "-f", "vibeops-server"]);
  await until("the killed server is gone", 20, async () => !(await serves(PORT)));
  await up("after a crash of the server", 90);
  check("a crashed server starts again by itself, nothing is lost", await holds());
  must("pkill", ["-TERM", "-x", "VibeOps"]);
  await until("the server ends with the window program", 60, async () => !(await serves(PORT)));
  check("the server ends with the window program", true);

  const image = find(newDir, ".AppImage");
  must("chmod", ["+x", image]);
  open(image, ["--appimage-extract-and-run"]);
  await up("the AppImage", 240);
  await until("its window shows", 60, window);
  await sleep(10_000);
  shot("linux-appimage");
  check("the AppImage opens too and finds everything", await holds());
}

// Offers packages as an update. In the middle of each download it notes whether the server of VibeOps still answers.
const offer = (version, packages) => {
  const seen = {};
  const files = Object.values(packages);
  const address = (file) => `http://127.0.0.1:8798/${basename(file)}`;
  createServer(async (request, answer) => {
    if (request.url === "/latest.json") {
      const platforms = Object.fromEntries(Object.entries(packages).map(([key, file]) => [key, { url: address(file), signature: readFileSync(`${file}.sig`, "utf8").trim() }]));
      answer.setHeader("content-type", "application/json");
      return answer.end(JSON.stringify({ version, pub_date: new Date().toISOString(), platforms }));
    }
    const file = files.find((f) => address(f).endsWith(request.url));
    if (!file) { answer.statusCode = 404; return answer.end(); }
    const body = readFileSync(file);
    answer.setHeader("content-length", body.length);
    answer.write(body.subarray(0, body.length >> 1));
    seen[basename(file)] = await serves(PORT);
    answer.end(body.subarray(body.length >> 1));
  }).listen(8798, "127.0.0.1");
  return seen;
};
const same = (a, b) => readFileSync(a).equals(readFileSync(b));
// From "Yes" to the release that runs. `processes`: the numbers of the window programs that run.
const pressAndWait = async (press, processes) => {
  const before = processes();
  await until("the question is answered", 90, press);
  await until("the server ends for the update", 180, async () => !(await serves(PORT)));
  await up("the release after the update", 240);
  // At the end of a program that macOS started at the sign-in, it ends everything that belongs to it.
  await sleep(20_000);
  const after = processes();
  check("one window program runs, and it is a new one", after.length === 1 && !before.includes(after[0]), `${before} | ${after}`);
  check("its server answers, and everything is there", await holds());
};

async function updateWindows() {
  const app = join(process.env.LOCALAPPDATA, "VibeOps"), exe = join(app, "VibeOps.exe"), setup = find(newDir, "-setup.exe");
  const start = () => spawn(exe, ["--minimized"], { detached: true, stdio: "ignore" }).unref();
  run(setup, ["/S"]);
  start();
  await up("the release", 240);
  await fill(PORT);
  await call(PORT, "POST", "/system/shutdown").catch(() => {});
  await until("the server ends", 60, async () => !(await serves(PORT)));
  writeFileSync(join(app, "stopped-by-user"), ""); // or the watchdog starts it again
  ps("Get-Process VibeOps | Stop-Process -Force; Start-Sleep 1");
  copyFileSync(find(oldDir, ".exe"), exe);
  const seen = offer(versionOf(setup), { "windows-x86_64": setup });
  start();
  await up("the program that asks for updates", 120);
  // 0x466 presses a button of a Windows task dialog, 6 is "Yes".
  await pressAndWait(() => ps(`Add-Type -Namespace Win -Name Ask -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string type, string title); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l);'; $h = [Win.Ask]::FindWindowEx([IntPtr]::Zero, [IntPtr]::Zero, '#32770', 'VibeOps update'); if ($h -ne [IntPtr]::Zero) { [Win.Ask]::PostMessage($h, 0x466, [IntPtr]6, [IntPtr]::Zero) }`) === "True",
    () => ps("(Get-Process VibeOps -ErrorAction SilentlyContinue).Id").split(/\s+/).filter(Boolean));
  check("the server answered during the download", seen[basename(setup)]);
  check("the program is the one of the release", ps(`(Get-Item '${exe}').VersionInfo.FileVersion`) === versionOf(setup));
}

async function updateMac() {
  const app = "/Applications/VibeOps.app", exe = `${app}/Contents/MacOS/VibeOps`, dmg = find(newDir, ".dmg"), packed = resolve(newDir, "VibeOps.app.tar.gz"), test = find(oldDir, "VibeOps");
  must("hdiutil", ["attach", "-nobrowse", "-mountpoint", "/tmp/vibeops-dmg", dmg]);
  must("cp", ["-R", "/tmp/vibeops-dmg/VibeOps.app", "/Applications/"]);
  must("hdiutil", ["detach", "/tmp/vibeops-dmg"]);
  must("open", [app]);
  await up("the release", 240);
  await fill(PORT);
  must("pkill", ["-TERM", "-x", "VibeOps"]);
  await until("the server ends", 60, async () => !(await serves(PORT)));
  must("rm", [exe]); // macOS remembers the signature of a program file, so a new one takes its place
  must("cp", [test, exe]);
  const seen = offer(versionOf(dmg), { "darwin-aarch64": packed });
  // As at the sign-in: the entry was made by the first start.
  must("launchctl", ["bootstrap", `gui/${process.getuid()}`, join(homedir(), "Library/LaunchAgents/VibeOps.plist")]);
  await up("the program that asks for updates", 120);
  const numbers = () => run("pgrep", ["-x", "VibeOps"]).out.split("\n").filter(Boolean);
  let tries = 0;
  const press = () => {
    // Started at the sign-in, the window is hidden. A question that does not show then is a fault; go on and see the rest.
    if (++tries === 40) run("open", [app]);
    const [id] = numbers();
    run("screencapture", ["-x", "shots/macos-question.png"]);
    const said = run("osascript", ["-e", `tell application "System Events" to tell (first process whose unix id is ${id})
      repeat with w in windows
        repeat with place in {w} & sheets of w
          if exists button "Yes" of place then
            click button "Yes" of place
            return "pressed"
          end if
        end repeat
      end repeat
      return "no question, windows: " & (count of windows)
    end tell`]).out;
    if (tries % 10 === 1) console.log(`     try ${tries}: ${said}`);
    return said.endsWith("pressed");
  };
  await pressAndWait(press, numbers);
  run("screencapture", ["-x", "shots/macos-after.png"]);
  check("the server answered during the download", seen[basename(packed)]);
  check("the program is the one of the release", !same(exe, test));
  check("the question shows although the window is hidden", tries < 40, `only after ${tries} tries and with the window open`);
}

async function updateLinux() {
  const deb = find(newDir, ".deb"), image = find(newDir, ".AppImage"), exe = "/usr/bin/VibeOps", test = "/tmp/test-program", own = "/tmp/VibeOps.AppImage";
  must("sudo", ["apt-get", "update", "-q"], { stdio: ["ignore", "ignore", "inherit"] });
  must("sudo", ["apt-get", "install", "-y", deb, "xvfb", "dbus-x11", "x11-utils", "imagemagick", "xdotool", "libfuse2"], { stdio: ["ignore", "ignore", "inherit"] });
  spawn("Xvfb", [":99", "-screen", "0", "1280x900x24"], { detached: true, stdio: "ignore" }).unref();
  await sleep(2_000);
  // One session bus for all: a program must not lose it when the one before it ends.
  const bus = must("dbus-launch", ["--sh-syntax"], { stdio: ["ignore", "pipe", "ignore"] }).match(/ADDRESS='([^']+)'/)[1];
  const env = { ...process.env, DISPLAY: ":99", DBUS_SESSION_BUS_ADDRESS: bus };
  const log = openSync("shots/linux-update.log", "a");
  const open = (cmd) => spawn(cmd, ["--minimized"], { detached: true, stdio: ["ignore", log, log], env }).unref();
  const numbers = () => run("pgrep", ["-x", "VibeOps"]).out.split("\n").filter(Boolean);
  const press = () => { run("import", ["-window", "root", "shots/linux-question.png"], { env }); return run("xdotool", ["search", "--onlyvisible", "--name", "^VibeOps update$", "windowfocus", "sleep", "0.5", "key", "alt+y"], { env }).code === 0; };
  const end = async () => { must("pkill", ["-TERM", "-x", "VibeOps"]); await until("the server ends", 60, async () => !(await serves(PORT))); };
  open("VibeOps");
  await up("the release", 240);
  await fill(PORT);
  await end();
  must("dpkg-deb", ["-x", find(oldDir, ".deb"), test]);
  must("sudo", ["cp", `${test}/usr/bin/VibeOps`, exe]);
  const seen = offer(versionOf(deb), { "linux-x86_64-deb": deb, "linux-x86_64": image });
  open("VibeOps");
  await up("the program that asks for updates", 120);
  await pressAndWait(press, numbers);
  check("the server answered during the download", seen[basename(deb)]);
  check("the .deb of the release is installed", !same(exe, `${test}/usr/bin/VibeOps`));
  await end();

  copyFileSync(find(oldDir, ".AppImage"), own);
  must("chmod", ["+x", own]);
  open(own); // it holds no server
  await until("the question of the AppImage is answered", 90, press);
  await up("the AppImage after the update", 240);
  check("the AppImage is the one of the release, starts again and finds everything", same(own, image) && await holds());
}

try {
  await (updating ? { win32: updateWindows, darwin: updateMac, linux: updateLinux } : { win32: windows, darwin: mac, linux })[process.platform]();
  console.log("PASS");
} catch (e) {
  console.error(`FAIL ${e.message}`);
  const log = join(home, "logs", "sidecar.log");
  if (existsSync(log)) console.error(`--- ${log}\n${readFileSync(log, "utf8").split("\n").slice(-40).join("\n")}`);
  process.exitCode = 1;
}
process.exit();
