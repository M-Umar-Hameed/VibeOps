import { useEffect, useState } from "react";
import { EFFORT_WORDS, splitEffort, type Meta } from "../../api/chat.js";
import { duration } from "./Steps.js";

function formatMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : duration(ms);
}

function formatModel(meta: Meta): string {
  if (meta.model) {
    const { model: bare, effort } = splitEffort(meta.model);
    if (bare) return effort ? `${bare} ${EFFORT_WORDS[effort].toLowerCase()}` : bare;
  }
  return meta.agent ?? "";
}

function formatTps(use: Meta["use"]): string {
  if (!use?.out || use.out <= 0 || !use.genMs || use.genMs <= 0) return "";
  const tps = (use.out / use.genMs) * 1000;
  return `${tps < 10 ? tps.toFixed(1) : String(Math.round(tps))} tok/s`;
}

export function InfoLine({ meta, stepCount = 0 }: { meta?: Meta | null; stepCount?: number }) {
  const [open, setOpen] = useState(false);
  if (!meta) return null;

  const use = meta.use;
  const summary = [
    meta.ms && meta.ms > 0 ? duration(meta.ms) : "",
    formatTps(use),
    formatModel(meta),
  ].filter(Boolean).join(", ");

  const rows: [string, string][] = [];
  if (use?.in && use.in > 0) rows.push(["Read new", use.in.toLocaleString("en-US")]);
  if (use?.cached && use.cached > 0) rows.push(["From the cache", use.cached.toLocaleString("en-US")]);
  if (use?.out && use.out > 0) rows.push(["Written", use.out.toLocaleString("en-US")]);
  if (use?.firstMs && use.firstMs > 0) rows.push(["First sign after", formatMs(use.firstMs)]);
  if (use?.waitMs && use.waitMs > 0) rows.push(["Waited for you", formatMs(use.waitMs)]);
  if (meta.cost && meta.cost > 0) rows.push(["Cost", `$${(meta.cost / 1e6).toFixed(meta.cost < 10_000 ? 4 : 2)}`]);
  if (stepCount > 0) rows.push(["Steps", String(stepCount)]);
  if (meta.lane) rows.push(["Lane", meta.lane]);

  if (!summary && !rows.length) return null;
  if (!rows.length) return <span className="text-xs text-outline">{summary}</span>;

  return (
    <span className="inline-flex flex-col items-start">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="text-xs text-outline hover:text-on-surface transition-colors duration-150"
      >
        {summary || "Details"}
      </button>
      {open && (
        <dl className="mt-1 space-y-0.5 text-xs text-outline">
          {rows.map(([label, value]) => (
            <div key={label} className="flex gap-2">
              <dt>{label}</dt>
              <dd className="text-on-surface-variant">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </span>
  );
}

export function RunningInfoLine() {
  const [start] = useState(Date.now);
  const [now, setNow] = useState(start);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="text-xs text-outline">{duration(now - start)}</span>;
}
