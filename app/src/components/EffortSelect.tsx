import { FIELD } from "../lib/ui.js";
import { EFFORT_WORDS, splitEffort, withEffort } from "../api/chat.js";

export function keepEffort(oldText: string, newBare: string, newLevels: string[] | undefined): string {
  const { effort } = splitEffort(oldText);
  return effort && newLevels?.includes(effort) ? withEffort(newBare, effort) : newBare;
}

export function isEffortError(message?: string): boolean {
  return !!message && /effort level/i.test(message);
}

export const QUIET_SELECT = "h-7 min-w-0 max-w-48 px-1.5 rounded-md border-0 bg-transparent text-xs text-on-surface-variant hover:text-on-surface hover:bg-surface-container-highest focus:bg-surface-container-highest focus:text-on-surface focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim [field-sizing:content] disabled:opacity-50 disabled:cursor-not-allowed";

export function EffortSelect({ model, levels, onChange, error, label = "Effort", quiet = false }: {
  model: string;
  levels: string[] | undefined;
  onChange: (model: string) => void;
  error?: string;
  label?: string;
  quiet?: boolean;
}) {
  const list = levels ?? [];
  const { effort } = splitEffort(model);
  const value = effort && list.includes(effort) ? effort : "";
  if (!list.length) return error ? <p role="alert" className="text-error text-xs">{error}</p> : null;
  return (
    <span className="inline-flex flex-col gap-1 min-w-0">
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(withEffort(model, e.target.value || undefined))}
        className={quiet ? QUIET_SELECT : FIELD}
      >
        <option value="">{quiet ? "Default effort" : "Default"}</option>
        {list.map((lvl) => (
          <option key={lvl} value={lvl}>{EFFORT_WORDS[lvl as keyof typeof EFFORT_WORDS] ?? lvl}</option>
        ))}
      </select>
      {error && <p role="alert" className="text-error text-xs">{error}</p>}
    </span>
  );
}
