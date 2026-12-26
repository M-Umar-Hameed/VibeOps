import { describe, expect, it, vi } from "vitest";
import { createProgramStream, parseProgramLine, unwrapErrorMessage, type ProgramEvent, innerCommand } from "../src/chat/program-events.js";

const CODEX_LINES = [
  '{"type":"thread.started","thread_id":"01a2b195-c6a6-7ce2-ba7a-bbc87335b66f"}',
  '{"type":"turn.started"}',
  '{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"\\"C:\\\\\\\\WINDOWS\\\\\\\\System32\\\\\\\\WindowsPowerShell\\\\\\\\v1.0\\\\\\\\powershell.exe\\" -NoProfile -Command \'echo hi > unelevated.txt; git status --short\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
  '{"type":"item.completed","item":{"id":"item_0","type":"command_execution","command":"\\"C:\\\\\\\\WINDOWS\\\\\\\\System32\\\\\\\\WindowsPowerShell\\\\\\\\v1.0\\\\\\\\powershell.exe\\" -NoProfile -Command \'echo hi > unelevated.txt; git status --short\'","aggregated_output":"?? hello.txt\\n","exit_code":0,"status":"completed"}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"done"}}',
  '{"type":"turn.completed","usage":{"input_tokens":38682,"cached_input_tokens":19228,"cache_write_input_tokens":0,"output_tokens":128,"reasoning_output_tokens":32}}',
];

const AGY_LINES = [
  '{"event":"init","conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","init":{"model":"model-x","cwd":"C:\\\\work","tools":["run_command","view_file","write_to_file"],"permission_mode":"always-proceed"}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":0,"state":"DONE","step_type":"user_input"}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":1,"state":"DONE","step_type":"agent_response","duration_seconds":3.4954073,"usage":{"input_tokens":33013,"output_tokens":414,"thinking_tokens":344,"cache_read_tokens":0,"total_tokens":33427}}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"write_file","tool_info":{"name":"write_file","parameters":{"Path":"C:\\\\work\\\\hello.txt"}}}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":2,"state":"DONE","step_type":"tool","tool_name":"write_file","duration_seconds":0.4323141,"tool_info":{"name":"write_file","parameters":{"Path":"C:\\\\work\\\\hello.txt"}}}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":3,"state":"DONE","step_type":"agent_response","duration_seconds":1.7386899,"usage":{"input_tokens":2658,"output_tokens":50,"thinking_tokens":8,"cache_read_tokens":30792,"total_tokens":2708}}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"git status --short"}}}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":4,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.3133864,"tool_info":{"name":"run_command","parameters":{"CommandLine":"git status --short"},"output":"Command exited with code 0.\\n\\nCommand output:\\n?? hello.txt\\n"}}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":5,"state":"ACTIVE","step_type":"agent_response","text_delta":"`git status "}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":5,"state":"ACTIVE","step_type":"agent_response","text_delta":"--short` prints `?? hell"}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":5,"state":"ACTIVE","step_type":"agent_response","text_delta":"o.txt`, indicating that "}}',
  '{"event":"step_update","step_update":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","step_index":5,"state":"DONE","step_type":"agent_response","text_delta":"hello.txt is an untracked file.\\n","duration_seconds":2.1596506,"usage":{"input_tokens":2136,"output_tokens":201,"thinking_tokens":129,"cache_read_tokens":31401,"total_tokens":2337}}}',
  '{"event":"result","result":{"conversation_id":"a7838ee2-c87f-42d9-9bd0-cd1137492013","status":"SUCCESS","response":"`git status --short` prints `?? hello.txt`, indicating that hello.txt is an untracked file.\\n","duration_seconds":7.8191238,"num_turns":1,"usage":{"input_tokens":37807,"output_tokens":665,"thinking_tokens":481,"cache_read_tokens":62193,"total_tokens":38472}}}',
];

describe("program-events", () => {
  it("parses codex events into session id, steps, text, and usage with cached inside input", () => {
    const sessions: string[] = [];
    const texts: string[] = [];
    const starts: Extract<ProgramEvent, { kind: "step_start" }>[] = [];
    const ends: Extract<ProgramEvent, { kind: "step_end" }>[] = [];
    const stream = createProgramStream("codex", {
      onSession: (id) => sessions.push(id),
      onText: (t) => texts.push(t),
      onStepStart: (e) => starts.push(e),
      onStepEnd: (e) => ends.push(e),
    });

    stream.push(CODEX_LINES.join("\n") + "\n");
    const res = stream.finish();

    expect(res.sawEvent).toBe(true);
    expect(res.sessionId).toBe("01a2b195-c6a6-7ce2-ba7a-bbc87335b66f");
    expect(sessions).toEqual(["01a2b195-c6a6-7ce2-ba7a-bbc87335b66f"]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ id: "item_0", name: "command_execution" });
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      id: "item_0",
      name: "command_execution",
      state: "ok",
      result: "?? hello.txt\n",
      exitCode: 0,
    });
    expect(texts).toEqual(["done"]);
    expect(res.text).toBe("done");
    expect(res.streamed).toBe(true);
    // No context: a sum over several calls says nothing about how full the window is.
    expect(res.use).toEqual({ in: 19454, cached: 19228, out: 128 });
    expect(res.total).toEqual({ in: 19454, cached: 19228, out: 128 });
    expect(ends[0].input).toEqual({ command: "echo hi > unelevated.txt; git status --short" });
    expect(res.errors).toEqual([]);
  });

  it("parses codex file_change, error item, and nested JSON turn.failed error", () => {
    const fc = parseProgramLine("codex", JSON.stringify({
      type: "item.completed",
      item: { id: "item_2", type: "file_change", changes: [{ path: "src/a.ts", kind: "update" }], status: "completed" },
    }));
    expect(fc).toEqual([{
      kind: "step_end",
      id: "item_2",
      name: "file_change",
      input: { changes: [{ path: "src/a.ts", kind: "update" }] },
      state: "ok",
    }]);

    const errItem = parseProgramLine("codex", JSON.stringify({
      type: "item.completed",
      item: { id: "item_3", type: "error", message: "boom" },
    }));
    expect(errItem).toEqual([{ kind: "error", message: "boom" }]);

    const nested = JSON.stringify({
      error: { message: JSON.stringify({ error: { message: "Model not found" } }) },
    });
    expect(unwrapErrorMessage(nested)).toBe("Model not found");

    const failed = parseProgramLine("codex", JSON.stringify({
      type: "turn.failed",
      error: { message: nested },
    }));
    expect(failed).toEqual([{ kind: "error", message: "Model not found" }]);
  });

  it("separates multiple codex agent_message items with blank lines and skips empty ones", () => {
    const stream = createProgramStream("codex");
    stream.push('{"type":"item.completed","item":{"id":"m0","type":"agent_message","text":""}}\n');
    stream.push('{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"first"}}\n');
    stream.push('{"type":"item.completed","item":{"id":"m2","type":"agent_message","text":""}}\n');
    stream.push('{"type":"item.completed","item":{"id":"m3","type":"agent_message","text":"second"}}\n');
    expect(stream.finish().text).toBe("first\n\nsecond");
    expect(parseProgramLine("codex", '{"type":"item.completed","item":{"id":"m0","type":"agent_message","text":""}}')).toEqual([]);
  });

  it("collects failed step results and unparsed lines in diagnostics without agent_message or ok output", () => {
    const stream = createProgramStream("codex");
    stream.push('{"type":"thread.started","thread_id":"tid-d"}\n');
    stream.push('{"type":"item.completed","item":{"id":"ok1","type":"command_execution","command":"echo x","aggregated_output":"orchestrator_helper","exit_code":0,"status":"completed"}}\n');
    stream.push('{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"mentions setup helper"}}\n');
    stream.push('{"type":"item.completed","item":{"id":"f1","type":"command_execution","command":"ls","aggregated_output":"setup helper exited","exit_code":1,"status":"failed"}}\n');
    stream.push('{"type":"sandbox.notice","detail":"orchestrator_helper_exit_nonzero"}\n');
    const res = stream.finish();
    expect(res.sawEvent).toBe(true);
    expect(res.diagnostics).toEqual([
      "setup helper exited",
      '{"type":"sandbox.notice","detail":"orchestrator_helper_exit_nonzero"}',
    ]);
  });

  it("parses agy stream-json events across split chunks with cached beside input", () => {
    const sessions: string[] = [];
    const texts: string[] = [];
    const starts: Extract<ProgramEvent, { kind: "step_start" }>[] = [];
    const ends: Extract<ProgramEvent, { kind: "step_end" }>[] = [];
    const stream = createProgramStream("agy", {
      onSession: (id) => sessions.push(id),
      onText: (t) => texts.push(t),
      onStepStart: (e) => starts.push(e),
      onStepEnd: (e) => ends.push(e),
    });

    const full = AGY_LINES.join("\r\n");
    for (let i = 0; i < full.length; i += 23) {
      stream.push(full.slice(i, i + 23));
    }
    const res = stream.finish();

    expect(res.sawEvent).toBe(true);
    expect(res.sessionId).toBe("a7838ee2-c87f-42d9-9bd0-cd1137492013");
    expect(sessions).toEqual(["a7838ee2-c87f-42d9-9bd0-cd1137492013"]);
    expect(starts.map((s) => s.name)).toEqual(["write_file", "run_command"]);
    expect(ends.map((e) => ({ name: e.name, state: e.state }))).toEqual([
      { name: "write_file", state: "ok" },
      { name: "run_command", state: "ok" },
    ]);
    expect(ends[1].result).toContain("?? hello.txt");
    expect(texts.join("")).toBe("`git status --short` prints `?? hello.txt`, indicating that hello.txt is an untracked file.\n");
    expect(res.text).toBe("`git status --short` prints `?? hello.txt`, indicating that hello.txt is an untracked file.\n");
    expect(res.streamed).toBe(true);
    expect(res.use).toEqual({ in: 37807, cached: 62193, out: 665, context: 33738 });
    expect(res.errors).toEqual([]);
  });

  it("ignores broken or non-JSON lines and reports sawEvent=false for plain output", () => {
    expect(parseProgramLine("codex", "")).toEqual([]);
    expect(parseProgramLine("codex", "not json")).toEqual([]);
    expect(parseProgramLine("codex", "{broken")).toEqual([]);
    expect(parseProgramLine("agy", "[1,2,3]")).toEqual([]);
    expect(parseProgramLine("agy", "warning: plain line")).toEqual([]);

    const stream = createProgramStream("codex");
    stream.push("plain old program output\n");
    const res = stream.finish();
    expect(res.sawEvent).toBe(false);
    expect(res.text).toBe("");
    expect(res.use).toBeUndefined();
    expect(res.raw).toBe("plain old program output\n");
  });
});

describe("innerCommand", () => {
  it("takes the command out of the shell that codex starts for it", () => {
    expect(innerCommand('"C:\\\\W\\\\powershell.exe" -NoProfile -Command \'npm test\'')).toBe("npm test");
    expect(innerCommand('"C:\\W\\powershell.exe" -Command "Get-Content a.js; echo \'x\'"')).toBe("Get-Content a.js; echo 'x'");
    expect(innerCommand("/bin/bash -lc 'ls -la'")).toBe("ls -la");
    expect(innerCommand("bash -lc ls")).toBe("ls");
    expect(innerCommand("npm test -c x")).toBe("npm test -c x");
    expect(innerCommand("git status")).toBe("git status");
  });
});

describe("long lines in program stream", () => {
  it("finds a line end when a 40 MB line arrives in small pieces fast", () => {
    const stream = createProgramStream("codex");
    const spy = vi.spyOn(String.prototype, "indexOf");
    const chunk = "a".repeat(8192);
    const chunks = 500; // 4 MB across 500 calls: verifies fromIndex moves with the new piece instead of rescanning from 0
    for (let i = 0; i < chunks; i++) stream.push(chunk);
    const fromArgs = spy.mock.calls.filter((c) => c[0] === "\n").map((c) => c[1] ?? 0);
    spy.mockRestore();
    expect(fromArgs.length).toBe(chunks);
    expect(fromArgs[0]).toBe(0);
    expect(fromArgs[fromArgs.length - 1]).toBe((chunks - 1) * chunk.length);
  });

  it("parses a 6 MB line whole", () => {
    const big = "x".repeat(6 * 1024 * 1024);
    const line = JSON.stringify({ type: "item.completed", item: { id: "m_big", type: "agent_message", text: big } });
    const stream = createProgramStream("codex");
    for (let i = 0; i < line.length; i += 65_536) stream.push(line.slice(i, i + 65_536));
    stream.push("\n");
    const res = stream.finish();
    expect(res.sawEvent).toBe(true);
    expect(res.text.length).toBe(big.length);
  });
});
