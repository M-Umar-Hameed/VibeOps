import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pidAlive } from "../db/lifecycle.js";
import { killPidTree } from "../relay/invoke.js";
import { deleteSetting, getSetting, setSetting } from "../services/settings.js";
import { engineDir } from "./engine-config.js";
import type { EngineChild } from "./engine.js";

const HEALTH_POLL_MS = 1000;
const spawnErrors = new WeakMap<EngineChild, Error>();
const spawnErrorWaiters = new WeakMap<EngineChild, (err: Error) => void>();

export function spawnServer(
  args: string[],
  env: Record<string, string>,
  logPath: string,
  program?: string,
): ChildProcess {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "w");
  // ponytail: test seam, remove if plan 3 adds a fake engine dir
  const exe = program ?? process.env.VIBEOPS_ENGINE_EXE ?? join(engineDir(), "bin", "llama-server.exe");
  try {
    const child = spawn(exe, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    child.on("error", (err) => {
      spawnErrors.set(child, err);
      spawnErrorWaiters.get(child)?.(err);
    });
    if (child.pid) {
      void setSetting("local-engine-pid", String(child.pid)).catch(() => {});
    }
    return child;
  } finally {
    closeSync(fd);
  }
}

export function waitHealthy(
  port: number,
  child: EngineChild,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const priorErr = spawnErrors.get(child);
    if (priorErr) {
      reject(priorErr);
      return;
    }

    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      spawnErrorWaiters.delete(child);
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    spawnErrorWaiters.set(child, fail);

    child.on("exit", (code) => {
      fail(new Error("engine exited before it became healthy (code " + code + ")"));
    });

    deadlineTimer = setTimeout(() => {
      fail(new Error("engine health check timed out after " + timeoutMs + "ms"));
    }, timeoutMs);

    const url = "http://127.0.0.1:" + port + "/health";
    const poll = async () => {
      if (settled) return;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(HEALTH_POLL_MS) });
        if (res.status === 200) {
          succeed();
          return;
        }
      } catch {
        // Server not ready yet; retry on next tick.
      }
      if (!settled) {
        pollTimer = setTimeout(() => {
          void poll();
        }, HEALTH_POLL_MS);
      }
    };

    void poll();
  });
}

export function logTail(logPath: string, lines = 5): string {
  try {
    const text = readFileSync(logPath, "utf8");
    const parts = text.split(/\r?\n/);
    while (parts.length > 0 && parts[parts.length - 1] === "") {
      parts.pop();
    }
    return parts.slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function isLlamaServerPid(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile(
        "tasklist",
        ["/FI", "PID eq " + pid, "/NH"],
        { windowsHide: true },
        (err, stdout) => {
          resolve(!err && /llama-server/i.test(stdout ?? ""));
        },
      );
    } else {
      execFile("ps", ["-p", String(pid), "-o", "comm="], { windowsHide: true }, (err, stdout) => {
        resolve(!err && /llama-server/i.test(stdout ?? ""));
      });
    }
  });
}

export async function killStaleEngine(): Promise<boolean> {
  const raw = await getSetting("local-engine-pid");
  if (!raw) return false;
  const pid = Number.parseInt(raw, 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    await deleteSetting("local-engine-pid");
    return false;
  }
  let killed = false;
  if (pidAlive(pid) && (await isLlamaServerPid(pid))) {
    await killPidTree(pid);
    killed = true;
  }
  await deleteSetting("local-engine-pid");
  return killed;
}
