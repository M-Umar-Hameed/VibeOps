import { expect, test, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";

const { check, ask, message, invoke, apiFetch, download, install } = vi.hoisted(() => ({
  check: vi.fn(), ask: vi.fn(), message: vi.fn(), invoke: vi.fn(), apiFetch: vi.fn(), download: vi.fn(), install: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask, message }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../api/client.js", () => ({ apiFetch }));

import { checkForUpdate } from "./updater.js";

let steps: string[];
beforeEach(() => {
  steps = [];
  const step = (name: string) => async () => { steps.push(name); };
  check.mockReset().mockResolvedValue({ version: "0.1.2", currentVersion: "0.1.0", download, install });
  ask.mockReset().mockResolvedValue(true);
  message.mockReset().mockImplementation(step("message"));
  invoke.mockReset().mockImplementation(async (name: string) => { steps.push(name); });
  download.mockReset().mockImplementation(step("download"));
  install.mockReset().mockImplementation(step("install"));
  // Default: shutdown ok, then the server is immediately gone (port freed).
  apiFetch.mockReset().mockImplementation(async (path: string) => {
    if (path === "/system/metrics") throw { unreachable: true };
    steps.push("stop");
    return { ok: true };
  });
});

test("the server runs until the download is complete, and the program starts again at the end", async () => {
  await checkForUpdate();
  expect(steps).toEqual(["download", "stop", "install", "restart"]);
  expect(apiFetch).toHaveBeenCalledWith("/system/shutdown", { method: "POST" });
});

test("a download that breaks off leaves the server alone and says so", async () => {
  download.mockRejectedValue("connection closed");
  await checkForUpdate();
  expect(steps).toEqual(["message"]);
  expect(message.mock.calls[0]![0]).toContain("0.1.2 was not installed, you still have 0.1.0");
  expect(message.mock.calls[0]![0]).toContain("connection closed");
});

test("a failed installation says so and starts the program again, because its server is stopped", async () => {
  install.mockRejectedValue("no space left");
  await checkForUpdate();
  expect(steps).toEqual(["download", "stop", "message", "restart"]);
});

// A connection that hangs gives no error by itself.
test("a message that cannot be shown does not keep the program without its server", async () => {
  install.mockRejectedValue("no space");
  message.mockRejectedValue("not allowed");
  await checkForUpdate();
  expect(steps).toEqual(["download", "stop", "restart"]);
});

test("the download has a time limit", async () => {
  await checkForUpdate();
  expect(download.mock.calls[0]![1].timeout).toBeGreaterThan(0);
});

// window.confirm resolves truthy inside the Tauri webview without ever asking,
// which auto-ran the installer on every boot. The check must go through the
// native ask() and respect a No.
test("a No in the native dialog changes nothing", async () => {
  ask.mockResolvedValue(false);
  await checkForUpdate();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(steps).toEqual([]);
});

test("no update means no dialog", async () => {
  check.mockResolvedValue(null);
  await checkForUpdate();
  expect(ask).not.toHaveBeenCalled();
});

test("a check that fails stays silent", async () => {
  check.mockRejectedValue(new Error("offline"));
  await checkForUpdate();
  expect(ask).not.toHaveBeenCalled();
  expect(steps).toEqual([]);
});

test("a missing/failing shutdown endpoint still installs", async () => {
  apiFetch.mockRejectedValue(Object.assign(new Error("nope"), { status: 404 }));
  await checkForUpdate();
  expect(steps).toEqual(["download", "install", "restart"]);
});

// ask() is a message dialog: without the permission the question is refused and no update is offered.
test("the desktop window may show the question and start the program again", () => {
  const caps = JSON.parse(readFileSync("src-tauri/capabilities/default.json", "utf8"));
  expect(caps.permissions).toContain("dialog:allow-message");
  expect(readFileSync("src-tauri/src/lib.rs", "utf8")).toContain(".invoke_handler(tauri::generate_handler![restart])");
});
