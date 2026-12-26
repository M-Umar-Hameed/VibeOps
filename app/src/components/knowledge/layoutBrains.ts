export type Box = { x: number; y: number; w: number; h: number };
export type BrainCircle = { id: string; x: number; y: number; r: number; label: Box };
export type BrainLayout = { w: number; h: number; main: BrainCircle; nodes: BrainCircle[] };

const RADII = [12, 16, 20, 24, 28]; // five clearly different sizes
const MAIN_R = 40;
const RING_MAX = 12;
const GAP = 8;
const PAD = 16;
const CHAR_W = 6.6;
const LABEL_H = 30; // the name and the number
const MIN_W = 520;
const MIN_H = 400;
export const NAME_MAX = 18;

export const cutName = (name: string) => (name.length > NAME_MAX ? `${name.slice(0, NAME_MAX)}…` : name);

const circleOf = (id: string, name: string, x: number, y: number, r: number): BrainCircle => {
  const w = cutName(name).length * CHAR_W + 8;
  return { id, x, y, r, label: { x: x - w / 2, y: y + r + 2, w, h: LABEL_H } };
};

const boxHitsCircle = (b: Box, c: BrainCircle) => {
  const nx = Math.max(b.x, Math.min(c.x, b.x + b.w));
  const ny = Math.max(b.y, Math.min(c.y, b.y + b.h));
  return Math.hypot(c.x - nx, c.y - ny) < c.r + 2;
};
const boxesOverlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export const clashes = (a: BrainCircle, b: BrainCircle) =>
  Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r + GAP
  || boxHitsCircle(a.label, b) || boxHitsCircle(b.label, a) || boxesOverlap(a.label, b.label);

// Main in the middle, up to 12 projects on the first ring, the rest on a second one. A ring grows
// until nothing touches, so the rule holds for any count; the frame is what the circles need.
export function layoutBrains(projects: { id: string; name: string; documents: number }[]): BrainLayout {
  const most = Math.max(1, ...projects.map((p) => p.documents));
  const main = circleOf("main", "Main brain", 0, 0, MAIN_R);
  const placed: BrainCircle[] = [main];
  const nodes: BrainCircle[] = [];

  const ring = (items: typeof projects, from: number, turn: number) => {
    for (let radius = from; items.length; radius += 6) {
      const made = items.map((p, i) => {
        const angle = turn + (i / items.length) * 2 * Math.PI - Math.PI / 2;
        const t = Math.min(5, Math.max(1, Math.ceil(5 * Math.sqrt(p.documents / most))));
        return circleOf(p.id, p.name, radius * Math.cos(angle), radius * Math.sin(angle), RADII[t - 1]);
      });
      const free = made.every((c, i) => placed.every((o) => !clashes(c, o)) && made.slice(i + 1).every((o) => !clashes(c, o)));
      if (free) { placed.push(...made); nodes.push(...made); return radius; }
    }
    return from;
  };
  const first = ring(projects.slice(0, RING_MAX), 150, 0);
  ring(projects.slice(RING_MAX), first + 110, Math.PI / Math.max(1, projects.length - RING_MAX));

  const edge = placed.flatMap((c) => [c.x - c.r, c.label.x, c.x + c.r, c.label.x + c.label.w]);
  const edgeY = placed.flatMap((c) => [c.y - c.r, c.y + c.r + 2 + LABEL_H]);
  const minX = Math.min(...edge), maxX = Math.max(...edge), minY = Math.min(...edgeY), maxY = Math.max(...edgeY);
  const w = Math.max(MIN_W, maxX - minX + 2 * PAD), h = Math.max(MIN_H, maxY - minY + 2 * PAD);
  const dx = (w - (maxX - minX)) / 2 - minX, dy = (h - (maxY - minY)) / 2 - minY;
  const move = (c: BrainCircle): BrainCircle => ({ ...c, x: c.x + dx, y: c.y + dy, label: { ...c.label, x: c.label.x + dx, y: c.label.y + dy } });
  return { w, h, main: move(main), nodes: nodes.map(move) };
}
