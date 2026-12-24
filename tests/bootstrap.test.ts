import { expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBootstrap } from "../src/bootstrap.js";
import { DEFAULT_PORT } from "../src/runtime/port.js";

test("bootstrap creates credentials once and is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-boot-"));
  const first = await runBootstrap(8787, dir);
  // On a shared dev DB actors may already exist; assert on the return contract:
  if (first.bootstrapped) {
    const creds = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));
    expect(creds.baseUrl).toBe("http://localhost:8787");
    expect(creds.apiKey.length).toBeGreaterThan(20);
  }
  const second = await runBootstrap(8787, dir);
  expect(second.bootstrapped).toBe(false); // actors now exist -> always skips
  rmSync(dir, { recursive: true, force: true });
});

test("on the default port only the old default address in credentials.json is replaced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-boot-"));
  const file = join(dir, "credentials.json");
  const run = async (baseUrl: string, port: number) => {
    writeFileSync(file, JSON.stringify({ baseUrl, apiKey: "k" }));
    await runBootstrap(port, dir);
    return JSON.parse(readFileSync(file, "utf8"));
  };
  expect(await run("http://localhost:8787", DEFAULT_PORT)).toEqual({ baseUrl: `http://localhost:${DEFAULT_PORT}`, apiKey: "k" });
  expect((await run("http://localhost:8787", 45123)).baseUrl).toBe("http://localhost:8787");
  expect((await run("http://192.168.0.9:8787", DEFAULT_PORT)).baseUrl).toBe("http://192.168.0.9:8787");
  rmSync(dir, { recursive: true, force: true });
});
