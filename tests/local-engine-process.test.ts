import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineChild } from "../src/local-llm/engine.js";
import {
  killStaleEngine,
  logTail,
  spawnServer,
  waitHealthy,
} from "../src/local-llm/engine-process.js";
import { killTree } from "../src/relay/invoke.js";
import { clearSetting, withSetting } from "./helpers/settings.js";

function makeFakeChild(pid = 999999): EngineChild & EventEmitter {
  const ee = new EventEmitter() as EngineChild & EventEmitter;
  ee.pid = pid;
  return ee;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close(() => reject(new Error("no port")));
        return;
      }
      const { port } = addr;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("local engine process", () => {
  const tempDirs: string[] = [];
  const origExe = process.env.VIBEOPS_ENGINE_EXE;

  afterEach(async () => {
    if (origExe === undefined) delete process.env.VIBEOPS_ENGINE_EXE;
    else process.env.VIBEOPS_ENGINE_EXE = origExe;
    await clearSetting("local-engine-pid").catch(() => {});
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waitHealthy resolves once /health answers 200", async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        hits++;
        res.statusCode = hits < 3 ? 503 : 200;
        res.end(hits < 3 ? "loading" : "ok");
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    try {
      await expect(waitHealthy(addr.port, makeFakeChild(), 10000)).resolves.toBeUndefined();
      expect(hits).toBe(3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15000);

  it("waitHealthy rejects when the child exits first", async () => {
    const closedPort = await getFreePort();
    const fakeChild = makeFakeChild();
    const p = waitHealthy(closedPort, fakeChild, 10000);
    fakeChild.emit("exit", 1);
    await expect(p).rejects.toThrow(/exited/);
  });

  it("waitHealthy rejects after the timeout", async () => {
    const closedPort = await getFreePort();
    const fakeChild = makeFakeChild();
    await expect(waitHealthy(closedPort, fakeChild, 1500)).rejects.toThrow(/timed out/);
  });

  it("spawnServer starts a fake llama-server whose output lands in the log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibeops-engine-proc-"));
    tempDirs.push(dir);
    const scriptPath = join(dir, "fake-server.mjs");
    const logPath = join(dir, "logs", "engine-test.log");
    const port = await getFreePort();
    writeFileSync(
      scriptPath,
      [
        'import { createServer } from "node:http";',
        "const port = Number(process.argv[2]);",
        'const server = createServer((req, res) => {',
        '  if (req.url === "/health") { res.statusCode = 200; res.end("ok"); return; }',
        "  res.statusCode = 404; res.end();",
        "});",
        'server.listen(port, "127.0.0.1", () => { console.log("listening"); });',
      ].join("\n"),
      "utf8",
    );
    process.env.VIBEOPS_ENGINE_EXE = process.execPath;
    const child = spawnServer([scriptPath, String(port)], {}, logPath);
    try {
      await waitHealthy(port, child, 10000);
      expect(readFileSync(logPath, "utf8")).toContain("listening");
    } finally {
      await killTree(child);
    }
  }, 15000);

  it("waitHealthy rejects with the spawn error when the executable is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibeops-engine-missing-"));
    tempDirs.push(dir);
    const logPath = join(dir, "logs", "engine-missing.log");
    const closedPort = await getFreePort();
    process.env.VIBEOPS_ENGINE_EXE = join(dir, "does-not-exist.exe");
    const child = spawnServer([], {}, logPath);
    await expect(waitHealthy(closedPort, child, 10000)).rejects.toThrow(/ENOENT/);
  });

  it("killStaleEngine leaves a live PID alone when it is not llama-server", async () => {
    await withSetting("local-engine-pid", String(process.pid), async () => {
      expect(await killStaleEngine()).toBe(false);
    });
  });

  it("killStaleEngine returns false when local-engine-pid is absent", async () => {
    await clearSetting("local-engine-pid");
    expect(await killStaleEngine()).toBe(false);
  });

  it("logTail returns the last 5 lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "vibeops-engine-tail-"));
    tempDirs.push(dir);
    const path = join(dir, "engine.log");
    writeFileSync(path, "1\n2\n3\n4\n5\n6\n7\n8\n", "utf8");
    expect(logTail(path)).toBe("4\n5\n6\n7\n8");
  });

  it("logTail returns empty string for a missing file", () => {
    expect(logTail(join(tmpdir(), "vibeops-definitely-missing-log-file.log"))).toBe("");
  });
});
