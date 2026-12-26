import { expect, test } from "vitest";
import type { MapKind } from "../../api/knowledge.js";
import { layoutPoints, pointAt, POINT_R, type Box } from "./layoutPoints.js";

const ALL: MapKind[] = ["decision", "rule", "note", "handoff", "session", "repo", "vault", "ticket", "chat"];
const COUNTS = [1, 7, 50, 400, 1630, 3000];
const input = (n: number) => ALL.slice(0, n).map((kind, i) => ({ kind, count: COUNTS[(i * 5 + n) % COUNTS.length] }));

const near = (c: { x: number; y: number; r: number }, b: Box, gap: number) =>
  Math.hypot(c.x - Math.max(b.x, Math.min(c.x, b.x + b.w)), c.y - Math.max(b.y, Math.min(c.y, b.y + b.h))) < c.r + gap;

test.each([1, 2, 3, 4, 5, 6, 7, 8, 9])("%i clouds touch no other cloud, name or the middle", (n) => {
  const { clouds, middle } = layoutPoints(input(n));
  expect(clouds).toHaveLength(n);
  clouds.forEach((c, i) => {
    expect(Math.hypot(c.x - middle.x, c.y - middle.y)).toBeGreaterThanOrEqual(c.r + middle.r + 24);
    expect(near(middle, c.label, 24)).toBe(false);
    for (const o of clouds.slice(i + 1)) {
      expect(Math.hypot(c.x - o.x, c.y - o.y)).toBeGreaterThanOrEqual(c.r + o.r + 24);
      expect(near(c, o.label, 24)).toBe(false);
      expect(near(o, c.label, 24)).toBe(false);
    }
  });
});

test("every point stands inside its cloud, newest in the middle", () => {
  for (const c of layoutPoints(input(9)).clouds) {
    expect(pointAt(c, 0).x).toBeCloseTo(c.x + 0.56 * 9 * Math.sqrt(0.5), 5);
    for (let i = 0; i < c.count; i++) {
      const p = pointAt(c, i);
      expect(Math.hypot(p.x - c.x, p.y - c.y) + POINT_R).toBeLessThanOrEqual(c.r);
    }
  }
});

test("the name carries the number, the largest cloud is the nearest", () => {
  const { clouds } = layoutPoints([{ kind: "note", count: 5 }, { kind: "decision", count: 1630 }]);
  expect(clouds[0].name).toBe("Decisions, 1630");
  expect(clouds[1].name).toBe("Notes, 5");
});

test("the same input gives the same output", () => {
  expect(layoutPoints(input(9))).toEqual(layoutPoints(input(9)));
});

test("5,000 points are laid out under 50 ms", () => {
  const t = performance.now();
  const { clouds } = layoutPoints([{ kind: "note", count: 3000 }, { kind: "session", count: 2000 }]);
  let sum = 0;
  for (const c of clouds) for (let i = 0; i < c.count; i++) sum += pointAt(c, i).x;
  expect(Number.isFinite(sum)).toBe(true);
  expect(performance.now() - t).toBeLessThan(50);
});

test("a line goes from the middle to the edge of each cloud", () => {
  const { clouds, lines } = layoutPoints(input(3));
  clouds.forEach((c, i) => expect(Math.hypot(lines[i].x2 - c.x, lines[i].y2 - c.y)).toBeCloseTo(c.r, 5));
});
