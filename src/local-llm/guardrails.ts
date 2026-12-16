export type RescuedToolCall = {
  name: string;
  input: Record<string, unknown>;
};

const THINK_TAG_RE = /<think>[\s\S]*?<\/think>/gi;
const QWEN_FUNCTION_RE = /<function=([^>\s]+)>([\s\S]*?)<\/function>/g;
const QWEN_PARAM_RE = /<parameter=([^>\s]+)>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|(?=<\/function>)|$)/g;
const MISTRAL_BRACKET_RE = /\[TOOL_CALLS\](\w+)\s*(?=\{)/g;
const REHEARSAL_RE = /(\w+)\[ARGS\]\s*(?=\{)/g;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripTrailingCommas(raw: string): string {
  return raw.replace(/,\s*([}\]])/g, "$1");
}

function scanUnbalancedClosers(raw: string): string {
  const stack: string[] = [];
  let inString = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }
  }
  return stack.reverse().join("");
}

export function closeUnbalancedJsonSuffix(raw: string): string {
  if (!raw) return "";
  try {
    JSON.parse(raw);
    return "";
  } catch {
    const suffix = scanUnbalancedClosers(raw);
    if (!suffix) return "";
    try {
      JSON.parse(raw + suffix);
      return suffix;
    } catch {
      return "";
    }
  }
}

export function repairJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const noTrailing = stripTrailingCommas(trimmed);
  if (noTrailing !== trimmed) candidates.push(noTrailing);
  const suffix = scanUnbalancedClosers(noTrailing);
  if (suffix) candidates.push(noTrailing + suffix);

  for (const c of candidates) {
    try {
      const parsed: unknown = JSON.parse(c);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // try next repair candidate
    }
  }
  return null;
}

function extractBalancedJsonAt(text: string, start: number): { json: string; end: number } | null {
  if (start >= text.length || text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let j = start; j < text.length; j++) {
    const ch = text[j];
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { json: text.slice(start, j + 1), end: j + 1 };
      }
    }
  }
  return null;
}

function coerceParamValue(raw: string): unknown {
  const t = raw.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.parse(t);
    } catch {
      return raw;
    }
  }
  return raw;
}

function parseQwenXml(text: string, lookup: Map<string, string>): RescuedToolCall[] {
  const found: RescuedToolCall[] = [];
  for (const m of text.matchAll(QWEN_FUNCTION_RE)) {
    const canonical = lookup.get(m[1].trim().toLowerCase());
    if (!canonical) continue;
    const body = m[2];
    const input: Record<string, unknown> = {};
    for (const pm of body.matchAll(QWEN_PARAM_RE)) {
      const key = pm[1].trim();
      let val = pm[2];
      if (val.startsWith("\n")) val = val.slice(1);
      if (val.endsWith("\n")) val = val.slice(0, -1);
      input[key] = coerceParamValue(val);
    }
    found.push({ name: canonical, input });
  }
  return found;
}

function parsePrefixedJson(text: string, re: RegExp, lookup: Map<string, string>): RescuedToolCall[] {
  const found: RescuedToolCall[] = [];
  for (const m of text.matchAll(re)) {
    const canonical = lookup.get(m[1].toLowerCase());
    if (!canonical || m.index === undefined) continue;
    const braceIdx = m.index + m[0].length;
    const slice = extractBalancedJsonAt(text, braceIdx);
    if (!slice) continue;
    const input = repairJsonObject(slice.json);
    if (input) found.push({ name: canonical, input });
  }
  return found;
}

function parseJsonToolCalls(text: string, lookup: Map<string, string>): RescuedToolCall[] {
  const cleaned = text.replace(/```(?:json)?\s*\n?/gi, "").replace(/```/g, "");
  const found: RescuedToolCall[] = [];
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] !== "{") {
      i++;
      continue;
    }
    const slice = extractBalancedJsonAt(cleaned, i);
    if (!slice) {
      i++;
      continue;
    }
    const obj = repairJsonObject(slice.json);
    if (obj) {
      const rawName = typeof obj.tool === "string" ? obj.tool : typeof obj.name === "string" ? obj.name : null;
      const canonical = rawName ? lookup.get(rawName.trim().toLowerCase()) : undefined;
      if (canonical) {
        const rawArgs = "args" in obj ? obj.args : "arguments" in obj ? obj.arguments : "input" in obj ? obj.input : {};
        let input: Record<string, unknown> | null = null;
        if (isPlainObject(rawArgs)) {
          input = rawArgs;
        } else if (typeof rawArgs === "string") {
          input = repairJsonObject(rawArgs) ?? {};
        } else if (rawArgs === undefined || rawArgs === null) {
          input = {};
        }
        if (input !== null) {
          found.push({ name: canonical, input });
          i = slice.end;
          continue;
        }
      }
    }
    i = slice.end;
  }
  return found;
}

export function rescueToolCalls(text: string, availableTools: string[]): RescuedToolCall[] {
  if (!text || availableTools.length === 0) return [];
  const lookup = new Map<string, string>();
  for (const name of availableTools) {
    if (name) lookup.set(name.toLowerCase(), name);
  }
  if (lookup.size === 0) return [];

  const visible = text.replace(THINK_TAG_RE, "");
  if (!visible.trim()) return [];

  const qwen = parseQwenXml(visible, lookup);
  if (qwen.length > 0) return qwen;

  const mistral = parsePrefixedJson(visible, MISTRAL_BRACKET_RE, lookup);
  if (mistral.length > 0) return mistral;

  const rehearsal = parsePrefixedJson(visible, REHEARSAL_RE, lookup);
  if (rehearsal.length > 0) return rehearsal;

  return parseJsonToolCalls(visible, lookup);
}
