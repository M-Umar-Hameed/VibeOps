import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { degradedApp } from "../src/api/degraded.js";
import { diskFull } from "../src/db/disk-full.js";
import { setShutdownHandler } from "../src/api/shutdown.js";
import { EmbeddedDbOpenError } from "../src/db/lifecycle.js";

const enospc = () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); };
const tmp = () => mkdtempSync(join(tmpdir(), "vibeops-degraded-"));

afterEach(() => { vi.restoreAllMocks(); setShutdownHandler(undefined); });

test("diskFull: decided by a test write, and the probe file is removed", () => {
  const dir = tmp();
  const write = vi.spyOn(fs, "writeSync");
  expect(diskFull(dir)).toBe(false);
  expect(readdirSync(dir)).toEqual([]);
  write.mockImplementation(enospc);
  expect(diskFull(dir)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
  write.mockImplementation(() => 10);
  expect(diskFull(dir)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
});

const failed = (backup: string | null) => new EmbeddedDbOpenError(join(tmp(), "data"), backup, new Error("Aborted()"));
type Body = { code: string; cause: string; message: string };

test("open_failed says why and where the last good copy is, readable by the desktop window", async () => {
  const app = degradedApp(failed("/x/data.good-1"), { full: () => false });
  const res = await app.request("/projects", { headers: { Origin: "http://tauri.localhost" } });
  expect(res.status).toBe(503);
  expect(res.headers.get("access-control-allow-origin")).toBe("http://tauri.localhost");
  const body = await res.json() as Body;
  expect(body).toMatchObject({ error: "embedded_db_open_failed", code: "database_down", cause: "open_failed" });
  expect(body.message).toContain("could not be opened: Aborted()");
  expect(body.message).toContain("The last good copy is /x/data.good-1.");
  expect(body.message).not.toContain("pg_resetwal");
  const none = await (await degradedApp(failed(null), { full: () => false }).request("/")).json() as Body;
  expect(none.message).not.toContain("last good copy");
});

test("disk_full says so, and asks for a restart when there is space again", async () => {
  const restart = vi.fn(async () => {});
  setShutdownHandler(restart);
  let full = true;
  const app = degradedApp(failed(null), { full: () => full, retryMs: 5 });
  const body = await (await app.request("/projects")).json() as Body;
  expect(body.cause).toBe("disk_full");
  expect(body.message).toContain("The data is not damaged");
  await new Promise((r) => setTimeout(r, 30));
  expect(restart).not.toHaveBeenCalled();
  full = false;
  await vi.waitFor(() => expect(restart).toHaveBeenCalledWith("disk space", true));
  await new Promise((r) => setTimeout(r, 30));
  expect(restart).toHaveBeenCalledTimes(1);
});

test("shutdown works with the owner's key only", async () => {
  const home = tmp();
  mkdirSync(join(home, ".vibeops"));
  writeFileSync(join(home, ".vibeops", "credentials.json"), JSON.stringify({ apiKey: "owner-key" }));
  const before = process.env.VIBEOPS_HOME;
  process.env.VIBEOPS_HOME = home;
  const stop = vi.fn(async () => {});
  setShutdownHandler(stop);
  try {
    const app = degradedApp(failed(null), { full: () => false });
    const post = (key: string) => app.request("/system/shutdown", {
      method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ restart: true }),
    });
    expect((await post("wrong")).status).toBe(503);
    expect((await post("")).status).toBe(503);
    const ok = await post("owner-key");
    expect(await ok.json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith("http shutdown", true));
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    if (before === undefined) delete process.env.VIBEOPS_HOME; else process.env.VIBEOPS_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});
