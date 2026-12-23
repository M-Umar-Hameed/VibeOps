import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActor } from "../src/services/actors.js";
import { app } from "../src/api/app.js";
import * as sandbox from "../src/forge/sandbox.js";

// Records every async readdir the size walk makes, with the event-loop tick count at that moment.
const probe = vi.hoisted(() => ({ ticks: 0, reads: [] as { path: string; tick: number }[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (path: string, options: { withFileTypes: true }) => {
      probe.reads.push({ path, tick: probe.ticks });
      return actual.readdir(path, options);
    },
  };
});

let sandboxRoot: string;

beforeEach(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), "forge-usage-sbx-"));
  process.env.VIBEOPS_SANDBOX_ROOT = sandboxRoot;
  probe.ticks = 0;
  probe.reads.length = 0;
  sandbox.resetSandboxUsageCache();
});

afterEach(() => {
  delete process.env.VIBEOPS_SANDBOX_ROOT;
  rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function adminHeaders(): Promise<Record<string, string>> {
  const { apiKey } = await createActor({ name: `forge-usage-admin-${randomUUID()}`, kind: "human", role: "admin" });
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

function makeSandbox(id: string, fileCount: number): string {
  const sbx = sandbox.sandboxPath(id);
  for (let d = 0; d < 4; d++) {
    const dir = join(sbx, `d${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < fileCount / 4; f++) writeFileSync(join(dir, `f${f}.txt`), "x".repeat(10));
  }
  return sbx;
}

// Advances probe.ticks once per event-loop turn while fn runs.
async function runWithTicker<T>(fn: () => Promise<T>): Promise<T> {
  let running = true;
  const loop = (async () => {
    while (running) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      probe.ticks++;
    }
  })();
  try {
    return await fn();
  } finally {
    running = false;
    await loop;
  }
}

describe("sandbox usage", () => {
  it("other requests are answered while sandbox sizes are measured", async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) makeSandbox(id, 200);
    const h = await adminHeaders();

    const res = await runWithTicker(async () => app.request("/forge/sandboxes/usage", { method: "GET", headers: h }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sandboxes).toHaveLength(3);

    for (const id of ids) {
      expect(probe.reads.some((r) => r.path === sandbox.sandboxPath(id))).toBe(true);
    }
    // The event loop ran between the first and the last directory read of the walk.
    expect(probe.reads[probe.reads.length - 1].tick).toBeGreaterThan(probe.reads[0].tick);
  });

  it("links are not followed", async () => {
    const id = randomUUID();
    const sbx = sandbox.sandboxPath(id);
    mkdirSync(sbx, { recursive: true });
    writeFileSync(join(sbx, "small.txt"), "a".repeat(1000));
    const outside = mkdtempSync(join(tmpdir(), "forge-usage-outside-"));
    writeFileSync(join(outside, "big.bin"), Buffer.alloc(1024 * 1024));
    symlinkSync(outside, join(sbx, "lnk"), "junction");
    try {
      const bytes = await sandbox.sandboxSizeBytes(id);
      expect(bytes).toBeGreaterThanOrEqual(1000);
      expect(bytes).toBeLessThan(1024 * 1024);

      const h = await adminHeaders();
      const body = await (await app.request("/forge/sandboxes/usage", { method: "GET", headers: h })).json();
      const entry = body.sandboxes.find((s: { ticketId: string }) => s.ticketId === id);
      expect(entry.bytes).toBe(bytes);
    } finally {
      rmSync(join(sbx, "lnk"), { force: true });
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("two requests share one measurement", async () => {
    const id = randomUUID();
    const sbx = sandbox.sandboxPath(id);
    mkdirSync(sbx, { recursive: true });
    writeFileSync(join(sbx, "a.txt"), "hello");
    const h = await adminHeaders();
    const url = "/forge/sandboxes/usage";

    const [r1, r2] = await Promise.all([
      app.request(url, { method: "GET", headers: h }),
      app.request(url, { method: "GET", headers: h }),
    ]);
    const b1 = await r1.json();
    const b2 = await r2.json();
    expect(probe.reads).toHaveLength(1);
    expect(probe.reads[0].path).toBe(sbx);
    expect(b2.sandboxes).toEqual(b1.sandboxes);

    await app.request(url, { method: "GET", headers: h });
    expect(probe.reads).toHaveLength(1);

    sandbox.resetSandboxUsageCache();
    await app.request(url, { method: "GET", headers: h });
    expect(probe.reads).toHaveLength(2);
  });
});
