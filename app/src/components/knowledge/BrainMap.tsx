import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { knowledge, type KnowledgeMap, type MapKind } from "../../api/knowledge.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { EntryPanel } from "./EntryPanel.js";
import { BrainPage, type Highlight } from "./BrainPage.js";
import { DOT_R, cutName, docDots, layoutBrains } from "./layoutBrains.js";
import { KIND_NAME, POINT_R, layoutPoints, pointAt } from "./layoutPoints.js";

const docs = (n: number) => `${n} ${n === 1 ? "document" : "documents"}`;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const TEXT = "text-xs select-none stroke-background [stroke-width:4px] [paint-order:stroke]"; // a line under a name does not cross it
const BAND_OPACITY = [1, 0.6, 0.3]; // up to 30 days, up to 180 days, older
const QUIET = 0.12;
const HIT = 8; // map units
const LIST_PAGE = 50;
const NAMES_FROM = 4;
const NAMES_MAX = 60;

type Spot = { id: string; x: number; y: number };
type Row = { id: string; label: string };
type Sel = { kind: MapKind; ref: string };
type Pt = Sel & { title: string | null; date: string; name: string; low: string; x: number; y: number; band: number };
type View = { k: number; x: number; y: number }; // x and y: the left top corner of the visible part, from the corner of the map

// The neighbour in a direction: far along it counts once, off to the side twice.
export function neighbour(spots: Spot[], from: string, dx: number, dy: number): string | null {
  const o = spots.find((s) => s.id === from);
  if (!o) return null;
  let best: string | null = null;
  let score = Infinity;
  for (const s of spots) {
    const vx = s.x - o.x, vy = s.y - o.y;
    const along = vx * dx + vy * dy;
    if (s.id === from || along <= 0) continue;
    const d = along + 2 * Math.abs(vx * dy - vy * dx);
    if (d < score) { score = d; best = s.id; }
  }
  return best;
}

function build(list: [MapKind, string, string | null, string][], nameOf: Props["nameOf"]) {
  const counts = new Map<MapKind, number>();
  for (const p of list) counts.set(p[0], (counts.get(p[0]) ?? 0) + 1);
  const layout = layoutPoints([...counts].map(([kind, count]) => ({ kind, count })));
  const clouds = new Map(layout.clouds.map((c) => [c.kind, c]));
  const seen = new Map<MapKind, number>();
  const where = new Map<string, number>();
  const ofKind = new Map<MapKind, number[]>();
  const now = Date.now();
  const pts = list.map(([kind, ref, title, date], n): Pt => {
    const i = seen.get(kind) ?? 0;
    seen.set(kind, i + 1);
    const { x, y } = pointAt(clouds.get(kind)!, i);
    const days = (now - Date.parse(date)) / 86400000;
    const name = nameOf(kind, ref, title, date);
    where.set(`${kind}:${ref}`, n);
    ofKind.set(kind, [...(ofKind.get(kind) ?? []), n]);
    return { kind, ref, title, date, name, low: name.toLowerCase(), x, y, band: days < 30 ? 0 : days < 180 ? 1 : 2 };
  });
  return { layout, pts, where, ofKind };
}

// One path per kind and age (and one for the quiet ones while finding): a point is "M x y h0" drawn round.
const Clouds = memo(function Clouds({ pts, matched }: { pts: Pt[]; matched: Set<number> | null }) {
  const paths = useMemo(() => {
    const d = new Map<string, string>();
    pts.forEach((p, i) => {
      const key = `${p.kind}|${p.band}|${matched && !matched.has(i) ? 1 : 0}`;
      d.set(key, `${d.get(key) ?? ""}M${p.x.toFixed(1)} ${p.y.toFixed(1)}h0`);
    });
    return [...d];
  }, [pts, matched]);
  return (
    <g fill="none" className="stroke-on-surface">
      {paths.map(([key, d]) => {
        const [kind, band, quiet] = key.split("|");
        return <path key={key} d={d} data-kind={kind} data-band={band} strokeWidth={2 * POINT_R} strokeLinecap="round" opacity={quiet === "1" ? QUIET : BAND_OPACITY[+band]} />;
      })}
    </g>
  );
});

// The documents of each brain, one dot each.
const Dots = memo(function Dots({ circles }: { circles: { x: number; y: number; n: number }[] }) {
  return (
    <g fill="none" className="stroke-outline pointer-events-none">
      {circles.map((c, i) => (
        <path key={i} d={docDots(c.n).map((p) => `M${(c.x + p.x).toFixed(1)} ${(c.y + p.y).toFixed(1)}h0`).join("")} strokeWidth={2 * DOT_R} strokeLinecap="round" />
      ))}
    </g>
  );
});

type Props = {
  map: KnowledgeMap;
  initialProjectId?: string | null;
  initialEntry?: Sel | null;
  nameOf: (kind: MapKind, ref: string, title: string | null, date: string) => string;
  onOpenChat: (chatId: string) => void;
  onOpenTicket: (ref: string) => void;
  onWriteNote?: (title: string) => void;
  onChange?: (state: { brain: string | null; entry: Sel | null }) => void;
};

export function BrainMap({ map, initialProjectId = null, initialEntry = null, nameOf, onOpenChat, onOpenTicket, onWriteNote, onChange }: Props) {
  const [focus, setFocus] = useState<string | null>(initialProjectId); // null: all brains, "main" or a project id
  const [hot, setHot] = useState<string | null>(null);
  const [cur, setCur] = useState<string | null>(null);
  const [pair, setPair] = useState<{ a: string; b: string } | null>(null);
  const [entry, setEntry] = useState<Sel | null>(initialEntry);
  const [back, setBack] = useState<Sel[]>([]);
  const [find, setFind] = useState("");
  const [highlight, setHighlight] = useState<Highlight>(null);
  const [view, setView] = useState<View>({ k: 1, x: 0, y: 0 });
  const [hover, setHover] = useState<number | null>(null);
  const [curPt, setCurPt] = useState<number | null>(null);
  const [listKind, setListKind] = useState<MapKind | null>(null);
  const [listN, setListN] = useState(LIST_PAGE);
  const refs = useRef<Record<string, SVGGElement | null>>({});
  const svgRef = useRef<SVGSVGElement>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ sx: number; sy: number; x: number; y: number; moved: boolean } | null>(null);
  const pinch = useRef<number | null>(null);
  const live = useRef<{ toMap: (cx: number, cy: number) => { x: number; y: number } | null; zoom: (f: number, p: { x: number; y: number }) => void }>(null!);
  useEffect(() => { setFocus(initialProjectId); setPair(null); setCur(null); }, [initialProjectId]);
  useEffect(() => { onChange?.({ brain: focus, entry }); }, [focus, entry]); // eslint-disable-line react-hooks/exhaustive-deps

  const brainOf = (id: string) => map.brains.find((b) => (b.projectId ?? "main") === id);
  const nameFor = (id: string) => brainOf(id)?.name ?? (id === "main" ? "Main brain" : "Project");
  const projects = map.brains.filter((b) => b.projectId);
  const layout = useMemo(
    () => layoutBrains(projects.map((b) => ({ id: b.projectId!, name: b.name, documents: b.documents, copyOf: b.copyOf })), brainOf("main")?.documents ?? 0),
    [map], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const pointsQ = useQuery({ queryKey: ["knowledge", "map", focus, "points"], queryFn: () => knowledge.points(focus!), enabled: focus !== null });
  const shared = useQuery({ queryKey: ["knowledge", "map", "shared", pair?.a, pair?.b], queryFn: () => knowledge.shared(pair!.a, pair!.b), enabled: !!pair });
  const chosen = useQuery({ queryKey: ["knowledge", "entry", entry?.kind, entry?.ref], queryFn: () => knowledge.entry(entry!.kind, entry!.ref), enabled: !!entry });
  const built = useMemo(
    () => build(pointsQ.data?.points ?? [], nameOf),
    [pointsQ.data], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const { pts } = built;
  const { bounds } = built.layout;
  useEffect(() => { setView({ k: 1, x: 0, y: 0 }); setHover(null); setCurPt(null); setListKind(null); setListN(LIST_PAGE); }, [built]);

  // An entry of another brain (from "Near it" or a search) takes the map there.
  const entryBrain = chosen.data ? chosen.data.projectId ?? "main" : null;
  useEffect(() => { if (entryBrain && entryBrain !== focus) setFocus(entryBrain); }, [entryBrain]); // eslint-disable-line react-hooks/exhaustive-deps

  const closeEntry = () => { setEntry(null); setBack([]); };
  const push = (kind: MapKind, ref: string) => {
    if (entry?.kind === kind && entry.ref === ref) return;
    if (entry) setBack((b) => [...b, entry]);
    setHighlight(null);
    setEntry({ kind, ref });
  };
  const toggle = (i: number) => (entry?.kind === pts[i].kind && entry.ref === pts[i].ref ? closeEntry() : push(pts[i].kind, pts[i].ref));
  const goBack = () => { setEntry(back[back.length - 1] ?? null); setBack((b) => b.slice(0, -1)); };
  const open = (id: string | null) => { setFocus(id); setCur(null); setHot(null); setPair(null); setFind(""); setHighlight(null); closeEntry(); };

  // The visible part of the map and how a point of the screen is a point of the map.
  const vw = bounds.w / view.k, vh = bounds.h / view.k;
  const fit = (v: View): View => {
    const k = Math.min(8, Math.max(1, v.k));
    return { k, x: Math.min(Math.max(0, v.x), bounds.w - bounds.w / k), y: Math.min(Math.max(0, v.y), bounds.h - bounds.h / k) };
  };
  const geo = () => {
    const r = svgRef.current?.getBoundingClientRect();
    const s = r ? Math.min(r.width / vw, r.height / vh) : 0;
    return r && s > 0 && isFinite(s) ? { r, s, ox: (r.width - vw * s) / 2, oy: (r.height - vh * s) / 2 } : null;
  };
  live.current = {
    toMap: (cx, cy) => { const g = geo(); return g && { x: bounds.x + view.x + (cx - g.r.left - g.ox) / g.s, y: bounds.y + view.y + (cy - g.r.top - g.oy) / g.s }; },
    zoom: (f, p) => setView((v) => {
      const k = Math.min(8, Math.max(1, v.k * f));
      const fx = (p.x - bounds.x - v.x) / (bounds.w / v.k), fy = (p.y - bounds.y - v.y) / (bounds.h / v.k);
      return fit({ k, x: p.x - bounds.x - fx * (bounds.w / k), y: p.y - bounds.y - fy * (bounds.h / k) });
    }),
  };
  const middle = () => ({ x: bounds.x + view.x + vw / 2, y: bounds.y + view.y + vh / 2 });

  const hasSvg = focus !== null;
  useEffect(() => {
    const el = svgRef.current;
    if (!el || !hasSvg) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = live.current.toMap(e.clientX, e.clientY);
      if (p) live.current.zoom(e.deltaY < 0 ? 1.25 : 0.8, p);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [hasSvg]);

  const nearest = (cx: number, cy: number) => {
    const p = live.current.toMap(cx, cy);
    if (!p) return null;
    let best: number | null = null, d = HIT * HIT;
    for (let i = 0; i < pts.length; i++) {
      const dd = (pts[i].x - p.x) ** 2 + (pts[i].y - p.y) ** 2;
      if (dd <= d) { d = dd; best = i; }
    }
    return best;
  };

  const down = (e: PointerEvent) => {
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    svgRef.current?.setPointerCapture?.(e.pointerId);
    if (touches.current.size === 1) drag.current = { sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY, moved: false };
    else if (touches.current.size === 2) { const [a, b] = [...touches.current.values()]; pinch.current = Math.hypot(a.x - b.x, a.y - b.y); }
  };
  const move = (e: PointerEvent) => {
    if (!touches.current.has(e.pointerId)) { setHover(nearest(e.clientX, e.clientY)); return; }
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const d = drag.current;
    if (touches.current.size === 2 && pinch.current) {
      const [a, b] = [...touches.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const p = live.current.toMap((a.x + b.x) / 2, (a.y + b.y) / 2);
      if (p && dist > 0) live.current.zoom(dist / pinch.current, p);
      pinch.current = dist;
      if (d) d.moved = true;
    } else if (d && touches.current.size === 1) {
      if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 4) return;
      d.moved = true;
      setHover(null);
      const g = geo();
      if (g) { const dx = e.clientX - d.x, dy = e.clientY - d.y; setView((v) => fit({ ...v, x: v.x - dx / g.s, y: v.y - dy / g.s })); }
      d.x = e.clientX; d.y = e.clientY;
    }
  };
  const up = (e: PointerEvent) => {
    touches.current.delete(e.pointerId);
    if (touches.current.size < 2) pinch.current = null;
  };
  const click = (e: { clientX: number; clientY: number }) => {
    const moved = drag.current?.moved;
    drag.current = null;
    if (moved) return;
    const i = nearest(e.clientX, e.clientY);
    if (i !== null) { setCurPt(i); toggle(i); }
  };

  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const matched = useMemo(() => {
    const byFind = words.length ? new Set(pts.flatMap((p, i) => (words.every((w) => p.low.includes(w)) ? [i] : []))) : null;
    if (!highlight) return byFind;
    let byHi: Set<number> | null = null;
    if (highlight.refs || highlight.kind) {
      const refs = highlight.refs ? new Set(highlight.refs) : null;
      byHi = new Set(pts.flatMap((p, i) => {
        if (refs && !refs.has(`${p.kind}:${p.ref}`)) return [];
        if (highlight.kind && p.kind !== highlight.kind) return [];
        return [i];
      }));
    } else if (highlight.words) {
      const qWords = highlight.words.map((w) => w.toLowerCase()).filter(Boolean);
      if (qWords.length) {
        const hits = new Set(pts.flatMap((p, i) => (qWords.some((w) => p.low.includes(w)) ? [i] : [])));
        if (hits.size > 0) byHi = hits;
      }
    }
    if (!byHi) return byFind;
    if (!byFind) return byHi;
    return new Set([...byFind].filter((i) => byHi.has(i)));
  }, [find, highlight, pts]); // eslint-disable-line react-hooks/exhaustive-deps
  const spotsOfPts = useMemo(() => pts.map((p, i): Spot => ({ id: String(i), x: p.x, y: p.y })), [pts]);
  const names = useMemo(() => {
    if (view.k < NAMES_FROM) return [];
    const x0 = bounds.x + view.x, y0 = bounds.y + view.y, cx = x0 + vw / 2, cy = y0 + vh / 2;
    return pts.flatMap((p, i) => (p.x >= x0 && p.x <= x0 + vw && p.y >= y0 && p.y <= y0 + vh && (!matched || matched.has(i)) ? [{ i, d: (p.x - cx) ** 2 + (p.y - cy) ** 2 }] : []))
      .sort((a, b) => a.d - b.d).slice(0, NAMES_MAX).map((n) => n.i);
  }, [view, pts, matched]); // eslint-disable-line react-hooks/exhaustive-deps
  const selIdx = entry ? built.where.get(`${entry.kind}:${entry.ref}`) ?? null : null;
  const nearIdx = (chosen.data?.near ?? []).flatMap((n) => ((n.projectId ?? "main") === focus && built.where.has(`${n.kind}:${n.ref}`) ? [built.where.get(`${n.kind}:${n.ref}`)!] : []));

  const onPointKey = (e: KeyboardEvent) => {
    const dir = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as Record<string, number[]>)[e.key];
    if (dir && pts.length) {
      e.preventDefault();
      const next = curPt === null ? 0 : Number(neighbour(spotsOfPts, String(curPt), dir[0], dir[1]) ?? curPt);
      setCurPt(next);
      setHover(null);
      setView((v) => {
        const x0 = bounds.x + v.x, y0 = bounds.y + v.y, w = bounds.w / v.k, h = bounds.h / v.k, p = pts[next];
        return p.x >= x0 && p.x <= x0 + w && p.y >= y0 && p.y <= y0 + h ? v : fit({ ...v, x: p.x - bounds.x - w / 2, y: p.y - bounds.y - h / 2 });
      });
    } else if (e.key === "Enter" && curPt !== null) {
      e.preventDefault();
      toggle(curPt);
    }
  };

  // The first level: the brains as circles of dots.
  const spots: Spot[] = [];
  const rows: Row[] = [];
  const acts: Record<string, () => void> = {};
  const label: Record<string, string> = {};
  const add = (id: string, x: number, y: number, name: string, act: () => void) => {
    spots.push({ id, x, y }); rows.push({ id, label: name }); label[id] = name; acts[id] = act;
  };
  const links = map.links;
  const at = (id: string) => (id === "main" ? layout.main : [...layout.nodes, ...layout.copies].find((n) => n.id === id));
  if (focus === null) {
    add("main", layout.main.x, layout.main.y, `Main brain, ${docs(brainOf("main")?.documents ?? 0)}`, () => open("main"));
    for (const b of projects) {
      const c = at(b.projectId!)!;
      add(b.projectId!, c.x, c.y, `${b.name}, ${docs(b.documents)}${b.copyOf ? `, a copy of ${nameFor(b.copyOf)}` : ""}`, () => open(b.projectId));
    }
    for (const l of links.filter((x) => x.kind === "similar")) {
      rows.push({ id: `pair:${l.a}:${l.b}`, label: `What ${nameFor(l.a)} and ${nameFor(l.b)} share` });
      acts[`pair:${l.a}:${l.b}`] = () => setPair({ a: l.a, b: l.b });
    }
  }
  const dotCircles = useMemo(
    () => [{ x: layout.main.x, y: layout.main.y, n: brainOf("main")?.documents ?? 0 }, ...layout.nodes.map((c) => ({ x: c.x, y: c.y, n: brainOf(c.id)?.documents ?? 0 }))],
    [layout], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const curId = cur && spots.some((s) => s.id === cur) ? cur : spots[0]?.id;
  const connected = new Set<string>();
  if (hot) {
    connected.add(hot);
    for (const l of links) { if (l.a === hot) connected.add(l.b); if (l.b === hot) connected.add(l.a); }
  }
  const dim = (id: string) => (hot && !connected.has(id) ? "opacity-30" : "");
  const grab = (id: string) => ({
    ref: (el: SVGGElement | null) => { refs.current[id] = el; },
    role: "button" as const,
    tabIndex: id === curId ? 0 : -1,
    "aria-label": label[id],
    className: "cursor-pointer focus-visible:outline-2",
    onFocus: () => { setCur(id); setHot(id); },
    onBlur: () => setHot(null),
    onMouseEnter: () => setHot(id),
    onMouseLeave: () => setHot(null),
    onClick: () => acts[id]?.(),
  });

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      if (pair) setPair(null); else if (entry) closeEntry(); else if (focus !== null) open(null); else return;
      e.stopPropagation();
      return;
    }
    if (focus !== null) return;
    const dir = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as Record<string, number[]>)[e.key];
    if (dir && curId && e.target instanceof SVGElement) {
      const next = neighbour(spots, curId, dir[0], dir[1]);
      if (next) { e.preventDefault(); setCur(next); refs.current[next]?.focus(); }
    } else if (e.key === "Enter" && curId && e.target instanceof SVGElement && e.target.getAttribute("role") === "button") {
      e.preventDefault();
      acts[curId]?.();
    }
  };

  const g = geo();
  const px = g ? 12 / g.s : 11; // a text of 12 px, whatever the zoom
  const shown = focus !== null && pts[hover ?? curPt ?? -1] ? hover ?? curPt : null;
  const labelAt = shown !== null && g ? { left: g.ox + (pts[shown].x - bounds.x - view.x) * g.s + 12, top: g.oy + (pts[shown].y - bounds.y - view.y) * g.s + 12 } : { left: 12, top: 12 };
  const found = matched?.size ?? 0;

  return (
    <div className="flex flex-col min-[1100px]:flex-row gap-6 items-start" onKeyDown={onKey}>
      <div className="min-w-0 w-full flex-1 space-y-3">
        {focus !== null && (
          <nav aria-label="Level" className="flex flex-wrap items-center gap-2 text-sm text-on-surface-variant">
            <button type="button" className="text-primary hover:underline cursor-pointer" onClick={() => open(null)}>All brains</button>
            <span aria-hidden="true">/</span>
            <span className="text-on-surface">{nameFor(focus)}</span>
            <span className="ml-auto flex items-center gap-2">
              <input className={`${FIELD} w-48`} aria-label="Find in this brain" placeholder="Find in this brain" value={find}
                onChange={(e) => setFind(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && matched?.size) push(pts[matched.values().next().value!].kind, pts[matched.values().next().value!].ref); }} />
              {matched && <span className="text-xs text-on-surface-variant">{found} found</span>}
            </span>
          </nav>
        )}

        {focus === null ? (
          <svg role="group" aria-label="Map of brains" viewBox={`0 0 ${layout.w} ${layout.h}`} className="hidden min-[700px]:block w-full max-h-[70vh]">
            {links.map((l) => {
              const a = at(l.a), b = at(l.b);
              if (!a || !b) return null;
              const touchesHot = hot === l.a || hot === l.b;
              return (
                <g key={`${l.a}:${l.b}`} className={hot && !touchesHot ? "opacity-20" : ""}>
                  <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={l.kind === "copy" ? 1 : 1 + l.strength * 3}
                    className={l.kind === "similar" ? "stroke-outline" : "stroke-outline-variant"} />
                  {l.kind === "similar" && (
                    <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={14} className="stroke-transparent cursor-pointer"
                      data-link={`${l.a}:${l.b}`} onClick={() => setPair({ a: l.a, b: l.b })}>
                      <title>{`${nameFor(l.a)} and ${nameFor(l.b)}: what they share`}</title>
                    </line>
                  )}
                </g>
              );
            })}
            {[layout.main, ...layout.nodes].map((c) => {
              const name = nameFor(c.id);
              return (
                <g key={c.id} {...grab(c.id)} className={`cursor-pointer focus-visible:outline-2 ${dim(c.id)}`}>
                  <title>{name}</title>
                  <circle cx={c.x} cy={c.y} r={c.r} className="fill-surface-container-highest stroke-outline" />
                  <text x={c.x} y={c.label.y + 11} textAnchor="middle" className={`${TEXT} fill-on-surface`}>{cutName(name)}</text>
                  <text x={c.x} y={c.label.y + 25} textAnchor="middle" className={`${TEXT} fill-on-surface-variant`}>{brainOf(c.id)?.documents ?? 0}</text>
                </g>
              );
            })}
            <Dots circles={dotCircles} />
            {layout.copies.map((c) => (
              <g key={c.id} {...grab(c.id)} className={`cursor-pointer focus-visible:outline-2 ${dim(c.id)}`}>
                <title>{label[c.id]}</title>
                <circle cx={c.x} cy={c.y} r={c.r} className="fill-surface-container-highest stroke-outline" />
              </g>
            ))}
          </svg>
        ) : (
          <div className="relative hidden min-[700px]:block">
            <svg ref={svgRef} role="group" aria-label="Map of one brain" tabIndex={0} data-zoom={view.k}
              viewBox={`${bounds.x + view.x} ${bounds.y + view.y} ${vw} ${vh}`}
              className="block w-full h-[calc(100vh-18rem)] min-h-[360px] touch-none select-none outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim rounded"
              onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
              onPointerLeave={() => setHover(null)} onClick={click} onKeyDown={onPointKey}>
              {built.layout.lines.map((l, i) => <line key={i} {...l} strokeWidth={1} vectorEffect="non-scaling-stroke" className="stroke-outline-variant" />)}
              <circle r={built.layout.middle.r} className="fill-surface-container-highest stroke-outline" />
              <text y={4} textAnchor="middle" fontSize={11} className={`${TEXT} fill-on-surface`}>{cut(nameFor(focus), 8)}</text>
              {built.layout.clouds.map((c) => (
                <text key={c.kind} x={c.label.x + c.label.w / 2} y={c.label.y + 13} textAnchor="middle" fontSize={11} className={`${TEXT} fill-on-surface-variant`}>{c.name}</text>
              ))}
              <Clouds pts={pts} matched={matched} />
              {selIdx !== null && nearIdx.map((i) => (
                <line key={i} x1={pts[selIdx].x} y1={pts[selIdx].y} x2={pts[i].x} y2={pts[i].y} strokeWidth={1} vectorEffect="non-scaling-stroke" className="stroke-primary" opacity={0.6} />
              ))}
              {selIdx !== null && (
                <>
                  <circle cx={pts[selIdx].x} cy={pts[selIdx].y} r={POINT_R} className="fill-primary" />
                  <circle cx={pts[selIdx].x} cy={pts[selIdx].y} r={POINT_R + 3} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="stroke-primary" />
                </>
              )}
              {shown !== null && <circle data-ring cx={pts[shown].x} cy={pts[shown].y} r={POINT_R + 3} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" className="stroke-on-surface" />}
              {names.map((i) => <text key={i} data-name x={pts[i].x + POINT_R + 2} y={pts[i].y + px / 3} fontSize={px} className={`${TEXT} fill-on-surface`} style={{ strokeWidth: 3 }}>{cut(pts[i].name, 30)}</text>)}
            </svg>
            {shown !== null && (
              <div role="tooltip" className="pointer-events-none absolute z-10 max-w-xs rounded border border-white/10 bg-surface-container-highest px-2 py-1 text-xs" style={labelAt}>
                <div className="text-on-surface break-words">{pts[shown].name}</div>
                <div className="text-on-surface-variant">{KIND_NAME[pts[shown].kind]}, {new Date(pts[shown].date).toLocaleDateString()}</div>
              </div>
            )}
            <div className="absolute bottom-2 right-2 flex gap-1">
              <button type="button" className={BTN} onClick={() => live.current.zoom(1.5, middle())}>+</button>
              <button type="button" className={BTN} onClick={() => live.current.zoom(1 / 1.5, middle())}>-</button>
              <button type="button" className={BTN} onClick={() => setView({ k: 1, x: 0, y: 0 })}>Fit</button>
            </div>
          </div>
        )}
        <p aria-live="polite" className="sr-only">{curPt !== null && pts[curPt] ? `${pts[curPt].name}, ${KIND_NAME[pts[curPt].kind]}, ${new Date(pts[curPt].date).toLocaleDateString()}` : ""}</p>

        {focus !== null && pointsQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {focus !== null && pointsQ.isError && <div className="text-error text-xs">{pointsQ.error.message}</div>}
        {focus !== null && pointsQ.data && pts.length === 0 && <p className="text-sm text-on-surface-variant/70">No knowledge in this brain yet</p>}
        {focus !== null && pointsQ.data && pointsQ.data.total > pts.length && <p className="text-xs text-on-surface-variant/70">Newest {pts.length.toLocaleString("en-US")} of {pointsQ.data.total.toLocaleString("en-US")}</p>}

        {focus === null ? (
          <nav aria-label="Brains as a list" className="min-[700px]:sr-only">
            <ul className="divide-y divide-white/5">
              {rows.map((r) => (
                <li key={r.id}>
                  <button type="button" className="w-full text-left py-2 text-sm text-primary cursor-pointer hover:bg-white/5 rounded px-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                    onClick={() => acts[r.id]?.()}>{r.label}</button>
                </li>
              ))}
            </ul>
          </nav>
        ) : (
          <nav aria-label="Points as a list" className="min-[700px]:sr-only">
            <ul className="divide-y divide-white/5">
              {built.layout.clouds.map((c) => {
                const mine = built.ofKind.get(c.kind) ?? [];
                return (
                  <li key={c.kind}>
                    <button type="button" aria-expanded={listKind === c.kind} className="w-full text-left py-2 text-sm text-primary cursor-pointer hover:bg-white/5 rounded px-1"
                      onClick={() => { setListKind(listKind === c.kind ? null : c.kind); setListN(LIST_PAGE); }}>{c.name}</button>
                    {listKind === c.kind && (
                      <ul className="pl-6">
                        {mine.slice(0, listN).map((i) => (
                          <li key={i}><button type="button" className="w-full text-left py-1 text-sm text-primary cursor-pointer hover:bg-white/5 rounded px-1" onClick={() => toggle(i)}>{pts[i].name}</button></li>
                        ))}
                        {mine.length > listN && <li><button type="button" className={BTN} onClick={() => setListN(listN + LIST_PAGE)}>Show more</button></li>}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </nav>
        )}

        {focus === null && map.empty > 0 && (
          <p className="text-xs text-on-surface-variant/70">{map.empty === 1 ? "1 project has no knowledge and is not shown" : `${map.empty} projects have no knowledge and are not shown`}</p>
        )}

        {pair && (
          <section aria-label="What they share" className="space-y-2 border-t border-white/10 pt-3">
            <div className="flex items-center gap-2">
              <h3 className="text-[15px] font-semibold text-on-surface mr-auto">What they share</h3>
              <span className="text-xs text-on-surface-variant">{nameFor(pair.a)} and {nameFor(pair.b)}</span>
              <button type="button" className={BTN} onClick={() => setPair(null)}>Close</button>
            </div>
            {shared.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
            {shared.isError && <div className="text-error text-xs">{shared.error.message}</div>}
            {shared.data?.length === 0 && <p className="text-sm text-on-surface-variant/70">Nothing close enough</p>}
            {shared.data?.map((p, i) => (
              <div key={i} className="flex items-center gap-3 text-sm">
                {[p.a, p.b].map((s, j) => {
                  const name = nameOf(s.kind, s.ref, s.title, "");
                  return (
                    <button key={j} type="button" title={s.ref} className="flex-1 min-w-0 truncate text-left text-primary cursor-pointer hover:bg-white/5 rounded px-1 py-1"
                      onClick={() => push(s.kind, s.ref)}>{name}</button>
                  );
                })}
                <span className="font-code-sm text-xs text-on-surface-variant/70">{Math.round(p.score * 100)}%</span>
              </div>
            ))}
          </section>
        )}
      </div>

      {(entry || focus !== null) && (
        <div className="w-full min-[1100px]:w-[26rem] min-[1100px]:shrink-0">
          {entry ? (
            <EntryPanel key={`${entry.kind}:${entry.ref}`} entry={entry} nameOf={nameOf} onClose={closeEntry} onBack={back.length ? goBack : undefined}
              onOpenEntry={push} onOpenBrain={open} onOpenChat={onOpenChat} onOpenTicket={onOpenTicket} />
          ) : (
            <BrainPage key={focus!} brainId={focus!} name={nameFor(focus!)} nameOf={nameOf} onOpenEntry={push}
              onHighlight={setHighlight} onWriteNote={(title) => onWriteNote?.(title)} />
          )}
        </div>
      )}
    </div>
  );
}
