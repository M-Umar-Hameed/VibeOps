import { useEffect, useMemo, useRef, useState } from "react";
import {
  layoutGraph,
  NODE_GAP,
  NODE_H,
  NODE_W,
  type GraphNode,
  type GraphRun,
  type GraphState,
  type GraphStep,
} from "./layoutGraph.js";

const PAD = 12;

const STATE_WORDS: Record<GraphState, string> = {
  running: "running",
  waiting: "waiting for you",
  failed: "failed",
  ok: "done",
  pending: "pending",
};

const RECT_CLASS: Record<GraphState, string> = {
  running: "fill-surface-container-highest stroke-on-surface-variant",
  waiting: "fill-surface-container stroke-primary-fixed-dim",
  failed: "fill-error-container stroke-error",
  ok: "fill-surface-container stroke-outline-variant",
  pending: "fill-surface-container stroke-outline-variant/60",
};

const TEXT_CLASS: Record<GraphState, string> = {
  running: "fill-on-surface",
  waiting: "fill-primary-fixed-dim text-primary-fixed-dim",
  failed: "fill-error text-error",
  ok: "fill-on-surface-variant",
  pending: "fill-outline",
};

export function TurnGraph({
  steps,
  runs,
  waiting,
  onOpen,
}: {
  steps: readonly GraphStep[];
  runs?: readonly GraphRun[];
  waiting?: ReadonlySet<number>;
  onOpen?: (node: GraphNode) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const atEndRef = useRef(true);
  const nodeRefs = useRef<Map<string, SVGGElement>>(new Map());

  const layout = useMemo(
    () => layoutGraph({ steps, runs, waiting, expanded }),
    [steps, runs, waiting, expanded],
  );

  const ordered = useMemo(
    () => layout.nodes.filter((n) => n.kind !== "end").sort((a, b) => a.row - b.row || a.col - b.col),
    [layout.nodes],
  );

  const focusedId = ordered.some((n) => n.id === activeId) ? activeId : ordered[0]?.id ?? null;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !atEndRef.current) return;
    el.scrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  }, [layout.nodes.length, layout.cols]);

  if (!layout.nodes.length) return null;

  const hasSendBack = layout.edges.some((e) => e.kind === "sendback");
  const svgW = layout.nodes.reduce((m, n) => Math.max(m, n.x + n.w), NODE_W) + PAD * 2;
  const svgH = Math.max(NODE_H, layout.rows * NODE_H + Math.max(0, layout.rows - 1) * NODE_GAP) + PAD * 2 + (hasSendBack ? NODE_GAP : 0);

  const activate = (node: GraphNode) => {
    if (node.kind === "fold") {
      setExpanded(true);
      return;
    }
    onOpen?.(node);
  };

  const moveFocus = (from: GraphNode, key: string): GraphNode | undefined => {
    const idx = ordered.findIndex((n) => n.id === from.id);
    if (key === "ArrowRight") {
      return ordered.find((n) => n.row === from.row && n.col > from.col) ?? ordered[idx + 1];
    }
    if (key === "ArrowLeft") {
      return [...ordered].reverse().find((n) => n.row === from.row && n.col < from.col) ?? ordered[idx - 1];
    }
    if (key === "ArrowDown") {
      const below = ordered.filter((n) => n.row > from.row);
      below.sort((a, b) => Math.abs(a.col - from.col) - Math.abs(b.col - from.col) || a.row - b.row);
      return below[0];
    }
    if (key === "ArrowUp") {
      const above = ordered.filter((n) => n.row < from.row);
      above.sort((a, b) => Math.abs(a.col - from.col) - Math.abs(b.col - from.col) || b.row - a.row);
      return above[0];
    }
    return undefined;
  };

  return (
    <div
      ref={scrollRef}
      data-testid="turn-graph-scroll"
      onScroll={(e) => {
        const el = e.currentTarget;
        atEndRef.current = el.scrollWidth - el.scrollLeft - el.clientWidth <= 8;
      }}
      className="flex-1 min-h-0 overflow-auto p-3"
    >
      <svg
        role="group"
        aria-label="Work graph"
        width={svgW}
        height={svgH}
        viewBox={`${-PAD} ${-PAD} ${svgW} ${svgH}`}
        className="block"
      >
        <g aria-hidden="true">
          {layout.edges.map((edge) => (
            <polyline
              key={edge.id}
              points={edge.points.map((p) => `${p.x},${p.y}`).join(" ")}
              fill="none"
              strokeWidth={1.5}
              className={edge.kind === "sendback" ? "stroke-primary-fixed-dim" : "stroke-outline-variant"}
            />
          ))}
        </g>
        {layout.nodes.map((node) => {
          if (node.kind === "end") {
            return (
              <circle
                key={node.id}
                aria-hidden="true"
                cx={node.x + node.w / 2}
                cy={node.y + node.h / 2}
                r={node.w / 2}
                className="fill-outline-variant"
              />
            );
          }
          const isFocused = node.id === focusedId;
          const isRunning = node.state === "running";
          const textX = node.x + (isRunning ? 24 : 10);
          return (
            <g
              key={node.id}
              ref={(el) => {
                if (el) nodeRefs.current.set(node.id, el);
                else nodeRefs.current.delete(node.id);
              }}
              role="button"
              tabIndex={isFocused ? 0 : -1}
              aria-label={`${node.label}, ${STATE_WORDS[node.state]}`}
              onFocus={() => setActiveId(node.id)}
              onClick={() => activate(node)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  activate(node);
                  return;
                }
                if (e.key.startsWith("Arrow")) {
                  const next = moveFocus(node, e.key);
                  if (next) {
                    e.preventDefault();
                    setActiveId(next.id);
                    nodeRefs.current.get(next.id)?.focus();
                  }
                }
              }}
              className="cursor-pointer focus:outline-none focus-visible:outline-2"
            >
              <title>{node.title}</title>
              <rect
                x={node.x}
                y={node.y}
                width={node.w}
                height={node.h}
                rx={8}
                strokeWidth={1}
                className={RECT_CLASS[node.state]}
              />
              {isRunning && (
                <circle
                  cx={node.x + 13}
                  cy={node.y + node.h / 2}
                  r={4.5}
                  fill="none"
                  strokeWidth={1.5}
                  strokeDasharray="20 9"
                  className="stroke-outline [transform-box:fill-box] origin-center animate-spin motion-reduce:animate-none"
                />
              )}
              <text
                x={textX}
                y={node.y + node.h / 2}
                dominantBaseline="central"
                className={`text-xs select-none ${TEXT_CLASS[node.state]}`}
              >
                {node.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
