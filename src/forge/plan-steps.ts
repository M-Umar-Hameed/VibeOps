import { extractDeclaredPaths, declaredFullPaths, plannedFiles } from "./gate.js";

export type PlanStep = {
  index: number;
  title: string;
  body: string;
  files: string[];
};

const FENCE_RE = /^\s*(```|~~~)/;
const STEP_HEADING_RE =
  /^\s*(?:#{1,4}\s*(?:\*{2})?Step\s+(\d+)\b(?:\*{2})?(?:\s*[:.\-\u2014]\s*|\s+|$)(.*)|\*{2}Step\s+(\d+)\b(?:\*{2})?(?:\s*[:.\-\u2014]\s*|\s+|$)(.*)|Step\s+(\d+)\b\s*[:.\-\u2014]\s*(.*))$/i;
const NUMBERED_RE = /^ ?(\d+)[.)]\s+(.+)$/;
const HEADING_RE = /^\s*#{1,6}\s+(.*)$/;
const NON_STEP_SECTION_RE =
  /^\s*(?:#{1,6}\s*(?:\*{2})?(?:Acceptance\s+Criteria|Verification|Testing|Notes|Risks)(?:\s*:\*{2}.*|\*{0,2}\s*(?::.*|$))|\*{2}(?:Acceptance\s+Criteria|Verification|Testing|Notes|Risks)(?:\s*:\*{2}.*|\*{2}\s*(?::.*|$))|(?:Acceptance\s+Criteria|Verification|Testing|Notes|Risks)\s*:.*)$/i;
const IGNORED_HEADING_RE =
  /^(?:Acceptance\s+Criteria|Verification|Testing|Notes|Risks|Summary|Overview)\b/i;
const FOOTER_LINE_RE = /^\s*\*{0,2}(?:Files|Skills)\*{0,2}\s*:/i;
const EXPLICIT_NO_FILES_RE = /^\s*\*{0,2}Files\*{0,2}:\*{0,2}\s*none\b/im;

function nextFence(current: string | null, line: string): string | null {
  const m = line.match(FENCE_RE);
  if (!m) return current;
  if (!current) return m[1];
  return m[1] === current ? null : current;
}

function cleanBody(rawLines: string[]): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of rawLines) {
    const next = nextFence(fence, line);
    if (!fence && !next && (NON_STEP_SECTION_RE.test(line) || HEADING_RE.test(line))) break;
    kept.push(line);
    fence = next;
  }

  while (kept.length > 0) {
    const tail = kept[kept.length - 1];
    if (!tail.trim() || FOOTER_LINE_RE.test(tail)) {
      kept.pop();
    } else {
      break;
    }
  }
  while (kept.length > 0 && !kept[0].trim()) {
    kept.shift();
  }
  return kept.join("\n").trimEnd();
}

function parseExplicitSteps(lines: string[]): { index: number; title: string; body: string }[] {
  const matches: { index: number; title: string; line: number }[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = nextFence(fence, line);
    if (fence || next !== fence) {
      fence = next;
      continue;
    }
    const m = line.match(STEP_HEADING_RE);
    if (m) {
      const num = m[1] ?? m[3] ?? m[5];
      const rawTitle = m[2] ?? m[4] ?? m[6] ?? "";
      matches.push({
        index: Number(num),
        title: rawTitle.trim().replace(/^\*+|\*+$/g, "").trim(),
        line: i,
      });
    }
  }
  if (matches.length < 2) return [];

  return matches.map((cur, i) => {
    const endLine = i + 1 < matches.length ? matches[i + 1].line : lines.length;
    const content = cleanBody(lines.slice(cur.line + 1, endLine));
    return {
      index: cur.index,
      title: cur.title,
      body: content || cur.title,
    };
  });
}

function parseNumberedSteps(lines: string[]): { index: number; title: string; body: string }[] {
  type Marker = { index: number; title: string; line: number; endLine?: number };
  let fence: string | null = null;
  let inIgnored = false;
  let broken = false;
  let current: Marker[] = [];
  let accepted: Marker[] | null = null;

  const closeCurrentOnBoundary = (lineIdx: number) => {
    if (accepted && accepted[accepted.length - 1].endLine === undefined) {
      accepted[accepted.length - 1].endLine = lineIdx;
    }
    if (!accepted && current.length >= 2) {
      current[current.length - 1].endLine = lineIdx;
      accepted = current;
    }
    current = [];
    broken = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = nextFence(fence, line);
    if (fence || next !== fence) {
      fence = next;
      continue;
    }

    const hm = line.match(HEADING_RE);
    if (hm) {
      closeCurrentOnBoundary(i);
      const heading = hm[1].replace(/^\*+|\*+$/g, "").trim();
      inIgnored = IGNORED_HEADING_RE.test(heading);
      continue;
    }

    if (NON_STEP_SECTION_RE.test(line)) {
      closeCurrentOnBoundary(i);
      inIgnored = true;
      continue;
    }

    if (inIgnored || accepted) continue;

    const nm = line.match(NUMBERED_RE);
    if (!nm) continue;

    const num = Number(nm[1]);
    if (!broken && ((current.length === 0 && num === 1) || (current.length > 0 && num === current.length + 1))) {
      current.push({ index: num, title: nm[2].trim(), line: i });
    } else {
      broken = true;
      current = [];
    }
  }

  const seq = accepted ?? (current.length >= 2 ? current : []);
  if (seq.length < 2) return [];

  return seq.map((cur, i) => {
    const endLine = cur.endLine ?? (i + 1 < seq.length ? seq[i + 1].line : lines.length);
    const rest = cleanBody(lines.slice(cur.line + 1, endLine));
    return {
      index: cur.index,
      title: cur.title,
      body: rest ? `${cur.title}\n${rest}` : cur.title,
    };
  });
}

export function parsePlanSteps(planText: string): PlanStep[] {
  if (!planText.trim()) return [];
  const lines = planText.split(/\r?\n/);

  const raw = parseExplicitSteps(lines);
  const candidates = raw.length >= 2 ? raw : parseNumberedSteps(lines);
  const nonEmpty = candidates.filter((s) => s.body.trim().length > 0);
  if (nonEmpty.length < 2) return [];

  const allPlanned = plannedFiles(planText);
  const explicitNoFiles = EXPLICIT_NO_FILES_RE.test(planText);
  return nonEmpty.map((s, i) => {
    const scopeText = `${s.title}\n${s.body}`;
    const declared = extractDeclaredPaths(scopeText);
    const fullInScope = new Set(declaredFullPaths(scopeText));
    const shadowedBases = new Set([...fullInScope].map((p) => p.split("/").pop()!));
    const files = allPlanned.length
      ? allPlanned.filter((f) => {
          const base = f.split("/").pop()!;
          return fullInScope.has(f) || (!shadowedBases.has(base) && declared.has(base));
        })
      : explicitNoFiles
        ? []
        : declaredFullPaths(scopeText);
    return {
      index: i + 1,
      title: s.title,
      body: s.body,
      files,
    };
  });
}

export function formatStepPlanSlice(
  step: PlanStep,
  totalSteps: number,
  completedSteps: readonly string[],
  changedFiles: readonly string[],
): string {
  const title = step.title || `Step ${step.index}`;
  const lines = [
    `CURRENT TASK: Step ${step.index} of ${totalSteps} ONLY (${title})`,
    "Do NOT implement later steps or revert prior work from completed steps.",
    `Completed steps: ${completedSteps.length ? completedSteps.join(", ") : "none"}`,
    `Already changed files: ${changedFiles.length ? changedFiles.join(", ") : "none"}`,
    "",
    step.body,
    "",
    `Files: ${step.files.length ? step.files.join(", ") : "none"}`,
  ];
  return lines.join("\n");
}
