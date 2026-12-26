import { useEffect, useMemo, useRef, useState } from "react";
import { SkillMenu, filterSkills, slashMatch, type SkillItem } from "../../components/chat/SkillMenu.js";
import type { Skill } from "./types.js";

type PromptComposerProps = {
  extraPrompt: string;
  onExtraPromptChange: (v: string) => void;
  skills: Skill[];
};

export function PromptComposer({ extraPrompt, onExtraPromptChange, skills }: PromptComposerProps) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(extraPrompt.length);
  const [activeIdx, setActiveIdx] = useState(0);
  const [dismissed, setDismissed] = useState<string>();

  const items = useMemo<SkillItem[]>(() => skills.map((s) => ({ name: s.name, description: "" })), [skills]);
  const match = useMemo(() => slashMatch(extraPrompt, caret), [extraPrompt, caret]);
  const filtered = useMemo(() => (match ? filterSkills(items, match.query) : []), [match, items]);
  const matchKey = match ? `${match.start}:${match.query}` : undefined;
  const menuOpen = !!match && filtered.length > 0 && dismissed !== matchKey;
  const safeActive = filtered.length ? Math.min(activeIdx, filtered.length - 1) : 0;

  useEffect(() => { setActiveIdx(0); }, [matchKey]);

  const pickSkill = (skill: SkillItem) => {
    if (!match) return;
    const insert = `/${skill.name} `;
    const next = extraPrompt.slice(0, match.start) + insert + extraPrompt.slice(match.end);
    const nextCaret = match.start + insert.length;
    onExtraPromptChange(next);
    setCaret(nextCaret);
    setActiveIdx(0);
    setDismissed(undefined);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  return (
    <div className="flex flex-col gap-1 relative">
      <label className="text-xs text-on-surface-variant">Operator prompt</label>
      <textarea
        ref={box}
        className="bg-surface-container-lowest border border-white/10 rounded-lg px-3 py-2 text-sm text-on-surface outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim min-h-[80px] resize-y"
        aria-label="Operator prompt"
        placeholder="Extra instructions for this run (optional). Type / for skills."
        value={extraPrompt}
        onChange={(e) => {
          const val = e.target.value;
          setCaret(e.target.selectionStart ?? val.length);
          setDismissed(undefined);
          onExtraPromptChange(val);
        }}
        onClick={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
        onKeyUp={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
            setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || !menuOpen) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIdx((safeActive + 1) % filtered.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx((safeActive - 1 + filtered.length) % filtered.length);
          } else if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            pickSkill(filtered[safeActive]);
          } else if (e.key === "Escape") {
            e.preventDefault();
            setDismissed(matchKey);
          }
        }}
      />
      {menuOpen && (
        <div className="absolute bottom-full left-0 mb-1 w-64 z-10 shadow-lg">
          <SkillMenu items={filtered} active={safeActive} onPick={pickSkill} onHover={setActiveIdx} />
        </div>
      )}
    </div>
  );
}
