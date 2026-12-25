import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { vibeopsHome } from "../runtime/home.js";
import { getSetting } from "../services/settings.js";

// program: full path of an own llama-server build for a model that the built-in engine does not know.
export type EngineLane = { modelPath: string; idleMinutes: number; args?: string[]; program?: string };

export type GateResult =
  | { ok: true; args: string[]; env: Record<string, string>; message: string }
  | { ok: false; message: string };

// ponytail: 300000 ms ceiling matches the start timeout and is arbitrary; upgrade path is a setting
const GATE_TIMEOUT_MS = 300000;
const DEFAULT_IDLE_MINUTES = 15;
const DEFAULT_ENGINE_PORT = 8090;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((v) => typeof v === "string");
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length > 0) return line;
  }
  return "";
}

export async function readEngineLane(name: string): Promise<EngineLane | null> {
  const raw = await getSetting("local-engine." + name);
  return raw ? parseEngineLane(raw) : null;
}

export function parseEngineLane(raw: string): EngineLane | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.modelPath !== "string" || obj.modelPath.length === 0) return null;
  const idleMinutes =
    typeof obj.idleMinutes === "number" && Number.isFinite(obj.idleMinutes) && obj.idleMinutes > 0
      ? obj.idleMinutes
      : DEFAULT_IDLE_MINUTES;
  const lane: EngineLane = { modelPath: obj.modelPath, idleMinutes };
  if (isStringArray(obj.args)) lane.args = obj.args;
  if (obj.program !== undefined) {
    // The name matters: a left-over engine is only ended when its process is a llama-server.
    if (typeof obj.program !== "string" || !isAbsolute(obj.program) || !/^llama-server(\.exe)?$/i.test(basename(obj.program))) return null;
    lane.program = obj.program;
  }
  return lane;
}

export async function enginePort(): Promise<number> {
  const raw = await getSetting("local-engine-port");
  if (!raw) return DEFAULT_ENGINE_PORT;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_ENGINE_PORT;
}

export function engineDir(): string {
  if (process.env.VIBEOPS_ENGINE_DIR) return process.env.VIBEOPS_ENGINE_DIR;
  return join(dirname(fileURLToPath(import.meta.url)), "..", "engine", "win-x64");
}

export function hasBuiltInEngine(dir: string = engineDir()): boolean {
  return existsSync(join(dir, "gate.mjs"));
}

export function runGate(dir: string, modelPath: string): Promise<GateResult> {
  if (!hasBuiltInEngine(dir)) {
    return Promise.resolve({ ok: false, message: "engine not installed at " + dir });
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(dir, "gate.mjs"), "--auto", "--json", "-m", modelPath],
      {
        env: { ...process.env, TITAN_TBO: join(dir, "bin", "test-backend-ops.exe") },
        windowsHide: true,
        timeout: GATE_TIMEOUT_MS,
      },
      (err, stdout, stderr) => {
        const lastOut = lastNonEmptyLine(stdout ?? "");
        if (lastOut) {
          try {
            const parsed: unknown = JSON.parse(lastOut);
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              const obj = parsed as Record<string, unknown>;
              if (
                obj.ok === true &&
                isStringArray(obj.args) &&
                isStringRecord(obj.env) &&
                typeof obj.message === "string"
              ) {
                resolve({ ok: true, args: obj.args, env: obj.env, message: obj.message });
                return;
              }
              if (obj.ok === false && typeof obj.message === "string") {
                resolve({ ok: false, message: obj.message });
                return;
              }
            }
          } catch {
            // Fall through to "no result" below.
          }
        }
        const detail = lastNonEmptyLine(stderr ?? "") || err?.message || "no output";
        resolve({ ok: false, message: "gate produced no result: " + detail });
      },
    );
  });
}

export function buildServeArgs(
  name: string,
  lane: EngineLane,
  gate: { args: string[] },
  port: number,
): string[] {
  return [
    ...(lane.args ?? gate.args),
    "-m",
    lane.modelPath,
    "--alias",
    name,
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--parallel",
    "1",
    "--jinja",
  ];
}

export function engineLogPath(name: string): string {
  return join(vibeopsHome(), ".vibeops", "logs", "engine-" + name + ".log");
}
