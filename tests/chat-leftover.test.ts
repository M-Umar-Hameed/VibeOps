import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endLeftOver } from "../src/runtime/proc-start.js";
import * as store from "../src/chat/store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await sleep(50);
  return ok();
}

// A program behind a .cmd file, as npm installs the chat agents.
async function behindCmd() {
  const dir = mkdtempSync(join(tmpdir(), "vibeops-leftover-"));
  const pidFile = join(dir, "pid.txt");
  writeFileSync(join(dir, "wait.js"), `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  writeFileSync(join(dir, "agent.cmd"), `@"${process.execPath}" "%~dp0wait.js"\r\n`);
  const at = Date.now();
  const child = spawn(join(dir, "agent.cmd"), { shell: true, windowsHide: true, stdio: "ignore" });
  expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "")).toBe(true);
  return { shell: child.pid!, program: Number(readFileSync(pidFile, "utf8")), at };
}

test.skipIf(process.platform !== "win32")("a program left over is ended, and nothing else is", async () => {
  const a = await behindCmd();
  expect(await endLeftOver(a.shell, a.at + 3_600_000)).toBe(0);
  expect(alive(a.program)).toBe(true);
  expect(await endLeftOver(a.shell, a.at)).toBeGreaterThan(0);
  expect(await until(() => !alive(a.program))).toBe(true);

  // The shell is gone already, its program is not. Found at the start by the note on the answer.
  const b = await behindCmd();
  process.kill(b.shell);
  expect(await until(() => !alive(b.shell))).toBe(true);
  expect(alive(b.program)).toBe(true);
  const s = await store.createSession("leftover");
  await store.appendMessage({ sessionId: s.id, role: "user", body: "hi" });
  const row = await store.appendMessage({ sessionId: s.id, role: "assistant", body: "", meta: { status: "interrupted", proc: { pid: b.shell, at: b.at } } });
  await store.markInterruptedChats();
  expect(await until(() => !alive(b.program))).toBe(true);
  expect((await store.getMessage(row.id))!.meta).toEqual({ status: "interrupted", error: "interrupted by a server restart" });
}, 120_000);
