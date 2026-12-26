import { expect, test, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeShutdown, installShutdown } from "../src/api/shutdown.js";
import { register, nextBatch, BROWSER_TUNING } from "../src/browser/channel.js";

test("makeShutdown closes server then db, exits 0, and is idempotent", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const serverClose = vi.fn((cb: () => void) => cb());
  const closeDb = vi.fn(async () => {});
  const shutdown = makeShutdown({ close: serverClose } as never, closeDb);

  await shutdown("SIGTERM");
  await shutdown("SIGTERM"); // second call is a no-op

  expect(exit).toHaveBeenCalledWith(0);
  expect(serverClose).toHaveBeenCalledTimes(1);
  expect(closeDb).toHaveBeenCalledTimes(1);
  exit.mockRestore();
});

test("a held keep-alive connection does not block shutdown", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const held = { value: false };
  const server = http.createServer((_req, _res) => {
    held.value = true;
    // never respond
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as AddressInfo;
  const agent = new http.Agent({ keepAlive: true });
  const req = http.get({ host: "127.0.0.1", port: addr.port, agent });
  req.on("error", () => {});
  await vi.waitFor(() => {
    if (!held.value) throw new Error("not held");
  });

  const closeDb = vi.fn(async () => {});
  const shutdown = makeShutdown(server as never, closeDb);

  const t0 = Date.now();
  await shutdown("SIGTERM");
  const elapsed = Date.now() - t0;

  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
  expect(elapsed).toBeLessThan(5000);
  expect(server.listening).toBe(false);

  req.destroy();
  agent.destroy();
  exit.mockRestore();
});

test("shutdown releases a pending /browser/poll waiter", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const id = register({ browserChannel: "chrome", profileId: "p", profileLabel: "L" }, "shutdown-test")!;
  const p = nextBatch(id);

  const serverClose = vi.fn((cb: () => void) => cb());
  const shutdown = makeShutdown({ close: serverClose } as never, async () => {});

  await shutdown("SIGTERM");
  expect(exit).toHaveBeenCalledWith(0);

  const result = await Promise.race([p, new Promise<string>((r) => setTimeout(() => r("timeout"), 1000))]);
  expect(result).toBe(null);

  const later = await nextBatch(id);
  expect(later).toBe(null);

  exit.mockRestore();
});

test("makeShutdown bounds a hung db close by the deadline and exits anyway", async () => {
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const serverClose = vi.fn((cb: () => void) => cb());
  const closeDb = vi.fn(() => new Promise<void>(() => {})); // never resolves
  const shutdown = makeShutdown({ close: serverClose } as never, closeDb);

  const p = shutdown("SIGTERM");
  await vi.advanceTimersByTimeAsync(5000);
  await p;

  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(76);
  expect(err).toHaveBeenCalledWith(expect.stringContaining("deadline"));

  vi.useRealTimers();
  exit.mockRestore();
  err.mockRestore();
});

test("installShutdown registers SIGINT and SIGTERM handlers", () => {
  const once = vi.spyOn(process, "once");
  const serverClose = vi.fn((cb: () => void) => cb());
  installShutdown({ close: serverClose } as never, async () => {}, false); // embedded=false: no stdin path
  const signals = once.mock.calls.map((c) => c[0]);
  expect(signals).toContain("SIGINT");
  expect(signals).toContain("SIGTERM");
  once.mockRestore();
});

function waitReady(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (b) => { if (String(b).includes("ready")) resolve(); });
    child.on("exit", (c) => reject(new Error(`child exited early: ${c}`)));
  });
}
function waitExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => child.on("exit", (c) => resolve(c)));
}

test.each(["", "session end"])("stdin EOF after %j triggers a clean shutdown: exit 0, reopens cleanly",
  { timeout: 60_000 }, async (last) => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-sd-"));
  const script = fileURLToPath(new URL("./helpers/embedded-shutdown-child.mts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", script, dir], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env }
  });
  await waitReady(child);
  let out = "";
  child.stdout!.on("data", (b) => { out += b; });
  // Cluster is running - verify a PGlite data dir was created (proves it started)
  const files = readdirSync(dir);
  expect(files.length).toBeGreaterThan(0);
  child.stdin!.end(last);                                      // EOF -> graceful
  const code = await waitExit(child);
  expect(out).toContain(`shutting down (${last || "stdin-eof"})`);
  // Exit 0 proves the shutdown handler ran and completed (it calls process.exit(0))
  expect(code).toBe(0);
  // Windows PGlite does NOT remove postmaster.pid on close — verified empirically.
  // The file stays even after client.close() + 5s wait. What matters is that
  // client.close() writes a shutdown checkpoint; the database reopens cleanly
  // regardless of the stale pid file. Exit 0 from the handler (which calls
  // client.close()) is therefore the reliable signal on Windows.
  // CRITICAL ASSERTION: the cluster must reopen without error (proves checkpoint worked)
  const { openEmbedded } = await import("../src/db/lifecycle.js");
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite/vector");
  const { client } = await openEmbedded(dir, {
    makeClient: (d) => new PGlite(d, { extensions: { vector } }),
    now: () => "reopen-test",
  });
  // If we got here without EmbeddedDbOpenError, the shutdown checkpoint was valid
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")(
  "SIGTERM triggers a clean close on POSIX", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-sg-"));
  const script = fileURLToPath(new URL("./helpers/embedded-shutdown-child.mts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", script, dir], {
    stdio: ["pipe", "pipe", "inherit"]
  });
  await waitReady(child);
  child.kill("SIGTERM");
  const code = await waitExit(child);
  expect(code).toBe(0);
  // On POSIX, postmaster.pid should be reliably removed
  expect(existsSync(join(dir, "postmaster.pid"))).toBe(false);
  rmSync(dir, { recursive: true, force: true });
});

test("installShutdown registers an HTTP shutdown handler", async () => {
  const { setShutdownHandler, isShutdownWired, requestShutdown, installShutdown } =
    await import("../src/api/shutdown.js");
  setShutdownHandler(undefined);
  expect(isShutdownWired()).toBe(false);
  const serverClose = vi.fn((cb: () => void) => cb());
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  installShutdown({ close: serverClose } as never, async () => {}, false);
  expect(isShutdownWired()).toBe(true);
  requestShutdown("test");
  await new Promise((r) => setTimeout(r, 20));
  expect(serverClose).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
  exit.mockRestore();
});

test("makeShutdown drops a long-lived connection so closeDb and exit are reached",
  { timeout: 10_000 }, async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders(); // SSE-style: headers out, body never ends
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  const req = http.get({ host: "127.0.0.1", port, path: "/events" });
  req.on("error", () => {}); // socket is destroyed by shutdown; ECONNRESET expected
  await new Promise<void>((r) => req.on("response", (res) => { res.on("error", () => {}); r(); }));

  const closeDb = vi.fn(async () => {});
  const started = Date.now();
  await makeShutdown(server as never, closeDb)("test");

  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
  expect(Date.now() - started).toBeLessThan(5000);
  expect(server.listening).toBe(false);
  req.destroy();
  exit.mockRestore();
});

test("at the end of a Windows session there is no export and no waiting for connections", { timeout: 10_000 }, async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const server = http.createServer(() => {}); // never answers
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const req = http.get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port });
  req.on("error", () => {});
  await new Promise<void>((r) => server.once("request", () => r()));
  const closeDb = vi.fn(async () => {}), beforeClose = vi.fn(async () => {});

  const started = Date.now();
  await makeShutdown(server as never, closeDb, beforeClose)("session end");

  expect(Date.now() - started).toBeLessThan(1000);
  expect(beforeClose).not.toHaveBeenCalled();
  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
  exit.mockRestore();
});

test("makeShutdown bounds a server close that never calls back and still checkpoints", async () => {
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const serverClose = vi.fn(() => {}); // never calls back
  const closeDb = vi.fn(async () => {});
  const shutdown = makeShutdown({ close: serverClose } as never, closeDb);

  const p = shutdown("SIGTERM");
  await vi.advanceTimersByTimeAsync(5000);
  await p;

  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
  expect(err).toHaveBeenCalledWith(expect.stringContaining("server close exceeded"));

  vi.useRealTimers();
  exit.mockRestore();
  err.mockRestore();
});

test("a slow pre-close export does not stop the database from closing", async () => {
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const serverClose = vi.fn((cb: () => void) => cb());
  const onBeforeClose = vi.fn(() => new Promise<void>(() => {})); // export never finishes
  const closeDb = vi.fn(async () => {});
  const shutdown = makeShutdown({ close: serverClose } as never, closeDb, onBeforeClose);

  const p = shutdown("SIGTERM");
  await vi.advanceTimersByTimeAsync(20000);
  await p;

  expect(onBeforeClose).toHaveBeenCalledTimes(1);
  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);
  expect(err).toHaveBeenCalledWith(expect.stringContaining("pre-close export exceeded"));

  vi.useRealTimers();
  exit.mockRestore();
  err.mockRestore();
});

test("a pre-close export that fails after its deadline is absorbed", async () => {
  vi.useFakeTimers();
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const serverClose = vi.fn((cb: () => void) => cb());
  // dump keeps reading after the deadline, then rejects once closeDb has closed the db
  const onBeforeClose = vi.fn(() => new Promise<void>((_, rej) => setTimeout(() => rej(new Error("db closed")), 25000)));
  const closeDb = vi.fn(async () => {});
  const shutdown = makeShutdown({ close: serverClose } as never, closeDb, onBeforeClose);

  const p = shutdown("SIGTERM");
  await vi.advanceTimersByTimeAsync(20000);
  await p;
  await vi.advanceTimersByTimeAsync(5000); // late rejection fires here

  expect(closeDb).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(0);

  vi.useRealTimers();
  exit.mockRestore();
  err.mockRestore();
});

test("a requested restart exits 75, also when the db close fails", async () => {
  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const closeDb of [async () => {}, async () => { throw new Error("x"); }]) {
    exit.mockClear();
    await makeShutdown({ close: (cb: () => void) => cb() } as never, closeDb)("http shutdown", true);
    expect(exit).toHaveBeenCalledWith(75);
  }
  vi.restoreAllMocks();
});
