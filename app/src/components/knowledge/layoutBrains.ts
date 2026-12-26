export type Box = { x: number; y: number; w: number; h: number };
// `reach` is the circle with its copies around it: nothing else may come inside.
export type BrainCircle = { id: string; x: number; y: number; r: number; reach: number; label: Box };
export type BrainDot = { id: string; x: number; y: number; r: number };
export type BrainLayout = { w: number; h: number; main: BrainCircle; nodes: BrainCircle[]; copies: BrainDot[] };
export type BrainInput = { id: string; name: string; documents: number; copyOf?: string };

const DOC_STEP = 2.6;
const MAIN_R = 40;
const RING_MAX = 12;
const GAP = 8;
const PAD = 16;
const CHAR_W = 6.6;
const LABEL_H = 30; // the name and the number
const WIDE = 1.4; // the rings are wider than high, like the page
const COPY_R = 5;
const COPY_STEP = 13;
const MIN_W = 520;
const MIN_H = 400;
export const NAME_MAX = 18;

// A brain is drawn as its documents: one dot each, a sunflower; the circle is what the dots need.
export const DOT_R = 0.9;
export const radiusOf = (documents: number) => Math.max(12, 0.56 * DOC_STEP * Math.sqrt(documents) + 5);
export const docDots = (documents: number) =>
  Array.from({ length: documents }, (_, i) => {
    const d = 0.56 * DOC_STEP * Math.sqrt(i + 0.5);
    return { x: d * Math.cos(i * 2.39996), y: d * Math.sin(i * 2.39996) };
  });

export const cutName =(name: string) => (name.length > NAME_MAX ? `${name.slice(0, NAME_MAX)}…` : name);

// The copies stand above the lower edge of the circle, for the name is under it.
const arc = (r: number, far: number) => Math.PI + 2 * Math.asin((r - COPY_R) / far);
function orbit(r: number, copies: number): number {
  let far = r + 14;
  while (arc(r, far) * far < (copies - 1) * COPY_STEP) far += 2;
  return far;
}

const circleOf = (id: string, name: string, x: number, y: number, r: number, copies = 0): BrainCircle => {
  const w = cutName(name).length * CHAR_W + 8;
  return { id, x, y, r, reach: copies ? orbit(r, copies) + COPY_R : r, label: { x: x - w / 2, y: y + r + 2, w, h: LABEL_H } };
};

const boxHitsCircle = (b: Box, c: BrainCircle) => {
  const nx = Math.max(b.x, Math.min(c.x, b.x + b.w));
  const ny = Math.max(b.y, Math.min(c.y, b.y + b.h));
  return Math.hypot(c.x - nx, c.y - ny) < c.reach + 2;
};
const boxesOverlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export const clashes = (a: BrainCircle, b: BrainCircle) =>
  Math.hypot(a.x - b.x, a.y - b.y) < a.reach + b.reach + GAP
  || boxHitsCircle(a.label, b) || boxHitsCircle(b.label, a) || boxesOverlap(a.label, b.label);

// Main in the middle, the 12 projects that know most on the first ring, the rest on a second one,
// the copies of a project as dots around it. A ring grows until nothing touches, so the rule holds
// for any count; the frame is what the circles need.
export function layoutBrains(all: BrainInput[], mainDocuments = 0): BrainLayout {
  const projects = all.filter((p) => !p.copyOf).sort((a, b) => b.documents - a.documents);
  const copiesOf = (id: string) => all.filter((p) => p.copyOf === id);
  const main = circleOf("main", "Main brain", 0, 0, Math.max(MAIN_R, radiusOf(mainDocuments)));
  const placed: BrainCircle[] = [main];
  const nodes: BrainCircle[] = [];

  const ring = (items: typeof projects, from: number, turn: number) => {
    for (let radius = from; items.length; radius += 6) {
      const made = items.map((p, i) => {
        const angle = turn + (i / items.length) * 2 * Math.PI - Math.PI / 2;
        return circleOf(p.id, p.name, WIDE * radius * Math.cos(angle), radius * Math.sin(angle), radiusOf(p.documents), copiesOf(p.id).length);
      });
      const free = made.every((c, i) => placed.every((o) => !clashes(c, o)) && made.slice(i + 1).every((o) => !clashes(c, o)));
      if (free) { placed.push(...made); nodes.push(...made); return radius; }
    }
    return from;
  };
  const first = ring(projects.slice(0, RING_MAX), 150, 0);
  ring(projects.slice(RING_MAX), first + 110, Math.PI / Math.max(1, projects.length - RING_MAX));

  const edge = placed.flatMap((c) => [c.x - c.reach, c.label.x, c.x + c.reach, c.label.x + c.label.w]);
  const edgeY = placed.flatMap((c) => [c.y - c.reach, c.y + c.r + 2 + LABEL_H, c.y + c.reach]);
  const minX = Math.min(...edge), maxX = Math.max(...edge), minY = Math.min(...edgeY), maxY = Math.max(...edgeY);
  const w = Math.max(MIN_W, maxX - minX + 2 * PAD), h = Math.max(MIN_H, maxY - minY + 2 * PAD);
  const dx = (w - (maxX - minX)) / 2 - minX, dy = (h - (maxY - minY)) / 2 - minY;
  const move = (c: BrainCircle): BrainCircle => ({ ...c, x: c.x + dx, y: c.y + dy, label: { ...c.label, x: c.label.x + dx, y: c.label.y + dy } });
  const moved = nodes.map(move);
  const copies = moved.flatMap((c) => {
    const mine = copiesOf(c.id), far = orbit(c.r, mine.length), step = Math.min(arc(c.r, far) / Math.max(1, mine.length - 1), (2 * COPY_STEP) / far);
    return mine.map((p, i) => {
      const angle = -Math.PI / 2 + (i - (mine.length - 1) / 2) * step;
      return { id: p.id, x: c.x + far * Math.cos(angle), y: c.y + far * Math.sin(angle), r: COPY_R };
    });
  });
  return { w, h, main: move(main), nodes: moved, copies };
}
