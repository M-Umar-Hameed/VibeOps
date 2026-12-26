import type { Step } from "../../api/chat.js";

export const NODE_W = 132;
export const NODE_H = 32;
export const NODE_GAP = 24;
export const MAX_COLS = 12;

const END_SIZE = 8;
const STEP_X = NODE_W + NODE_GAP;
const STEP_Y = NODE_H + NODE_GAP;
const LABEL_MAX = 16;

export type GraphStep = Step;

export type GraphRun = {
  id: string;
  ticketId: string;
  status: string;
  stage: string;
  attempts?: { stage: string; state: string }[];
  stageTimes?: { stage: string; attempt: number; startedAt: string; endedAt?: string }[];
};

export type GraphState = "running" | "waiting" | "failed" | "ok" | "pending";

export type GraphNode = {
  id: string;
  kind: "step" | "run" | "fold" | "end";
  col: number;
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  title: string;
  state: GraphState;
  stepIds: number[];
  filePath?: string;
  runId?: string;
  ticketId?: string;
  stage?: string;
};

export type GraphEdge = {
  id: string;
  from: string;
  to: string;
  kind: "flow" | "spawn" | "return" | "sendback";
  points: { x: number; y: number }[];
};

export type GraphLayout = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  cols: number;
  rows: number;
  folded: number;
};

export type LayoutInput = {
  steps: readonly GraphStep[];
  runs?: readonly GraphRun[];
  waiting?: ReadonlySet<number>;
  expanded?: boolean;
};

const READ_TOOLS = new Set(["Read", "Grep", "Glob", "read_file", "list_files", "search"]);
const CMD_TOOLS = new Set(["Bash", "bash", "powershell", "run"]);
const FILE_TOOLS = new Set(["Read", "read_file", "Edit", "edit_file", "Write", "write_file"]);
const READ_BASE: Record<string, string> = { Grep: "Search", search: "Search", Glob: "List", list_files: "List" };
const RUN_STAGES = ["plan", "work", "checks", "review", "promote"] as const;
const STAGE_LABELS: Record<string, string> = {
  plan: "Plan",
  work: "Work",
  checks: "Checks",
  review: "Review",
  promote: "Promote",
};
const FAILED_STATES = new Set(["failed", "rejected", "error", "stopped", "interrupted"]);
const OK_STATES = new Set(["ok", "passed", "done", "completed"]);

const bareTool = (name: string) => name.replace(/^mcp__.+?__/, "");

export function waitingStepIds(
  steps: readonly GraphStep[],
  questions: readonly { status: string; turnId: string; tool: string }[],
  turnId: string | null,
): Set<number> {
  const waiting = new Set<number>();
  if (!turnId) return waiting;
  for (const q of questions) {
    if (q.status !== "open" || q.turnId !== turnId) continue;
    const target = bareTool(q.tool).toLowerCase();
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (s.state === "running" && bareTool(s.name).toLowerCase() === target) {
        waiting.add(s.id);
        break;
      }
    }
  }
  return waiting;
}

function inputRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function commandKey(step: GraphStep): string | null {
  if (!CMD_TOOLS.has(bareTool(step.name))) return null;
  const cmd = inputRecord(step.input).command;
  if (typeof cmd !== "string") return null;
  const words = cmd.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  return words.length ? words.join(" ") : null;
}

function filePathOf(step: GraphStep): string | undefined {
  if (!FILE_TOOLS.has(bareTool(step.name))) return undefined;
  const rec = inputRecord(step.input);
  return (typeof rec.file_path === "string" && rec.file_path) || (typeof rec.path === "string" && rec.path) || undefined;
}

export function shortLabel(text: string, max = LABEL_MAX): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function mergeState(steps: readonly GraphStep[], waiting: ReadonlySet<number>): GraphState {
  if (steps.some((s) => s.state === "failed")) return "failed";
  if (steps.some((s) => waiting.has(s.id))) return "waiting";
  if (steps.some((s) => s.state === "running")) return "running";
  return "ok";
}

function stepLabel(step: GraphStep): { label: string; title: string } {
  const tool = bareTool(step.name);
  const rec = inputRecord(step.input);
  if (READ_TOOLS.has(tool)) {
    const val = [rec.file_path, rec.path, rec.pattern].find((x) => typeof x === "string" && x) as string | undefined;
    const base = READ_BASE[tool] ?? "Read";
    const full = val ? `${base} ${val}` : base;
    return { label: shortLabel(full), title: full };
  }
  const cmd = commandKey(step);
  if (cmd) return { label: shortLabel(cmd), title: String(rec.command).trim() };
  const path = filePathOf(step);
  const full = path ? `${tool} ${path}` : step.name;
  return { label: shortLabel(full), title: full };
}

type MergedGroup = {
  steps: GraphStep[];
  title: string;
  label: string;
  filePath?: string;
};

function mergeKey(step: GraphStep): { key: string; summary: (n: number) => string; isRead: boolean } | null {
  if (READ_TOOLS.has(bareTool(step.name))) {
    return { key: "read", summary: (n) => `Read ${n} files`, isRead: true };
  }
  const cmd = commandKey(step);
  if (cmd) {
    return { key: `cmd:${cmd}`, summary: (n) => `${cmd}, ${n} times`, isRead: false };
  }
  return null;
}

function mergeSteps(steps: readonly GraphStep[]): MergedGroup[] {
  const groups: MergedGroup[] = [];
  let i = 0;
  while (i < steps.length) {
    const cur = steps[i];
    const mk = mergeKey(cur);
    if (!mk) {
      const { label, title } = stepLabel(cur);
      groups.push({ steps: [cur], label, title, filePath: filePathOf(cur) });
      i++;
      continue;
    }
    let j = i + 1;
    while (j < steps.length && mergeKey(steps[j])?.key === mk.key) j++;
    const chunk = steps.slice(i, j);
    if (chunk.length > 1) {
      const title = mk.summary(chunk.length);
      groups.push({
        steps: chunk,
        label: shortLabel(title),
        title,
        ...(mk.isRead ? { filePath: filePathOf(chunk[chunk.length - 1]) } : {}),
      });
    } else {
      const { label, title } = stepLabel(cur);
      groups.push({ steps: chunk, label, title, filePath: filePathOf(cur) });
    }
    i = j;
  }
  return groups;
}

function makeNode(base: Omit<GraphNode, "x" | "y" | "w" | "h">): GraphNode {
  if (base.kind === "end") {
    return {
      ...base,
      x: base.col * STEP_X,
      y: base.row * STEP_Y + (NODE_H - END_SIZE) / 2,
      w: END_SIZE,
      h: END_SIZE,
    };
  }
  return { ...base, x: base.col * STEP_X, y: base.row * STEP_Y, w: NODE_W, h: NODE_H };
}

// Orthogonal edge routing: strictly inside gap columns/rows so no segment crosses a node interior.
function routeEdge(from: GraphNode, to: GraphNode, kind: GraphEdge["kind"], id: string): GraphEdge {
  if (kind === "sendback") {
    const x1 = from.x + from.w / 2;
    const x2 = to.x + to.w / 2;
    const yBot = from.y + from.h;
    const yLoop = yBot + NODE_GAP / 2;
    return {
      id,
      from: from.id,
      to: to.id,
      kind,
      points: [
        { x: x1, y: yBot },
        { x: x1, y: yLoop },
        { x: x2, y: yLoop },
        { x: x2, y: yBot },
      ],
    };
  }
  const x1 = from.x + from.w;
  const y1 = from.y + from.h / 2;
  const x2 = to.x;
  const y2 = to.y + to.h / 2;
  if (from.row === to.row) {
    return { id, from: from.id, to: to.id, kind, points: [{ x: x1, y: y1 }, { x: x2, y: y2 }] };
  }
  const xm = from.x + from.w + NODE_GAP / 2;
  return {
    id,
    from: from.id,
    to: to.id,
    kind,
    points: [
      { x: x1, y: y1 },
      { x: xm, y: y1 },
      { x: xm, y: y2 },
      { x: x2, y: y2 },
    ],
  };
}

function normalizeStageState(raw: string | undefined): GraphState {
  if (!raw) return "pending";
  if (raw === "running" || raw === "in_progress") return "running";
  if (FAILED_STATES.has(raw)) return "failed";
  if (raw === "waiting") return "waiting";
  if (OK_STATES.has(raw)) return "ok";
  return "pending";
}

function buildRunStages(run: GraphRun): { stage: string; state: GraphState; sendBackAfter?: boolean }[] {
  const fromAttempts = run.attempts?.length
    ? run.attempts.map((a) => ({ stage: a.stage.toLowerCase(), state: normalizeStageState(a.state) }))
    : run.stageTimes?.length
      ? [...run.stageTimes]
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.attempt - b.attempt)
          .map((t) => ({ stage: t.stage.toLowerCase(), state: (t.endedAt ? "ok" : "running") as GraphState }))
      : null;

  if (fromAttempts) {
    const out: { stage: string; state: GraphState; sendBackAfter?: boolean }[] = fromAttempts.map((cur, i) => ({
      ...cur,
      sendBackAfter: cur.stage === "review" && fromAttempts[i + 1]?.stage === "work",
    }));
    const last = out[out.length - 1];
    // Continue a rejected/failed review row with Promote so the row ends consistently.
    if (out.length && last.stage !== "promote") {
      const seen = new Set(out.map((s) => s.stage));
      const startIdx = RUN_STAGES.indexOf(last.stage as (typeof RUN_STAGES)[number]);
      if (startIdx >= 0) {
        for (let i = startIdx + 1; i < RUN_STAGES.length; i++) {
          const st = RUN_STAGES[i];
          if (seen.has(st) && st !== "promote") continue;
          out.push({ stage: st, state: st === "promote" && run.status === "passed" ? "ok" : "pending" });
        }
      }
    }
    if (!out.some((s) => s.sendBackAfter)) {
      const revIdx = out.findIndex((s) => s.stage === "review" && s.state === "failed");
      if (revIdx >= 0 && run.attempts?.some((a) => a.stage === "review" && (FAILED_STATES.has(a.state) || a.state === "sendback"))) {
        out[revIdx] = { ...out[revIdx], sendBackAfter: true };
      }
    }
    return out;
  }

  const curIdx = RUN_STAGES.indexOf(run.stage.toLowerCase() as (typeof RUN_STAGES)[number]);
  const activeIdx = curIdx >= 0 ? curIdx : 0;
  const failed = FAILED_STATES.has(run.status);
  return RUN_STAGES.map((stage, i) => {
    let state: GraphState = "pending";
    if (run.status === "passed") state = stage === "promote" ? "pending" : "ok";
    else if (run.status === "running") state = i < activeIdx ? "ok" : i === activeIdx ? "running" : "pending";
    else if (failed) state = i < activeIdx ? "ok" : i === activeIdx ? "failed" : "pending";
    return { stage, state };
  });
}

const maxRows = (list: readonly GraphNode[]) => list.reduce((m, n) => Math.max(m, n.row + 1), 0);

export function layoutGraph(input: LayoutInput): GraphLayout {
  const { steps, runs = [], waiting = new Set<number>(), expanded = false } = input;
  const nodes: GraphNode[] = [];
  const rawEdges: { from: GraphNode; to: GraphNode; kind: GraphEdge["kind"] }[] = [];

  const childrenByParent = new Map<number, GraphStep[]>();
  const stepById = new Set(steps.map((s) => s.id));
  const parentOrder = new Map<number, number>();
  steps.forEach((s, idx) => parentOrder.set(s.id, idx));

  const rootSteps: GraphStep[] = [];
  for (const s of steps) {
    if (s.parent !== undefined && stepById.has(s.parent)) {
      const list = childrenByParent.get(s.parent) ?? [];
      list.push(s);
      childrenByParent.set(s.parent, list);
    } else {
      rootSteps.push(s);
    }
  }

  const helperRows = new Map<number, GraphNode[]>();
  const rootNodes: GraphNode[] = [];
  let nextRow = 1;
  let cursorCol = 0;

  const placeHelperSubtree = (parentNode: GraphNode, parentStepId: number) => {
    const kids = childrenByParent.get(parentStepId);
    if (!kids?.length) return;
    const row = nextRow++;
    const hNodes: GraphNode[] = [];
    let col = parentNode.col + 1;
    for (const k of kids) {
      const { label, title } = stepLabel(k);
      const hNode = makeNode({
        id: `step-${k.id}`,
        kind: "step",
        col,
        row,
        label,
        title,
        state: mergeState([k], waiting),
        stepIds: [k.id],
        filePath: filePathOf(k),
      });
      nodes.push(hNode);
      rawEdges.push({ from: hNodes[hNodes.length - 1] ?? parentNode, to: hNode, kind: hNodes.length ? "flow" : "spawn" });
      hNodes.push(hNode);
      col++;
    }
    helperRows.set(parentStepId, hNodes);
    kids.forEach((k, idx) => placeHelperSubtree(hNodes[idx], k.id));
  };

  for (const g of mergeSteps(rootSteps)) {
    // Push the next agent node past any already-placed helper whose steps preceded this group in input order.
    const firstIdx = Math.min(...g.steps.map((s) => parentOrder.get(s.id) ?? 0));
    for (const hNodes of helperRows.values()) {
      const lastKidIdx = Math.max(...hNodes.flatMap((n) => n.stepIds.map((id) => parentOrder.get(id) ?? 0)));
      const endCol = hNodes[hNodes.length - 1].col;
      if (lastKidIdx < firstIdx && cursorCol <= endCol) cursorCol = endCol + 1;
    }
    const id = g.steps.length === 1 ? `step-${g.steps[0].id}` : `step-${g.steps[0].id}-${g.steps[g.steps.length - 1].id}`;
    const node = makeNode({
      id,
      kind: "step",
      col: cursorCol,
      row: 0,
      label: g.label,
      title: g.title,
      state: mergeState(g.steps, waiting),
      stepIds: g.steps.map((s) => s.id),
      filePath: g.filePath,
    });
    nodes.push(node);
    if (rootNodes.length) rawEdges.push({ from: rootNodes[rootNodes.length - 1], to: node, kind: "flow" });
    rootNodes.push(node);
    cursorCol++;
    // Place helpers spawned by any step in this node immediately so concurrent siblings land on rows 1, 2, ...
    for (const s of g.steps) placeHelperSubtree(node, s.id);
  }

  // Ended helpers return to the first row-0 node strictly right of their last node, or to a small row-0 end point.
  const endNodes = new Map<number, GraphNode>();
  for (const hNodes of helperRows.values()) {
    if (hNodes.some((n) => n.state === "running" || n.state === "waiting")) continue;
    const last = hNodes[hNodes.length - 1];
    let target = rootNodes.find((rn) => rn.col > last.col);
    if (!target) {
      const endCol = last.col + 1;
      target = endNodes.get(endCol);
      if (!target) {
        target = makeNode({ id: `end-${endCol}`, kind: "end", col: endCol, row: 0, label: "", title: "", state: "ok", stepIds: [] });
        endNodes.set(endCol, target);
        nodes.push(target);
      }
    }
    rawEdges.push({ from: last, to: target, kind: "return" });
  }

  // Forge runs start one column after the turn's last real step, one row per run.
  const stepNodes = nodes.filter((n) => n.kind !== "end");
  const runStartCol = stepNodes.length ? Math.max(...stepNodes.map((n) => n.col)) + 1 : 0;

  for (const run of runs) {
    const row = nextRow++;
    const stages = buildRunStages(run);
    const runNodes: GraphNode[] = [];
    let lastWork: GraphNode | null = null;
    for (let i = 0; i < stages.length; i++) {
      const st = stages[i];
      const text = STAGE_LABELS[st.stage] ?? st.stage;
      const rNode = makeNode({
        id: `run-${run.id}-${i}-${st.stage}`,
        kind: "run",
        col: runStartCol + i,
        row,
        label: shortLabel(text),
        title: `${text} (${run.id})`,
        state: st.state,
        stepIds: [],
        runId: run.id,
        ticketId: run.ticketId,
        stage: st.stage,
      });
      nodes.push(rNode);
      if (runNodes.length) rawEdges.push({ from: runNodes[runNodes.length - 1], to: rNode, kind: "flow" });
      runNodes.push(rNode);
      if (st.stage === "work") lastWork = rNode;
      if (st.sendBackAfter && lastWork) rawEdges.push({ from: rNode, to: lastWork, kind: "sendback" });
    }
  }

  const totalCols = nodes.reduce((m, n) => Math.max(m, n.col + 1), 0);

  if (!expanded && totalCols > MAX_COLS) {
    const cutoff = totalCols - (MAX_COLS - 1);
    const hidden = nodes.filter((n) => n.col < cutoff);
    const visible = nodes
      .filter((n) => n.col >= cutoff && (n.kind !== "end" || rawEdges.some((e) => e.to.id === n.id && e.from.col >= cutoff)))
      .map((n) => makeNode({ ...n, col: n.col - cutoff + 1 }));
    const hiddenCount = hidden.filter((n) => n.kind !== "end").length;
    const foldNode = makeNode({
      id: "fold",
      kind: "fold",
      col: 0,
      row: 0,
      label: `${hiddenCount} earlier`,
      title: `Show ${hiddenCount} earlier items`,
      state: "ok",
      stepIds: hidden.flatMap((n) => n.stepIds),
    });
    const visibleById = new Map(visible.map((n) => [n.id, n]));
    const finalNodes = [foldNode, ...visible];

    // Re-route boundary edges through fold -> leftmost visible node on each row so no segment crosses a node.
    const rowLeftmost = new Map<number, GraphNode>();
    for (const v of visible) {
      if (v.kind === "end") continue;
      const cur = rowLeftmost.get(v.row);
      if (!cur || v.col < cur.col) rowLeftmost.set(v.row, v);
    }
    const finalEdges: GraphEdge[] = [];
    const seenEdge = new Set<string>();
    const pushEdge = (from: GraphNode, to: GraphNode, kind: GraphEdge["kind"]) => {
      const key = `${from.id}->${to.id}:${kind}`;
      if (seenEdge.has(key)) return;
      seenEdge.add(key);
      finalEdges.push(routeEdge(from, to, kind, `e-${finalEdges.length}`));
    };
    for (const e of rawEdges) {
      const vf = visibleById.get(e.from.id);
      const vt = visibleById.get(e.to.id);
      if (vf && vt) pushEdge(vf, vt, e.kind);
      else if (!vf && vt) {
        const entry = rowLeftmost.get(vt.row);
        if (entry) pushEdge(foldNode, entry, entry.row === 0 ? "flow" : "spawn");
      }
    }

    return { nodes: finalNodes, edges: finalEdges, cols: MAX_COLS, rows: maxRows(finalNodes), folded: hiddenCount };
  }

  const edges = rawEdges.map((e, i) => routeEdge(e.from, e.to, e.kind, `e-${i}`));
  return { nodes, edges, cols: totalCols, rows: maxRows(nodes), folded: 0 };
}
