export type SkillItem = { name: string; description: string };

export type SlashMatch = { start: number; end: number; query: string };

// Match "/" only at the start of the text or after whitespace so paths like "a/b" do not open the menu.
export function slashMatch(text: string, caret: number): SlashMatch | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const m = /(^|\s)\/([A-Za-z0-9_.:-]*)$/.exec(before);
  if (!m) return null;
  return { start: m.index + m[1].length, end: before.length, query: m[2] };
}

export function filterSkills(skills: readonly SkillItem[], query: string): SkillItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...skills];
  const starts: SkillItem[] = [];
  const contains: SkillItem[] = [];
  for (const s of skills) {
    const name = s.name.toLowerCase();
    if (name.startsWith(q)) starts.push(s);
    else if (name.includes(q) || s.description.toLowerCase().includes(q)) contains.push(s);
  }
  return [...starts, ...contains];
}

export function SkillMenu({
  items,
  active,
  onPick,
  onHover,
}: {
  items: readonly SkillItem[];
  active: number;
  onPick: (skill: SkillItem) => void;
  onHover: (index: number) => void;
}) {
  if (!items.length) return null;
  return (
    <div
      role="listbox"
      aria-label="Skills"
      className="max-h-56 overflow-y-auto rounded-lg border border-white/10 bg-surface-container p-1 space-y-0.5"
    >
      {items.map((skill, i) => {
        const selected = i === active;
        return (
          <button
            key={skill.name}
            type="button"
            role="option"
            aria-selected={selected}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(skill);
            }}
            className={`w-full h-9 px-2.5 flex items-center gap-3 rounded-lg text-left text-sm transition-colors duration-150 ${
              selected ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <span className="font-mono text-xs text-on-surface shrink-0">/{skill.name}</span>
            {skill.description && <span className="text-xs text-outline truncate">{skill.description}</span>}
          </button>
        );
      })}
    </div>
  );
}
