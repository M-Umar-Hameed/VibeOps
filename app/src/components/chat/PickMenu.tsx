export type PickMenuItem = { key: string; label: string; hint?: string };

export function PickMenu({
  items,
  active,
  onPick,
  onHover,
  ariaLabel,
}: {
  items: readonly PickMenuItem[];
  active: number;
  onPick: (item: PickMenuItem) => void;
  onHover: (index: number) => void;
  ariaLabel: string;
}) {
  if (!items.length) return null;
  return (
    <div
      role="listbox"
      aria-label={ariaLabel}
      className="max-h-56 overflow-y-auto rounded-lg border border-white/10 bg-surface-container p-1 space-y-0.5"
    >
      {items.map((item, i) => {
        const selected = i === active;
        return (
          <button
            key={item.key}
            type="button"
            role="option"
            aria-selected={selected}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(item);
            }}
            className={`w-full h-9 px-2.5 flex items-center gap-3 rounded-lg text-left text-sm transition-colors duration-150 ${
              selected
                ? "bg-surface-container-highest text-on-surface"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <span className="font-mono text-xs text-on-surface shrink-0">{item.label}</span>
            {item.hint && <span className="text-xs text-outline truncate">{item.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}
