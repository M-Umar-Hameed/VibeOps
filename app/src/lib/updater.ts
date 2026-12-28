// Boot-time update check. Silent when up to date or when the updater is
// unavailable (dev server, plain browser, no endpoint reachable).
export async function checkForUpdate(): Promise<void> {
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (!update) return;
    // window.confirm is not a real prompt inside the Tauri webview - it
    // resolves truthy without asking, which auto-launched the installer on
    // every boot. Use the native dialog plugin, which actually asks.
    const { ask, message } = await import("@tauri-apps/plugin-dialog");
    const title = "VibeOps update";
    const ok = await ask(
      `VibeOps ${update.version} is available (you have ${update.currentVersion}). Install now?\n\n` +
        "It is downloaded first. Then VibeOps closes and starts again, and running work stops.",
      { title, kind: "info" },
    );
    if (!ok) return;
    let stopped = false;
    try {
      // While the server still runs: a download can break off, and one that hangs would never end by itself.
      await update.download(undefined, { timeout: 30 * 60_000 });
      // Cleanly stop the sidecar before its files are replaced: it checkpoints the embedded DB and releases
      // the vibeops-server.exe lock so the NSIS installer overwrites it without a force-kill
      // (which corrupts the DB) or a file-in-use error. Best-effort: with no reachable sidecar
      // it just falls through to the installer.
      stopped = true;
      await stopSidecar();
      // On Windows this program ends here, and the installer starts the new version.
      await update.install();
    } catch (e) {
      await message(`VibeOps ${update.version} was not installed, you still have ${update.currentVersion}.\n\n${e}`, { title, kind: "error" }).catch(() => {});
      if (!stopped) return;
    }
    // On macOS and Linux the new version is in place. After a failed installation the old one needs its server again.
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("restart");
  } catch {
    // updater not available here - never block the app over it
  }
}

async function stopSidecar(): Promise<void> {
  try {
    const { apiFetch } = await import("../api/client.js");
    await apiFetch("/system/shutdown", { method: "POST" });
    // Wait for the port to free so the installer never races a live vibeops-server.exe.
    // Bounded (~10s) so a wedged server can't block the update forever.
    for (let i = 0; i < 40; i++) {
      try { await apiFetch("/system/metrics"); }
      catch (e) { if ((e as { unreachable?: boolean }).unreachable) return; }
      await new Promise((r) => setTimeout(r, 250));
    }
  } catch {
    // no reachable sidecar, or /system/shutdown absent on an older server
  }
}
