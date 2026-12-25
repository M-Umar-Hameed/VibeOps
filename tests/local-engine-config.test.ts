import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildServeArgs,
  engineDir,
  engineLogPath,
  enginePort,
  readEngineLane,
  runGate,
} from "../src/local-llm/engine-config.js";
import { clearOverride, getOverride, hasOverride, setOverride } from "../src/services/settings.js";
import { withSetting } from "./helpers/settings.js";

let dir = "";

function writeGate(body: string): void {
  writeFileSync(join(dir, "gate.mjs"), body, "utf8");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "engine-gate-"));
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it("readEngineLane parses the setting and defaults idleMinutes to 15", async () => {
  await withSetting("local-engine.q", JSON.stringify({ modelPath: "F:/m.gguf" }), async () => {
    expect(await readEngineLane("q")).toEqual({ modelPath: "F:/m.gguf", idleMinutes: 15 });
  });
});

it("readEngineLane returns null for a missing or broken setting", async () => {
  setOverride("local-engine.none", null);
  try {
    expect(await readEngineLane("none")).toBeNull();
  } finally {
    clearOverride("local-engine.none");
  }
  await withSetting("local-engine.bad", "{not json", async () => {
    expect(await readEngineLane("bad")).toBeNull();
  });
});

it("readEngineLane ignores a non-string-array args", async () => {
  await withSetting("local-engine.badargs", JSON.stringify({ modelPath: "F:/m.gguf", args: [1] }), async () => {
    const lane = await readEngineLane("badargs");
    expect(lane).toEqual({ modelPath: "F:/m.gguf", idleMinutes: 15 });
    expect("args" in (lane ?? {})).toBe(false);
  });
});

it("readEngineLane takes an own llama-server program, and only a full path to one", async () => {
  const program = join(tmpdir(), "own", "llama-server.exe");
  await withSetting("local-engine.own", JSON.stringify({ modelPath: "F:/m.gguf", program, args: ["-c", "8192"] }), async () => {
    expect(await readEngineLane("own")).toEqual({ modelPath: "F:/m.gguf", idleMinutes: 15, program, args: ["-c", "8192"] });
  });
  for (const wrong of ["llama-server.exe", join(tmpdir(), "cmd.exe"), 5]) {
    await withSetting("local-engine.own", JSON.stringify({ modelPath: "F:/m.gguf", program: wrong }), async () => {
      expect(await readEngineLane("own")).toBeNull();
    });
  }
});

it("enginePort defaults to 8090", async () => {
  const key = "local-engine-port";
  const had = hasOverride(key);
  const prior = had ? getOverride(key) : null;
  setOverride(key, null);
  try {
    expect(await enginePort()).toBe(8090);
  } finally {
    if (had) setOverride(key, prior);
    else clearOverride(key);
  }
});

it("runGate returns the last JSON line of a passing gate", async () => {
  writeGate(
    'console.log("noise");\n' +
    'console.log(\'{"ok":true,"args":["-c","65536"],"env":{"LLAMA_MTP_DRAFT_VOCAB":"131072"},"message":"ok"}\');\n',
  );
  expect(await runGate(dir, "F:/m.gguf")).toEqual({
    ok: true,
    args: ["-c", "65536"],
    env: { LLAMA_MTP_DRAFT_VOCAB: "131072" },
    message: "ok",
  });
});

it("runGate reports a refusing gate", async () => {
  writeGate('console.log(\'{"ok":false,"message":"too little VRAM"}\');\nprocess.exit(1);\n');
  expect(await runGate(dir, "F:/m.gguf")).toEqual({ ok: false, message: "too little VRAM" });
});

it("runGate reports a gate that prints no JSON", async () => {
  writeGate('console.error("boom");\nprocess.exit(2);\n');
  expect(await runGate(dir, "F:/m.gguf")).toEqual({ ok: false, message: "gate produced no result: boom" });
});

it("runGate reports a missing engine install", async () => {
  const missing = join(dir, "nope");
  expect(await runGate(missing, "F:/m.gguf")).toEqual({ ok: false, message: "engine not installed at " + missing });
});

it("runGate passes TITAN_TBO to the gate", async () => {
  writeGate(
    'console.log(JSON.stringify({ ok: true, args: [], env: {}, message: process.env.TITAN_TBO ?? "" }));\n',
  );
  const res = await runGate(dir, "F:/m.gguf");
  expect(res.ok).toBe(true);
  expect(res.message.replace(/\\/g, "/")).toMatch(/bin\/test-backend-ops\.exe$/);
});

it("buildServeArgs puts fixed args last so lane and gate args cannot override them", () => {
  const base = ["-m", "F:/m.gguf", "--alias", "q", "--host", "127.0.0.1", "--port", "8090", "--parallel", "1", "--jinja"];
  expect(buildServeArgs("q", { modelPath: "F:/m.gguf", idleMinutes: 15 }, { args: ["-c", "65536"] }, 8090)).toEqual([
    "-c",
    "65536",
    ...base,
  ]);
  const args = buildServeArgs(
    "q",
    { modelPath: "F:/m.gguf", idleMinutes: 15, args: ["-c", "8192", "--host", "0.0.0.0", "--port", "1"] },
    { args: ["-c", "65536"] },
    8090,
  );
  expect(args).toEqual(["-c", "8192", "--host", "0.0.0.0", "--port", "1", ...base]);
  expect(args[args.lastIndexOf("--host") + 1]).toBe("127.0.0.1");
  expect(args[args.lastIndexOf("--port") + 1]).toBe("8090");
});

it("engineLogPath is under VIBEOPS_HOME", () => {
  const prior = process.env.VIBEOPS_HOME;
  process.env.VIBEOPS_HOME = dir;
  try {
    expect(engineLogPath("q").replace(/\\/g, "/")).toMatch(/\.vibeops\/logs\/engine-q\.log$/);
  } finally {
    if (prior === undefined) delete process.env.VIBEOPS_HOME;
    else process.env.VIBEOPS_HOME = prior;
  }
});

it("engineDir honors VIBEOPS_ENGINE_DIR", () => {
  const prior = process.env.VIBEOPS_ENGINE_DIR;
  process.env.VIBEOPS_ENGINE_DIR = dir;
  try {
    expect(engineDir()).toBe(dir);
  } finally {
    if (prior === undefined) delete process.env.VIBEOPS_ENGINE_DIR;
    else process.env.VIBEOPS_ENGINE_DIR = prior;
  }
});
