import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { knowledge, type MapKind } from "../../api/knowledge.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { KIND_LABEL, KIND_NAME } from "./layoutPoints.js";

export const BRAIN_FOLD_KEY = "vibeops.knowledge.brainFolded";
export type Highlight = { refs?: string[]; kind?: MapKind; words?: string[] } | null;

const when = (iso: string) => new Date(iso).toLocaleDateString();
const dayMonth = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
const count = (n: number, one: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : `${one}s`}`;
function ago(iso: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${count(minutes, "minute")} ago`;
  if (minutes < 2880) return `${count(Math.floor(minutes / 60), "hour")} ago`;
  return `${count(Math.floor(minutes / 1440), "day")} ago`;
}

function readFolded(): boolean {
  try { return localStorage.getItem(BRAIN_FOLD_KEY) === "1"; } catch { return false; }
}
function writeFolded(folded: boolean): void {
  try { localStorage.setItem(BRAIN_FOLD_KEY, folded ? "1" : "0"); } catch { /* ignore */ }
}

type SectionKey = "decisions" | "topics" | "use" | "gaps" | "growth" | "connections" | "origin";

function Section({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section className="border-t border-white/10 pt-3 space-y-2">
      <button type="button" aria-expanded={open} className="w-full text-left text-[15px] font-semibold text-on-surface hover:text-primary cursor-pointer"
        onClick={onToggle}>
        {title}
      </button>
      {open && <div className="space-y-2">{children}</div>}
    </section>
  );
}

type Props = {
  brainId: string;
  name: string;
  nameOf?: (kind: MapKind, ref: string, title: string | null, date: string) => string;
  onOpenEntry: (kind: MapKind, ref: string) => void;
  onHighlight: (filter: Highlight) => void;
  onWriteNote: (title: string) => void;
};

export function BrainPage({ brainId, name, nameOf = (_k, r, t) => t ?? r, onOpenEntry, onHighlight, onWriteNote }: Props) {
  const qc = useQueryClient();
  const [folded, setFolded] = useState(readFolded);
  const [open, setOpen] = useState<Record<SectionKey, boolean>>({
    decisions: true, topics: true, use: false, gaps: false, growth: false, connections: false, origin: false,
  });
  const [domain, setDomain] = useState("");
  const [openGroup, setOpenGroup] = useState<number | null>(null);
  const [openPair, setOpenPair] = useState<string | null>(null);

  const toggleFold = () => {
    const next = !folded;
    setFolded(next);
    writeFolded(next);
    if (next) onHighlight(null);
  };
  const toggleSection = (key: SectionKey) => setOpen((s) => ({ ...s, [key]: !s[key] }));

  const headQ = useQuery({
    queryKey: ["knowledge", "brain", brainId, "head"],
    queryFn: () => knowledge.brainPage.head(brainId),
    enabled: !folded,
  });

  const decisionsQ = useInfiniteQuery({
    queryKey: ["knowledge", "brain", brainId, "decisions", domain],
    queryFn: ({ pageParam }) => knowledge.brainPage.decisions(brainId, { domain: domain || undefined, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
    enabled: !folded && open.decisions,
  });

  const topicsQ = useQuery({
    queryKey: ["knowledge", "brain", brainId, "topics"],
    queryFn: () => knowledge.brainPage.topics(brainId),
    enabled: !folded && open.topics,
  });

  const useQ = useInfiniteQuery({
    queryKey: ["knowledge", "brain", brainId, "use"],
    queryFn: ({ pageParam }) => knowledge.brainPage.use(brainId, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.never.length, 0);
      return loaded < last.neverCount ? loaded : undefined;
    },
    enabled: !folded && open.use,
  });

  const gapsQ = useQuery({
    queryKey: ["knowledge", "brain", brainId, "gaps"],
    queryFn: () => knowledge.brainPage.gaps(brainId),
    enabled: !folded && open.gaps,
  });

  const logTextMut = useMutation({
    mutationFn: () => knowledge.brainPage.setLogText(true),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["knowledge", "brain", brainId, "gaps"] }),
  });

  const growthQ = useQuery({
    queryKey: ["knowledge", "brain", brainId, "growth"],
    queryFn: () => knowledge.brainPage.growth(brainId),
    enabled: !folded && open.growth,
  });

  const connectionsQ = useQuery({
    queryKey: ["knowledge", "brain", brainId, "connections"],
    queryFn: () => knowledge.brainPage.connections(brainId),
    enabled: !folded && open.connections,
  });

  const sharedQ = useQuery({
    queryKey: ["knowledge", "map", "shared", brainId, openPair],
    queryFn: () => knowledge.shared(brainId, openPair!),
    enabled: !folded && open.connections && !!openPair,
  });

  const originQ = useQuery({
    queryKey: ["knowledge", "brain", brainId, "origin"],
    queryFn: () => knowledge.brainPage.origin(brainId),
    enabled: !folded && open.origin,
  });

  if (folded) {
    return (
      <aside aria-label="Brain" className="min-w-0 flex items-center gap-2">
        <button type="button" className={BTN} onClick={toggleFold}>Show {name}</button>
      </aside>
    );
  }

  const head = headQ.data;
  const decisions = decisionsQ.data?.pages.flatMap((p) => p.items) ?? [];
  const domains = decisionsQ.data?.pages[0]?.domains ?? [];
  const useFirst = useQ.data?.pages[0];
  const never = useQ.data?.pages.flatMap((p) => p.never) ?? [];
  const maxWeek = Math.max(1, ...(growthQ.data?.weeks.map((w) => w.count) ?? [0]));

  return (
    <aside aria-label="Brain" className="min-w-0 space-y-4">
      <header className="space-y-1">
        <div className="flex items-center gap-2">
          <h3 className="text-[15px] font-semibold text-on-surface break-words mr-auto">{head?.name ?? name}</h3>
          <button type="button" className={BTN} onClick={toggleFold}>Fold</button>
        </div>
        {headQ.isPending && <p role="status" className="text-xs text-on-surface-variant/70">Loading</p>}
        {headQ.isError && <p className="text-error text-xs">{headQ.error.message}</p>}
        {head && (
          <p className="text-xs text-on-surface-variant">
            {`${count(head.documents, "document")}, ${head.newLast30.toLocaleString("en-US")} new in 30 days, ${head.lastUsed ? `last used ${ago(head.lastUsed)}` : "not used yet"}`}
          </p>
        )}
      </header>

      <Section title="Decisions and rules" open={open.decisions} onToggle={() => toggleSection("decisions")}>
        {domains.length > 0 && (
          <select aria-label="Filter by domain" className={`${FIELD} w-full`} value={domain} onChange={(e) => setDomain(e.target.value)}>
            <option value="">All domains</option>
            {domains.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        )}
        {decisionsQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {decisionsQ.isError && <p className="text-error text-xs">{decisionsQ.error.message}</p>}
        {decisionsQ.data && decisions.length === 0 && <p className="text-sm text-on-surface-variant/70">No decisions or rules</p>}
        <div className="divide-y divide-white/5">
          {decisions.map((d) => (
            <div key={d.ref} className="py-2 space-y-1">
              {d.replaced && <p className="text-xs text-on-surface-variant">Replaced on {when(d.replaced.date)}</p>}
              <button type="button" className={`w-full text-left text-sm whitespace-pre-wrap break-words hover:text-primary cursor-pointer ${d.replaced ? "line-through text-on-surface-variant" : "text-on-surface"}`}
                onClick={() => onOpenEntry(d.kind, d.ref)}>
                {d.text}
              </button>
              {d.reason && <p className="text-xs text-on-surface-variant">Reason: {d.reason}</p>}
              <p className="text-xs text-outline">
                {[KIND_NAME[d.kind], when(d.date), d.by, d.domain].filter(Boolean).join(", ")}
              </p>
            </div>
          ))}
        </div>
        {decisionsQ.hasNextPage && (
          <button type="button" className={BTN} disabled={decisionsQ.isFetchingNextPage} onClick={() => decisionsQ.fetchNextPage()}>
            Show more
          </button>
        )}
      </Section>

      <Section title="Topics" open={open.topics} onToggle={() => toggleSection("topics")}>
        {topicsQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {topicsQ.isError && <p className="text-error text-xs">{topicsQ.error.message}</p>}
        {topicsQ.data?.tooLittle && <p className="text-sm text-on-surface-variant/70">Too little for topics</p>}
        {topicsQ.data && !topicsQ.data.tooLittle && (
          <div className="divide-y divide-white/5">
            {topicsQ.data.groups.map((g, i) => {
              const refs = g.members.map((m) => `${m.kind}:${m.ref}`);
              const expanded = openGroup === i;
              return (
                <div key={i} className="py-2 space-y-1"
                  onMouseEnter={() => onHighlight({ refs })}
                  onMouseLeave={() => onHighlight(null)}
                  onFocus={() => onHighlight({ refs })}
                  onBlur={() => onHighlight(null)}>
                  <button type="button" aria-expanded={expanded} className="flex w-full items-center gap-2 text-left text-sm text-on-surface hover:text-primary cursor-pointer"
                    onClick={() => setOpenGroup(expanded ? null : i)}>
                    <span className="flex-1 min-w-0 truncate">{g.name}</span>
                    <span className="font-code-sm text-xs text-on-surface-variant tabular-nums">{g.count}</span>
                  </button>
                  <div className="pl-3 space-y-0.5">
                    {(expanded ? g.members : g.typical).map((m) => (
                      <button key={`${m.kind}:${m.ref}`} type="button" className="block w-full truncate text-left text-xs text-primary hover:underline cursor-pointer"
                        onClick={() => onOpenEntry(m.kind, m.ref)}>
                        {nameOf(m.kind, m.ref, m.title, "")}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title="What is used" open={open.use} onToggle={() => toggleSection("use")}>
        {useQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {useQ.isError && <p className="text-error text-xs">{useQ.error.message}</p>}
        {useFirst && (
          <>
            <p className="text-xs text-on-surface-variant">
              {useFirst.since ? `Counting since ${when(useFirst.since)}` : "No hit log recorded yet"}
            </p>
            {useFirst.top.length === 0 ? (
              <p className="text-sm text-on-surface-variant/70">Nothing found in 30 days</p>
            ) : (
              <div className="space-y-1">
                {useFirst.top.map((t) => (
                  <button key={`${t.kind}:${t.ref}`} type="button" className="flex w-full items-center gap-2 text-left text-sm text-primary hover:bg-white/5 rounded px-1 py-0.5 cursor-pointer"
                    onClick={() => onOpenEntry(t.kind, t.ref)}>
                    <span className="flex-1 min-w-0 truncate">{nameOf(t.kind, t.ref, t.title, "")}</span>
                    <span className="font-code-sm text-xs text-on-surface-variant tabular-nums">{t.count}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="pt-2 space-y-1">
              <p className="text-xs text-on-surface-variant">{`${useFirst.neverCount.toLocaleString("en-US")} ${useFirst.neverCount === 1 ? "entry" : "entries"} never found`}</p>
              {never.map((n) => (
                <button key={`${n.kind}:${n.ref}`} type="button" className="flex w-full items-center gap-2 text-left text-xs text-primary hover:underline cursor-pointer"
                  onClick={() => onOpenEntry(n.kind, n.ref)}>
                  <span className="flex-1 min-w-0 truncate">{nameOf(n.kind, n.ref, n.title, n.date)}</span>
                  <span className="text-outline">{when(n.date)}</span>
                </button>
              ))}
              {useQ.hasNextPage && (
                <button type="button" className={BTN} disabled={useQ.isFetchingNextPage} onClick={() => useQ.fetchNextPage()}>
                  Show more
                </button>
              )}
            </div>
          </>
        )}
      </Section>

      <Section title="Gaps" open={open.gaps} onToggle={() => toggleSection("gaps")}>
        {gapsQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {gapsQ.isError && <p className="text-error text-xs">{gapsQ.error.message}</p>}
        {gapsQ.data && !gapsQ.data.logText && (
          <div className="space-y-2">
            <p className="text-sm text-on-surface-variant">
              {`Question text is not stored (${count(gapsQ.data.count, "weak or empty search")}${gapsQ.data.last ? `, last ${when(gapsQ.data.last)}` : ""})`}
            </p>
            <button type="button" className={BTN} disabled={logTextMut.isPending} onClick={() => logTextMut.mutate()}>
              Store the questions
            </button>
            {logTextMut.isError && <p className="text-error text-xs">{logTextMut.error.message}</p>}
          </div>
        )}
        {gapsQ.data?.logText && (
          gapsQ.data.items.length === 0 ? (
            <p className="text-sm text-on-surface-variant/70">No gaps found</p>
          ) : (
            <div className="divide-y divide-white/5">
              {gapsQ.data.items.map((g) => (
                <div key={`${g.text}:${g.last}`} className="py-2 space-y-1"
                  onMouseEnter={() => onHighlight({ words: g.words })}
                  onMouseLeave={() => onHighlight(null)}
                  onFocus={() => onHighlight({ words: g.words })}
                  onBlur={() => onHighlight(null)}>
                  <p className="text-sm text-on-surface break-words">{g.text}</p>
                  <p className="text-xs text-outline">{`${count(g.count, "time")}, last ${when(g.last)}, ${g.callers.join(", ")}`}</p>
                  <button type="button" className={BTN} onClick={() => onWriteNote(g.text)}>Write a note</button>
                </div>
              ))}
            </div>
          )
        )}
      </Section>

      <Section title="Growth" open={open.growth} onToggle={() => toggleSection("growth")}>
        {growthQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {growthQ.isError && <p className="text-error text-xs">{growthQ.error.message}</p>}
        {growthQ.data && (
          <>
            <svg role="img" aria-label="Weekly growth over 26 weeks" viewBox="0 0 260 64" className="w-full h-16">
              {growthQ.data.weeks.map((w, i) => {
                const h = w.count > 0 ? Math.max(3, (w.count / maxWeek) * 56) : 1;
                return (
                  <rect key={w.week} x={i * 10 + 1} y={60 - h} width={8} height={h} className={w.count > 0 ? "fill-on-surface-variant" : "fill-outline-variant"}>
                    <title>{`${w.week}: ${w.count}`}</title>
                  </rect>
                );
              })}
            </svg>
            <p className="text-xs text-on-surface-variant">
              {growthQ.data.busiest ? `Busiest week: ${growthQ.data.busiest.week} (${growthQ.data.busiest.count})` : "Nothing added in 26 weeks"}
            </p>
          </>
        )}
      </Section>

      <Section title="Connections" open={open.connections} onToggle={() => toggleSection("connections")}>
        {connectionsQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {connectionsQ.isError && <p className="text-error text-xs">{connectionsQ.error.message}</p>}
        {connectionsQ.data?.items.length === 0 && <p className="text-sm text-on-surface-variant/70">No similar projects</p>}
        <div className="divide-y divide-white/5">
          {connectionsQ.data?.items.map((c) => {
            const expanded = openPair === c.other;
            return (
              <div key={c.other} className="py-2 space-y-1">
                <div className="flex items-center gap-2 text-sm">
                  <span className="flex-1 min-w-0 truncate text-on-surface">{c.name}</span>
                  <span className="font-code-sm text-xs text-on-surface-variant tabular-nums">{c.percent}%</span>
                  <button type="button" aria-expanded={expanded} className="text-xs text-primary hover:underline cursor-pointer"
                    onClick={() => setOpenPair(expanded ? null : c.other)}>
                    What they share
                  </button>
                </div>
                {expanded && (
                  <div className="pl-2 space-y-1">
                    {sharedQ.isPending && <p role="status" className="text-xs text-on-surface-variant/70">Loading</p>}
                    {sharedQ.isError && <p className="text-error text-xs">{sharedQ.error.message}</p>}
                    {sharedQ.data?.length === 0 && <p className="text-xs text-on-surface-variant/70">Nothing close enough</p>}
                    {sharedQ.data?.map((p, i) => (
                      <div key={i} className="flex items-center gap-2 text-xs">
                        {[p.a, p.b].map((s, j) => (
                          <button key={j} type="button" className="flex-1 min-w-0 truncate text-left text-primary hover:underline cursor-pointer"
                            onClick={() => onOpenEntry(s.kind, s.ref)}>
                            {nameOf(s.kind, s.ref, s.title, "")}
                          </button>
                        ))}
                        <span className="font-code-sm text-outline tabular-nums">{Math.round(p.score * 100)}%</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="Where it comes from" open={open.origin} onToggle={() => toggleSection("origin")}>
        {originQ.isPending && <p role="status" className="text-sm text-on-surface-variant/70">Loading</p>}
        {originQ.isError && <p className="text-error text-xs">{originQ.error.message}</p>}
        {originQ.data && (
          <>
            <div className="space-y-1">
              {originQ.data.kinds.map((k) => (
                <button key={k.kind} type="button" className="flex w-full items-center gap-2 text-left text-sm text-on-surface hover:text-primary cursor-pointer"
                  onMouseEnter={() => onHighlight({ kind: k.kind })}
                  onMouseLeave={() => onHighlight(null)}
                  onFocus={() => onHighlight({ kind: k.kind })}
                  onBlur={() => onHighlight(null)}>
                  <span className="flex-1">{KIND_LABEL[k.kind]}</span>
                  <span className="font-code-sm text-xs text-on-surface-variant tabular-nums">{k.count}</span>
                  <span className="text-xs text-outline">{k.newest ? when(k.newest) : "-"}</span>
                </button>
              ))}
            </div>
            {originQ.data.sources.length > 0 && (
              <div className="pt-2 space-y-1 border-t border-white/5">
                {originQ.data.sources.map((s) => (
                  <p key={s.source} className="text-xs text-on-surface-variant">
                    {s.stale
                      ? `${s.source}: nothing new since ${s.since ? dayMonth(s.since) : "ever"}`
                      : `${s.source}: ${s.count.toLocaleString("en-US")}${s.newest ? `, newest ${when(s.newest)}` : ""}`}
                  </p>
                ))}
              </div>
            )}
          </>
        )}
      </Section>
    </aside>
  );
}
