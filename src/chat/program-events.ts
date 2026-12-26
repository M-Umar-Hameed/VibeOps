import type { Meta } from "../db/schema.js";

export type ProgramKind = "codex" | "agy";

export type ProgramEvent =
  | { kind: "session"; id: string }
  | { kind: "text"; text: string }
  | { kind: "step_start"; id: string; name: string; input: unknown }
  | {
      kind: "step_end";
      id: string;
      name: string;
      input: unknown;
      state: "ok" | "failed";
      result?: string;
      durationMs?: number;
      exitCode?: number | null;
    }
  | { kind: "usage"; scope: "call" | "total"; in: number; out: number; cached?: number }
  | { kind: "error"; message: string }
  | { kind: "result_text"; text: string };

const RAW_CAP = 300_000;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function unwrapErrorMessage(raw: string): string {
  let cur = raw;
  for (let i = 0; i < 5; i++) {
    const trimmed = cur.trim();
    if (!trimmed.startsWith("{")) break;
    try {
      const parsed = JSON.parse(trimmed) as { error?: { message?: unknown }; message?: unknown };
      if (!parsed || typeof parsed !== "object") break;
      if (typeof parsed.error?.message === "string") cur = parsed.error.message;
      else if (typeof parsed.message === "string") cur = parsed.message;
      else break;
    } catch {
      break;
    }
  }
  return cur;
}

// The command itself, without the shell that codex starts for it.
const SHELL_WRAP = /^"?[^"]*?\b(?:powershell|pwsh|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-(?!c\b|lc\b|command\b)\w+\s+)*(?:-command|-l?c|\/c)\s+(['"]?)([\s\S]*)\1$/i;
export const innerCommand = (cmd: string): string => SHELL_WRAP.exec(cmd.trim())?.[2] ?? cmd;

function codexUsage(u: Record<string, unknown>): ProgramEvent {
  const cached = Math.max(0, num(u.cached_input_tokens));
  const input = Math.max(0, num(u.input_tokens) - cached) + Math.max(0, num(u.cache_write_input_tokens));
  const out = Math.max(0, num(u.output_tokens));
  return { kind: "usage", scope: "total", in: input, out, ...(cached > 0 ? { cached } : {}) };
}

function agyUsage(u: Record<string, unknown>, scope: "call" | "total"): ProgramEvent {
  const cached = Math.max(0, num(u.cache_read_tokens));
  const input = Math.max(0, num(u.input_tokens));
  const out = Math.max(0, num(u.output_tokens));
  return { kind: "usage", scope, in: input, out, ...(cached > 0 ? { cached } : {}) };
}

function errorTextOf(d: Record<string, unknown>): string {
  const err = d.error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && typeof (err as Record<string, unknown>).message === "string") {
    return (err as Record<string, unknown>).message as string;
  }
  if (typeof d.message === "string") return d.message;
  return "";
}

export function parseProgramLine(kind: ProgramKind, line: string): ProgramEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const d = parsed as Record<string, any>;

  if (kind === "codex") {
    if (d.type === "thread.started" && typeof d.thread_id === "string" && d.thread_id) {
      return [{ kind: "session", id: d.thread_id }];
    }
    if ((d.type === "item.started" || d.type === "item.completed") && d.item && typeof d.item === "object") {
      const item = d.item as Record<string, any>;
      const id = typeof item.id === "string" ? item.id : String(item.id ?? "");
      const done = d.type === "item.completed";
      if (item.type === "command_execution") {
        const input = { command: typeof item.command === "string" ? innerCommand(item.command) : "" };
        if (!done) return [{ kind: "step_start", id, name: "command_execution", input }];
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
        const failed = item.status === "failed" || (exitCode !== null && exitCode !== 0);
        return [{
          kind: "step_end",
          id,
          name: "command_execution",
          input,
          state: failed ? "failed" : "ok",
          ...(typeof item.aggregated_output === "string" ? { result: item.aggregated_output } : {}),
          exitCode,
        }];
      }
      if (item.type === "file_change") {
        const input = { changes: Array.isArray(item.changes) ? item.changes : [] };
        if (!done) return [{ kind: "step_start", id, name: "file_change", input }];
        return [{
          kind: "step_end",
          id,
          name: "file_change",
          input,
          state: item.status === "failed" ? "failed" : "ok",
        }];
      }
      if (item.type === "agent_message" && done && typeof item.text === "string") {
        return item.text ? [{ kind: "text", text: item.text }] : [];
      }
      if (item.type === "error") {
        const msg = unwrapErrorMessage(errorTextOf(item));
        return msg ? [{ kind: "error", message: msg }] : [];
      }
      return [];
    }
    if (d.type === "turn.completed" && d.usage && typeof d.usage === "object") {
      return [codexUsage(d.usage as Record<string, unknown>)];
    }
    if (d.type === "turn.failed" || d.type === "error") {
      const msg = unwrapErrorMessage(errorTextOf(d));
      return msg ? [{ kind: "error", message: msg }] : [];
    }
    return [];
  }

  // agy
  if (d.event === "init" && typeof d.conversation_id === "string" && d.conversation_id) {
    return [{ kind: "session", id: d.conversation_id }];
  }
  if (d.event === "step_update" && d.step_update && typeof d.step_update === "object") {
    const su = d.step_update as Record<string, any>;
    const events: ProgramEvent[] = [];
    if (su.step_type === "tool" && typeof su.tool_name === "string" && su.tool_name) {
      const id = String(su.step_index ?? "");
      const info = su.tool_info && typeof su.tool_info === "object" ? su.tool_info as Record<string, any> : {};
      const input = info.parameters ?? {};
      if (su.state === "ACTIVE") {
        events.push({ kind: "step_start", id, name: su.tool_name, input });
      } else if (su.state === "DONE" || su.state === "ERROR" || su.state === "FAILED") {
        events.push({
          kind: "step_end",
          id,
          name: su.tool_name,
          input,
          state: su.state === "DONE" ? "ok" : "failed",
          ...(typeof info.output === "string" ? { result: info.output } : {}),
          ...(typeof su.duration_seconds === "number" ? { durationMs: Math.round(su.duration_seconds * 1000) } : {}),
        });
      }
    } else if (su.step_type === "agent_response") {
      if (typeof su.text_delta === "string" && su.text_delta) {
        events.push({ kind: "text", text: su.text_delta });
      }
      if (su.usage && typeof su.usage === "object") {
        events.push(agyUsage(su.usage as Record<string, unknown>, "call"));
      }
    }
    return events;
  }
  if (d.event === "result" && d.result && typeof d.result === "object") {
    const r = d.result as Record<string, any>;
    const events: ProgramEvent[] = [];
    if (typeof r.conversation_id === "string" && r.conversation_id) {
      events.push({ kind: "session", id: r.conversation_id });
    }
    if (r.usage && typeof r.usage === "object") {
      events.push(agyUsage(r.usage as Record<string, unknown>, "total"));
    }
    if (r.status === "SUCCESS") {
      if (typeof r.response === "string") events.push({ kind: "result_text", text: r.response });
    } else {
      const rawErr = errorTextOf(r) || (typeof r.response === "string" ? r.response : "") || String(r.status ?? "failed");
      events.push({ kind: "error", message: unwrapErrorMessage(rawErr) });
    }
    return events;
  }
  return [];
}

export type ProgramStreamHandlers = {
  onSession?: (id: string) => void;
  onText?: (chunk: string) => void;
  onStepStart?: (e: Extract<ProgramEvent, { kind: "step_start" }>) => void;
  onStepEnd?: (e: Extract<ProgramEvent, { kind: "step_end" }>) => void;
  onError?: (message: string) => void;
};

export type ProgramTotal = { in: number; out: number; cached: number };

export type ProgramStreamResult = {
  sawEvent: boolean;
  sessionId?: string;
  text: string;
  streamed: boolean;
  use?: Meta["use"];
  total?: ProgramTotal; // codex: the counts of the whole thread, also of the turns before a resume
  errors: string[];
  diagnostics: string[];
  raw: string;
};

export function createProgramStream(kind: ProgramKind, handlers: ProgramStreamHandlers = {}) {
  let buf = "";
  let raw = "";
  let sawEvent = false;
  let sessionId: string | undefined;
  let text = "";
  let fallbackText = "";
  const errors: string[] = [];
  const diagnostics: string[] = [];
  let diagLen = 0;
  const addDiag = (s: string) => {
    if (!s || diagLen >= RAW_CAP) return;
    const piece = s.slice(0, RAW_CAP - diagLen);
    diagnostics.push(piece);
    diagLen += piece.length;
  };
  let totalUsage: Extract<ProgramEvent, { kind: "usage" }> | undefined;
  const callUsages: Extract<ProgramEvent, { kind: "usage" }>[] = [];

  const handleLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const events = parseProgramLine(kind, line);
    if (!events.length) {
      if (line.trim()) addDiag(line);
      return;
    }
    sawEvent = true;
    for (const e of events) {
      if (e.kind === "session") {
        if (e.id !== sessionId) {
          sessionId = e.id;
          handlers.onSession?.(e.id);
        }
      } else if (e.kind === "text") {
        const piece = kind === "codex" && text && !text.endsWith("\n") ? `\n\n${e.text}` : e.text;
        text += piece;
        handlers.onText?.(piece);
      } else if (e.kind === "step_start") {
        handlers.onStepStart?.(e);
      } else if (e.kind === "step_end") {
        if (e.state === "failed" && e.result) addDiag(e.result);
        handlers.onStepEnd?.(e);
      } else if (e.kind === "usage") {
        if (e.scope === "total") totalUsage = e;
        else callUsages.push(e);
      } else if (e.kind === "error") {
        errors.push(e.message);
        handlers.onError?.(e.message);
      } else if (e.kind === "result_text") {
        fallbackText = e.text;
      }
    }
  };

  const push = (chunk: string) => {
    if (raw.length < RAW_CAP) raw += chunk.slice(0, RAW_CAP - raw.length);
    const start = buf.length;
    buf += chunk;
    let idx = buf.indexOf("\n", start);
    while (idx !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      handleLine(line);
      idx = buf.indexOf("\n");
    }
  };

  const finish = (): ProgramStreamResult => {
    if (buf) {
      const tail = buf;
      buf = "";
      handleLine(tail);
    }
    const sum = (us: ProgramTotal[]) => us.reduce((n, u) => ({ in: n.in + u.in, out: n.out + u.out, cached: n.cached + u.cached }), { in: 0, out: 0, cached: 0 });
    const counts = (u: Extract<ProgramEvent, { kind: "usage" }>): ProgramTotal => ({ in: u.in, out: u.out, cached: u.cached ?? 0 });
    // Only a single call tells how full the window is; a sum over calls counts the same text again and again.
    const last = callUsages.at(-1);
    const used = callUsages.length ? sum(callUsages.map(counts)) : totalUsage && counts(totalUsage);
    const use: Meta["use"] = used && {
      in: used.in,
      out: used.out,
      ...(used.cached > 0 ? { cached: used.cached } : {}),
      ...(last ? { context: last.in + (last.cached ?? 0) + last.out } : {}),
    };
    return {
      sawEvent,
      ...(sessionId ? { sessionId } : {}),
      text: text || fallbackText || "",
      streamed: !!text,
      ...(use ? { use } : {}),
      ...(kind === "codex" && totalUsage ? { total: counts(totalUsage) } : {}),
      errors,
      diagnostics,
      raw,
    };
  };

  return { push, finish };
}
