import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { knowledge, type KnowledgeMap, type MapEntry, type MapKind } from "../../api/knowledge.js";
import { cutName, layoutBrains } from "./layoutBrains.js";

const KIND_LABEL: Record<MapKind, string> = {
  decision: "Decisions", rule: "Rules", note: "Notes", handoff: "Handoffs", session: "Sessions",
  repo: "Files", vault: "Vault", ticket: "Tickets", chat: "Chats",
};
const docs = (n: number) => `${n} ${n === 1 ? "document" : "documents"}`;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

// The second level: the brain in the middle, its kinds in a column on each side, up to six entries beside each kind.
const F2 = { w: 900, cx: 450, col: 150, kr: 20, step: 18, gap: 26, mainY: 32 };
const CENTER_R = 48;
const TEXT = "text-xs select-none stroke-background [stroke-width:4px] [paint-order:stroke]"; // a line under a name does not cross it

type Spot = { id: string; x: number; y: number };
type Row = { id: string; label: string; indent?: boolean };

// The neighbour in a direction: far along it counts once, off to the side twice.
function neighbour(spots: Spot[], from: string, dx: number, dy: number): string | null {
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

type Props = {
  map: KnowledgeMap;
  initialProjectId?: string | null;
  nameOf: (kind: MapKind, ref: string, title: string | null, date: string) => string;
  onOpenEntry: (entry: Pick<MapEntry, "kind" | "ref" | "title"> & { date?: string }, name: string) => void;
  onOpenKind: (projectId: string | null, kind: MapKind) => void;
};

export function BrainMap({ map, initialProjectId = null, nameOf, onOpenEntry, onOpenKind }: Props) {
  const [focus, setFocus] = useState<string | null>(initialProjectId); // null: all brains, "main" or a project id
  const [hot, setHot] = useState<string | null>(null);
  const [cur, setCur] = useState<string | null>(null);
  const [pair, setPair] = useState<{ a: string; b: string } | null>(null);
  const refs = useRef<Record<string, SVGGElement | null>>({});
  useEffect(() => { setFocus(initialProjectId); setPair(null); setCur(null); }, [initialProjectId]);

  const brainOf = (id: string) => map.brains.find((b) => (b.projectId ?? "main") === id);
  const nameFor = (id: string) => brainOf(id)?.name ?? (id === "main" ? "Main brain" : "Project");
  const projects = map.brains.filter((b) => b.projectId);
  const layout = useMemo(
    () => layoutBrains(projects.map((b) => ({ id: b.projectId!, name: b.name, documents: b.documents, copyOf: b.copyOf }))),
    [map], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const detail = useQuery({ queryKey: ["knowledge", "map", focus], queryFn: () => knowledge.brain(focus!), enabled: focus !== null });
  const shared = useQuery({ queryKey: ["knowledge", "map", "shared", pair?.a, pair?.b], queryFn: () => knowledge.shared(pair!.a, pair!.b), enabled: !!pair });

  const open = (id: string | null) => { setFocus(id); setCur(null); setHot(null); setPair(null); };
  const entryOf = (e: MapEntry) => ({ name: nameOf(e.kind, e.ref, e.title, e.date), e });

  const spots: Spot[] = [];
  const rows: Row[] = [];
  const acts: Record<string, () => void> = {};
  const label: Record<string, string> = {};
  const add = (id: string, x: number, y: number, name: string, act: () => void, indent = false) => {
    spots.push({ id, x, y }); rows.push({ id, label: name, indent }); label[id] = name; acts[id] = act;
  };

  const links = map.links;
  const at = (id: string) => (id === "main" ? layout.main : [...layout.nodes, ...layout.copies].find((n) => n.id === id));
  const kinds = detail.data?.kinds ?? [];
  const tall = (k: (typeof kinds)[number]) => Math.max(F2.kr * 2 + 16, k.entries.length * F2.step) + F2.gap;
  const half = Math.ceil(kinds.length / 2);
  const columns = [kinds.slice(0, half), kinds.slice(half)];
  const high = Math.max(360, ...columns.map((c) => c.reduce((s, k) => s + tall(k), 0)));
  const cy = high / 2;
  const placed = columns.flatMap((c, i) => {
    const side = i ? -1 : 1, x = F2.cx + side * F2.col;
    let top = (high - c.reduce((s, k) => s + tall(k), 0)) / 2;
    return c.map((k) => {
      const y = top + tall(k) / 2;
      top += tall(k);
      return { k, x, y, side, items: k.entries.map((e, j) => ({ e, x: x + side * (F2.kr + 20), y: y + (j - (k.entries.length - 1) / 2) * F2.step })) };
    });
  });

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
  } else {
    if (focus !== "main") add("main", F2.cx, F2.mainY, "Main brain", () => open("main"));
    for (const { k, x, y, items } of placed) {
      const projectId = focus === "main" ? null : focus;
      add(`k:${k.kind}`, x, y, `${KIND_LABEL[k.kind]}, ${k.count}`, () => onOpenKind(projectId, k.kind));
      for (const it of items) {
        const { name, e } = entryOf(it.e);
        add(`e:${k.kind}:${e.ref}`, it.x, it.y, name, () => onOpenEntry(e, name), true);
      }
    }
  }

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
      if (pair) setPair(null); else if (focus !== null) open(null); else return;
      e.stopPropagation();
      return;
    }
    const dir = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as Record<string, number[]>)[e.key];
    if (dir && curId && e.target instanceof SVGElement) {
      const next = neighbour(spots, curId, dir[0], dir[1]);
      if (next) { e.preventDefault(); setCur(next); refs.current[next]?.focus(); }
    } else if (e.key === "Enter" && curId && e.target instanceof SVGElement && e.target.getAttribute("role") === "button") {
      e.preventDefault();
      acts[curId]?.();
    }
  };

  const textSide = (side: number) => (side > 0 ? "start" : "end");

  return (
    <div className="space-y-3" onKeyDown={onKey}>
      {focus !== null && (
        <nav aria-label="Level" className="flex items-center gap-2 text-sm text-on-surface-variant">
          <button type="button" className="text-primary hover:underline cursor-pointer" onClick={() => open(null)}>All brains</button>
          <span aria-hidden="true">/</span>
          <span className="text-on-surface">{nameFor(focus)}</span>
        </nav>
      )}

      {focus === null ? (
        <svg role="group" aria-label="Map of brains" viewBox={`0 0 ${layout.w} ${layout.h}`} className="hidden min-[700px]:block w-full max-h-[70vh]">
          {links.map((l) => {
            const a = at(l.a), b = at(l.b);
            if (!a || !b) return null;
            const touches = hot === l.a || hot === l.b;
            return (
              <g key={`${l.a}:${l.b}`} className={hot && !touches ? "opacity-20" : ""}>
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
          {layout.copies.map((c) => (
            <g key={c.id} {...grab(c.id)} className={`cursor-pointer focus-visible:outline-2 ${dim(c.id)}`}>
              <title>{label[c.id]}</title>
              <circle cx={c.x} cy={c.y} r={c.r} className="fill-surface-container-highest stroke-outline" />
            </g>
          ))}
        </svg>
      ) : (
        <svg role="group" aria-label="Map of one brain" viewBox={`0 0 ${F2.w} ${high}`} className="hidden min-[700px]:block w-full max-h-[70vh]">
          {placed.map(({ k, x, y }) => (
            <line key={k.kind} x1={F2.cx} y1={cy} x2={x} y2={y} strokeWidth={1} className="stroke-outline-variant" />
          ))}
          {focus !== "main" && <line x1={F2.cx} y1={F2.mainY} x2={F2.cx} y2={cy} strokeWidth={1} className="stroke-outline-variant" />}
          <circle cx={F2.cx} cy={cy} r={CENTER_R} className="fill-surface-container-highest stroke-outline" />
          <text x={F2.cx} y={cy + 4} textAnchor="middle" className={`${TEXT} fill-on-surface`}>{cut(nameFor(focus), 12)}</text>
          {focus !== "main" && (
            <g {...grab("main")}>
              <circle cx={F2.cx} cy={F2.mainY} r={16} className="fill-surface-container-highest stroke-outline" />
              <text x={F2.cx} y={F2.mainY + 30} textAnchor="middle" className={`${TEXT} fill-on-surface`}>Main brain</text>
            </g>
          )}
          {placed.map(({ k, x, y, side, items }) => (
            <g key={k.kind}>
              <g {...grab(`k:${k.kind}`)}>
                <circle cx={x} cy={y} r={F2.kr} className="fill-surface-container-highest stroke-outline" />
                <text x={x} y={y + 4} textAnchor="middle" className={`${TEXT} fill-on-surface`}>{k.count}</text>
                <text x={x} y={y + F2.kr + 14} textAnchor="middle" className={`${TEXT} fill-on-surface-variant`}>{KIND_LABEL[k.kind]}</text>
              </g>
              {items.map((it) => {
                const { name, e } = entryOf(it.e);
                return (
                  <g key={e.ref} {...grab(`e:${k.kind}:${e.ref}`)}>
                    <title>{name}</title>
                    <circle cx={it.x} cy={it.y} r={3.5} className="fill-outline" />
                    <text x={it.x + side * 8} y={it.y + 4} textAnchor={textSide(side)} className={`${TEXT} fill-on-surface`}>{cut(name, 36)}</text>
                  </g>
                );
              })}
            </g>
          ))}
        </svg>
      )}

      {focus !== null && detail.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
      {focus !== null && detail.isError && <div className="text-error text-xs">{detail.error.message}</div>}
      {focus !== null && detail.data && kinds.length === 0 && <p className="text-sm text-on-surface-variant/70">No knowledge in this brain yet</p>}

      <nav aria-label="Brains as a list" className="min-[700px]:sr-only">
        <ul className="divide-y divide-white/5">
          {rows.map((r) => (
            <li key={r.id} className={r.indent ? "pl-6" : ""}>
              <button type="button" className="w-full text-left py-2 text-sm text-primary cursor-pointer hover:bg-white/5 rounded px-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim"
                onClick={() => acts[r.id]?.()}>{r.label}</button>
            </li>
          ))}
        </ul>
      </nav>

      {focus === null && map.empty > 0 && (
        <p className="text-xs text-on-surface-variant/70">{map.empty === 1 ? "1 project has no knowledge and is not shown" : `${map.empty} projects have no knowledge and are not shown`}</p>
      )}

      {pair && (
        <section aria-label="What they share" className="space-y-2 border-t border-white/10 pt-3">
          <div className="flex items-center gap-2">
            <h3 className="text-[15px] font-semibold text-on-surface mr-auto">What they share</h3>
            <span className="text-xs text-on-surface-variant">{nameFor(pair.a)} and {nameFor(pair.b)}</span>
            <button type="button" aria-label="Close" className="text-outline hover:text-on-surface cursor-pointer" onClick={() => setPair(null)}>
              <span className="material-symbols-outlined">close</span>
            </button>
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
                    onClick={() => onOpenEntry(s, name)}>{name}</button>
                );
              })}
              <span className="font-code-sm text-xs text-on-surface-variant/70">{Math.round(p.score * 100)}%</span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
