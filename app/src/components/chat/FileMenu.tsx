import { PickMenu } from "./PickMenu.js";

export type AtMatch = { start: number; end: number; query: string };

// Match "@" only at the start of text or after whitespace so addresses like "a@b.c" do not open the list.
export function atMatch(text: string, caret: number): AtMatch | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { start: m.index + m[1].length, end: before.length, query: m[2] };
}

export function rankFiles(files: readonly string[], query: string, limit = 8): string[] {
  const q = query.trim().toLowerCase();
  const ranked: { path: string; rank: number }[] = [];
  for (const p of files) {
    if (!q) {
      ranked.push({ path: p, rank: 0 });
      continue;
    }
    const lower = p.toLowerCase();
    const slash = lower.lastIndexOf("/");
    const name = slash === -1 ? lower : lower.slice(slash + 1);
    if (name.startsWith(q)) ranked.push({ path: p, rank: 0 });
    else if (name.includes(q)) ranked.push({ path: p, rank: 1 });
    else if (lower.includes(q)) ranked.push({ path: p, rank: 2 });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return ranked.slice(0, limit).map((r) => r.path);
}

export function atInsert(filePath: string): string {
  return /\s/.test(filePath) ? `@"${filePath}" ` : `@${filePath} `;
}

export function FileMenu({
  items,
  active,
  onPick,
  onHover,
}: {
  items: readonly string[];
  active: number;
  onPick: (filePath: string) => void;
  onHover: (index: number) => void;
}) {
  return (
    <PickMenu
      ariaLabel="Files"
      items={items.map((p) => {
        const slash = p.lastIndexOf("/");
        return slash === -1
          ? { key: p, label: p }
          : { key: p, label: p.slice(slash + 1), hint: p.slice(0, slash) };
      })}
      active={active}
      onPick={(item) => onPick(item.key)}
      onHover={onHover}
    />
  );
}
