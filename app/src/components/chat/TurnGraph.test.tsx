import { expect, test, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { COL_GAP, layoutGraph, MAX_ROWS, NODE_H, NODE_W, ROW_GAP, waitingStepIds, type GraphEdge, type GraphNode, type GraphRun, type GraphStep } from "./layoutGraph.js";
import { TurnGraph } from "./TurnGraph.js";

const step = (id: number, name = "Tool", input: unknown = {}, extra: Partial<GraphStep> = {}): GraphStep => ({
  id,
  name,
  input,
  state: "ok",
  summary: "",
  ...extra,
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Strict interior intersection test between axis-aligned segment and node rectangle.
function segmentCrossesNode(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  n: GraphNode,
): boolean {
  const eps = 1e-6;
  const xMin = Math.min(p1.x, p2.x);
  const xMax = Math.max(p1.x, p2.x);
  const yMin = Math.min(p1.y, p2.y);
  const yMax = Math.max(p1.y, p2.y);
  if (Math.abs(p1.y - p2.y) < eps) {
    const y = p1.y;
    return y > n.y + eps && y < n.y + n.h - eps && xMax > n.x + eps && xMin < n.x + n.w - eps;
  }
  const x = p1.x;
  return x > n.x + eps && x < n.x + n.w - eps && yMax > n.y + eps && yMin < n.y + n.h - eps;
}

function assertCleanLayout(nodes: GraphNode[], edges: GraphEdge[]) {
  const places = new Set<string>();
  for (const n of nodes) {
    const key = `${n.col},${n.row}`;
    expect(places.has(key), `duplicate place ${key}`).toBe(false);
    places.add(key);
  }
  for (const e of edges) {
    for (let i = 0; i < e.points.length - 1; i++) {
      const p1 = e.points[i];
      const p2 = e.points[i + 1];
      for (const n of nodes) {
        expect(segmentCrossesNode(p1, p2, n), `edge ${e.id} (${e.from}->${e.to}) crosses ${n.id}`).toBe(false);
      }
    }
  }
}

test("layoutGraph places a turn of 5 steps in 5 rows", () => {
  const steps = [1, 2, 3, 4, 5].map((id) => step(id, `Step${id}`));
  const g = layoutGraph({ steps });
  expect(g.nodes).toHaveLength(5);
  expect(g.nodes.map((n) => n.row)).toEqual([0, 1, 2, 3, 4]);
  expect(g.nodes.every((n) => n.col === 0)).toBe(true);
  expect(g.edges).toHaveLength(4);
  for (const e of g.edges) {
    expect(e.points).toHaveLength(2);
    expect(e.points[0].x).toBe(e.points[1].x);
  }
  expect(g.cols).toBe(1);
  expect(g.rows).toBe(5);
  expect(g.folded).toBe(0);
});

test("layoutGraph folds consecutive reading steps and repeated commands", () => {
  const reads = [1, 2, 3, 4, 5, 6, 7].map((id) => step(id, "Read", { file_path: `f${id}.ts` }));
  const g = layoutGraph({ steps: reads });
  expect(g.nodes).toHaveLength(1);
  expect(g.rows).toBe(1);
  expect(g.nodes[0].row).toBe(0);
  expect(g.nodes[0].label).toBe("Read 7 files");
  expect(g.nodes[0].title).toBe("Read 7 files");
  expect(g.nodes[0].stepIds).toEqual([1, 2, 3, 4, 5, 6, 7]);

  const cmds = [
    step(10, "Bash", { command: "npm test src/a.ts" }),
    step(11, "Bash", { command: "npm test src/b.ts" }),
    step(12, "Bash", { command: "npm test src/c.ts" }),
  ];
  const gc = layoutGraph({ steps: cmds });
  expect(gc.nodes).toHaveLength(1);
  expect(gc.rows).toBe(1);
  expect(gc.nodes[0].title).toBe("npm test, 3 times");
});

test("layoutGraph places two helper agents at the same time on columns 1 and 2", () => {
  const steps: GraphStep[] = [
    step(1, "Task"),
    step(2, "Edit", { path: "a.ts" }, { parent: 1 }),
    step(3, "Edit", { path: "b.ts" }, { parent: 1 }),
    step(4, "Task"),
    step(5, "Edit", { path: "c.ts" }, { parent: 4 }),
    step(6, "Done"),
  ];
  const g = layoutGraph({ steps });
  const caller1 = g.nodes.find((n) => n.stepIds.includes(1))!;
  const caller2 = g.nodes.find((n) => n.stepIds.includes(4))!;
  const h1 = g.nodes.find((n) => n.stepIds.includes(2))!;
  const h2 = g.nodes.find((n) => n.stepIds.includes(5))!;
  expect(h1.col).toBe(1);
  expect(h2.col).toBe(2);
  expect(h1.row).toBe(caller1.row + 1);
  expect(h2.row).toBe(caller2.row + 1);
  const spawns = g.edges.filter((e) => e.kind === "spawn");
  expect(spawns).toHaveLength(2);
  for (const e of spawns) expect(e.points).toHaveLength(3);
  const returns = g.edges.filter((e) => e.kind === "return");
  expect(returns).toHaveLength(2);
  for (const e of returns) expect(e.points).toHaveLength(3);
  assertCleanLayout(g.nodes, g.edges);
});

test("layoutGraph lays out a Forge run with one send back", () => {
  const steps = [step(1, "Ask")];
  const runs: GraphRun[] = [{
    id: "run-1",
    ticketId: "t-1",
    status: "passed",
    stage: "review",
    attempts: [
      { stage: "plan", state: "ok" },
      { stage: "work", state: "ok" },
      { stage: "checks", state: "ok" },
      { stage: "review", state: "failed" },
      { stage: "work", state: "ok" },
      { stage: "checks", state: "ok" },
      { stage: "review", state: "ok" },
    ],
  }];
  const g = layoutGraph({ steps, runs });
  const runNodes = g.nodes.filter((n) => n.kind === "run").sort((a, b) => a.row - b.row);
  expect(runNodes.every((n) => n.col === 1)).toBe(true);
  expect(runNodes[0].row).toBe(1);
  expect(runNodes.map((n) => n.stage)).toEqual(["plan", "work", "checks", "review", "work", "checks", "review", "promote"]);
  const back = g.edges.filter((e) => e.kind === "sendback");
  expect(back).toHaveLength(1);
  expect(back[0].from).toBe(runNodes[3].id);
  expect(back[0].to).toBe(runNodes[1].id);
  expect(back[0].points).toHaveLength(4);
  expect(back[0].points[1].x).toBe(runNodes[3].x + runNodes[3].w + COL_GAP / 2);
  expect(back[0].points[2].x).toBe(runNodes[3].x + runNodes[3].w + COL_GAP / 2);
  assertCleanLayout(g.nodes, g.edges);
});

test("layoutGraph folds more than 40 rows and unfolds when expanded", () => {
  const steps = Array.from({ length: 45 }, (_, i) => step(i + 1, `Action${i + 1}`));
  const folded = layoutGraph({ steps });
  expect(folded.rows).toBe(MAX_ROWS);
  expect(folded.folded).toBe(6);
  expect(folded.nodes[0].kind).toBe("fold");
  expect(folded.nodes[0].label).toBe("6 earlier");
  expect(folded.nodes[0].row).toBe(0);
  expect(folded.nodes).toHaveLength(40);
  assertCleanLayout(folded.nodes, folded.edges);

  const open = layoutGraph({ steps, expanded: true });
  expect(open.folded).toBe(0);
  expect(open.rows).toBe(45);
  expect(open.nodes).toHaveLength(45);
  expect(open.nodes.some((n) => n.kind === "fold")).toBe(false);
  assertCleanLayout(open.nodes, open.edges);
});

test("no two nodes share a place and no edge crosses a node across 200 random turns", () => {
  const rng = mulberry32(42);
  const tools = ["Read", "Grep", "Glob", "Edit", "Bash", "Write", "Custom"];
  const states: GraphStep["state"][] = ["ok", "running", "failed"];

  for (let t = 0; t < 200; t++) {
    const count = 1 + Math.floor(rng() * 28);
    const steps: GraphStep[] = [];
    const rootIds: number[] = [];
    for (let i = 1; i <= count; i++) {
      const tool = tools[Math.floor(rng() * tools.length)];
      const input = tool === "Bash"
        ? { command: rng() < 0.5 ? "npm test a" : "git status" }
        : { file_path: `src/f${i}.ts` };
      const parent = rootIds.length > 0 && rng() < 0.25
        ? rootIds[Math.floor(rng() * rootIds.length)]
        : undefined;
      steps.push(step(i, tool, input, { state: states[Math.floor(rng() * states.length)], parent }));
      if (parent === undefined) rootIds.push(i);
    }
    const runCount = Math.floor(rng() * 3);
    const runs: GraphRun[] = Array.from({ length: runCount }, (_, r) => {
      const sendBack = rng() < 0.5;
      return {
        id: `r-${t}-${r}`,
        ticketId: `t-${t}-${r}`,
        status: sendBack ? "passed" : rng() < 0.5 ? "running" : "failed",
        stage: sendBack ? "review" : "work",
        ...(sendBack ? {
          attempts: [
            { stage: "plan", state: "ok" },
            { stage: "work", state: "ok" },
            { stage: "checks", state: "ok" },
            { stage: "review", state: "failed" },
            { stage: "work", state: "ok" },
            { stage: "checks", state: "ok" },
            { stage: "review", state: "ok" },
          ],
        } : {}),
      };
    });
    const waiting = new Set<number>();
    for (const s of steps) if (s.state === "running" && rng() < 0.4) waiting.add(s.id);

    const folded = layoutGraph({ steps, runs, waiting });
    assertCleanLayout(folded.nodes, folded.edges);
    const expanded = layoutGraph({ steps, runs, waiting, expanded: true });
    assertCleanLayout(expanded.nodes, expanded.edges);
  }
});

test("click and keyboard navigation work with roving tabindex and accessible state names", () => {
  const onOpen = vi.fn();
  const steps: GraphStep[] = [
    step(1, "VeryLongToolNameThatExceeds", {}, { state: "ok" }),
    step(2, "WaitStep", {}, { state: "running" }),
    step(3, "Helper", {}, { state: "failed", parent: 1 }),
  ];
  const waiting = new Set([2]);
  const { container } = render(<TurnGraph steps={steps} waiting={waiting} onOpen={onOpen} />);

  expect(container.querySelector("[style]")).toBeNull();

  const buttons = screen.getAllByRole("button");
  expect(buttons).toHaveLength(3);
  expect(buttons.filter((b) => b.getAttribute("tabindex") === "0")).toHaveLength(1);
  expect(buttons[0]).toHaveAttribute("aria-label", expect.stringContaining("done"));
  expect(buttons[0].querySelector("title")?.textContent).toBe("VeryLongToolNameThatExceeds");
  expect(buttons[0].textContent).toContain("...");

  const waitBtn = screen.getByRole("button", { name: /waiting for you/ });
  const failBtn = screen.getByRole("button", { name: /failed/ });

  buttons[0].focus();
  fireEvent.keyDown(buttons[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(waitBtn);
  expect(waitBtn).toHaveAttribute("tabindex", "0");
  expect(buttons[0]).toHaveAttribute("tabindex", "-1");

  fireEvent.keyDown(waitBtn, { key: "ArrowUp" });
  expect(document.activeElement).toBe(buttons[0]);

  fireEvent.keyDown(buttons[0], { key: "ArrowRight" });
  expect(document.activeElement).toBe(failBtn);

  fireEvent.keyDown(failBtn, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(buttons[0]);

  fireEvent.keyDown(failBtn, { key: "Enter" });
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen.mock.calls[0][0].stepIds).toEqual([3]);

  fireEvent.click(waitBtn);
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(onOpen.mock.calls[1][0].stepIds).toEqual([2]);
});

test("clicking fold node unfolds earlier rows", () => {
  const steps = Array.from({ length: 45 }, (_, i) => step(i + 1, `S${i + 1}`));
  render(<TurnGraph steps={steps} />);
  const foldBtn = screen.getByRole("button", { name: /6 earlier/ });
  fireEvent.click(foldBtn);
  expect(screen.queryByRole("button", { name: /6 earlier/ })).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(45);
});

test("live growing scrolls to bottom unless user scrolled up", () => {
  const initial = [step(1, "One"), step(2, "Two")];
  const { rerender } = render(<TurnGraph steps={initial} />);
  const scroller = screen.getByTestId("turn-graph-scroll");
  Object.defineProperty(scroller, "scrollHeight", { value: 1000, configurable: true });
  Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
  scroller.scrollTop = 0;

  rerender(<TurnGraph steps={[...initial, step(3, "Three")]} />);
  expect(screen.getByRole("button", { name: /Three/ })).toBeInTheDocument();
  expect(scroller.scrollTop).toBe(600);

  // User scrolls up: next step must not pull scrollTop back down.
  scroller.scrollTop = 50;
  fireEvent.scroll(scroller);
  rerender(<TurnGraph steps={[...initial, step(3, "Three"), step(4, "Four")]} />);
  expect(screen.getByRole("button", { name: /Four/ })).toBeInTheDocument();
  expect(scroller.scrollTop).toBe(50);
});

test("ended helper without a later agent node returns to an end point in col 0; running helper has no return line", () => {
  const endedSteps: GraphStep[] = [
    step(1, "Task"),
    step(2, "Edit", { path: "a.ts" }, { parent: 1, state: "ok" }),
    step(3, "Edit", { path: "b.ts" }, { parent: 1, state: "ok" }),
  ];
  const ended = layoutGraph({ steps: endedSteps });
  const returns = ended.edges.filter((e) => e.kind === "return");
  expect(returns).toHaveLength(1);
  const lastHelper = ended.nodes.find((n) => n.stepIds.includes(3))!;
  const endNode = ended.nodes.find((n) => n.id === returns[0].to)!;
  expect(endNode.kind).toBe("end");
  expect(endNode.col).toBe(0);
  expect(endNode.row).toBe(lastHelper.row + 1);
  const tip = returns[0].points[returns[0].points.length - 1];
  expect(tip).toEqual({ x: (NODE_W + endNode.w) / 2, y: (lastHelper.row + 1) * (NODE_H + ROW_GAP) + endNode.h / 2 });
  assertCleanLayout(ended.nodes, ended.edges);

  const runningSteps: GraphStep[] = [
    step(1, "Task"),
    step(2, "Edit", { path: "a.ts" }, { parent: 1, state: "running" }),
    step(3, "Later", {}, { state: "ok" }),
  ];
  const running = layoutGraph({ steps: runningSteps });
  expect(running.edges.filter((e) => e.kind === "return")).toHaveLength(0);
  expect(running.nodes.some((n) => n.kind === "end")).toBe(false);
  assertCleanLayout(running.nodes, running.edges);

  // Ended helper renders its end point as a non-button dot.
  render(<TurnGraph steps={endedSteps} />);
  expect(screen.getAllByRole("button")).toHaveLength(3);
});

test("thinking gets no node and leaves no marker on the next step", () => {
  const steps: GraphStep[] = [
    step(1, "Read", { file_path: "a.ts" }),
    step(2, "thinking"),
    step(3, "Edit", { path: "a.ts" }),
  ];
  const g = layoutGraph({ steps });
  expect(g.nodes).toHaveLength(2);
  expect(g.nodes.some((n) => n.label.toLowerCase().includes("thinking"))).toBe(false);
  expect(g.edges).toHaveLength(1);
  expect(g.edges[0].from).toBe(g.nodes[0].id);
  expect(g.edges[0].to).toBe(g.nodes[1].id);
  expect(g.edges[0].kind).toBe("flow");
  expect(g.edges[0].points).toHaveLength(2);
  assertCleanLayout(g.nodes, g.edges);
});

test("waitingStepIds marks only the newest running step of the open question's tool and turn", () => {
  const steps: GraphStep[] = [
    step(1, "Read", { path: "a.ts" }, { state: "running" }),
    step(2, "Bash", { command: "npm test" }, { state: "running" }),
    step(3, "mcp__chat__Bash", { command: "npm run build" }, { state: "running" }),
    step(4, "Edit", { path: "b.ts" }, { state: "running" }),
    step(5, "Bash", { command: "git status" }, { state: "ok" }),
  ];
  const questions = [
    { status: "open", turnId: "t1", tool: "Bash" },
    { status: "open", turnId: "t2", tool: "Edit" },
    { status: "once", turnId: "t1", tool: "Read" },
  ];
  expect([...waitingStepIds(steps, questions, "t1")]).toEqual([3]);
  expect([...waitingStepIds(steps, questions, null)]).toEqual([]);

  render(<TurnGraph steps={steps} waiting={waitingStepIds(steps, questions, "t1")} />);
  expect(screen.getAllByRole("button", { name: /waiting for you/ })).toHaveLength(1);
});
