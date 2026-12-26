import type { MapKind } from "../../api/knowledge.js";

export const KIND_NAME: Record<MapKind, string> = {
  decision: "Decision", rule: "Rule", note: "Note", handoff: "Handoff", session: "Session", repo: "File", vault: "Vault document", ticket: "Ticket", chat: "Chat",
};

export const STEP = 9;
export const POINT_R = 2.6;
export const KIND_LABEL: Record<MapKind, string> = {
  decision: "Decisions", rule: "Rules", note: "Notes", handoff: "Handoffs", session: "Sessions",
  repo: "Files", vault: "Vault", ticket: "Tickets", chat: "Chats",
};
const GAP = 24;
const MIDDLE_R = 28;
const CHAR_W = 6.6;
const NAME_H = 18;
const PAD = 16;
const GOLDEN = 2.39996;

export type Box = { x: number; y: number; w: number; h: number };
export type Cloud = { kind: MapKind; count: number; x: number; y: number; r: number; name: string; label: Box };
export type PointsLayout = {
  middle: { x: number; y: number; r: number };
  clouds: Cloud[];
  lines: { x1: number; y1: number; x2: number; y2: number }[];
  bounds: Box;
};

// A sunflower: the newest point in the middle, the older ones around it.
export const pointAt = (c: { x: number; y: number }, i: number) => {
  const d = 0.56 * STEP * Math.sqrt(i + 0.5);
  return { x: c.x + d * Math.cos(i * GOLDEN), y: c.y + d * Math.sin(i * GOLDEN) };
};

const circleBox = (c: { x: number; y: number; r: number }, b: Box) =>
  Math.hypot(c.x - Math.max(b.x, Math.min(c.x, b.x + b.w)), c.y - Math.max(b.y, Math.min(c.y, b.y + b.h))) < c.r + GAP;
const boxes = (a: Box, b: Box) => a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP;

type Placed = PointsLayout["middle"] | Cloud;
const clashes = (c: Cloud, o: Placed) =>
  Math.hypot(c.x - o.x, c.y - o.y) < c.r + o.r + GAP || circleBox(o, c.label)
  || ("label" in o && (circleBox(c, o.label) || boxes(c.label, o.label)));

export function layoutPoints(kinds: { kind: MapKind; count: number }[]): PointsLayout {
  const middle = { x: 0, y: 0, r: MIDDLE_R };
  const order = kinds.filter((k) => k.count > 0).sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : 1));
  const placed: Placed[] = [middle];
  const clouds: Cloud[] = [];
  for (const { kind, count } of order) {
    const r = 0.56 * STEP * Math.sqrt(count) + POINT_R;
    const name = `${KIND_LABEL[kind]}, ${count}`;
    const w = name.length * CHAR_W + 8;
    const make = (x: number, y: number): Cloud => ({ kind, count, x, y, r, name, label: { x: x - w / 2, y: y - r - 4 - NAME_H, w, h: NAME_H } });
    let cloud = make(0, 0);
    search: for (let d = 0; ; d += 8) {
      for (let a = 0; a < 48; a++) {
        cloud = make(d * Math.cos((a / 48) * 2 * Math.PI), d * Math.sin((a / 48) * 2 * Math.PI));
        if (placed.every((o) => !clashes(cloud, o))) break search;
      }
    }
    placed.push(cloud);
    clouds.push(cloud);
  }
  const lines = clouds.map((c) => {
    const d = Math.hypot(c.x, c.y) || 1;
    return { x1: 0, y1: 0, x2: c.x - (c.x / d) * c.r, y2: c.y - (c.y / d) * c.r };
  });
  const xs = clouds.flatMap((c) => [c.x - c.r, c.x + c.r, c.label.x, c.label.x + c.label.w]).concat(-MIDDLE_R, MIDDLE_R);
  const ys = clouds.flatMap((c) => [c.y - c.r, c.y + c.r, c.label.y, c.label.y + c.label.h]).concat(-MIDDLE_R, MIDDLE_R);
  const x = Math.min(...xs) - PAD, y = Math.min(...ys) - PAD;
  return { middle, clouds, lines, bounds: { x, y, w: Math.max(...xs) + PAD - x, h: Math.max(...ys) + PAD - y } };
}
