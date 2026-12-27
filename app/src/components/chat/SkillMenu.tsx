import { PickMenu } from "./PickMenu.js";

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
  return skills.filter((s) => s.name.toLowerCase().startsWith(q));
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
  return (
    <PickMenu
      ariaLabel="Skills"
      items={items.map((skill) => ({
        key: skill.name,
        label: `/${skill.name}`,
        hint: skill.description || undefined,
      }))}
      active={active}
      onPick={(item) => {
        const skill = items.find((s) => s.name === item.key);
        if (skill) onPick(skill);
      }}
      onHover={onHover}
    />
  );
}
