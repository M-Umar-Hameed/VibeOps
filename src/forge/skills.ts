import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSkillMeta } from "../skills/marketplace.js";

export interface SkillMeta { name: string; description: string; path: string }

const SKILL_BODY_CAP = 16000;

// Directory names under a skills root. Missing dir -> []. Moved here from
// src/api/forge-routes.ts so the /forge/skills route and the pipeline share it.
export function listSkillDir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

// Every <dir>/SKILL.md under <workdir>/.claude/skills and ~/.claude/skills.
// workdir first, workdir wins on a name clash, optional allowlist (case-insensitive,
// empty means no filter). name = frontmatter name else dir; description = frontmatter
// description else "". A dir without a readable SKILL.md is skipped.
export function listSkills(workdir: string, allowlist?: string[]): SkillMeta[] {
  const roots = [join(workdir, ".claude", "skills"), join(homedir(), ".claude", "skills")];
  const byName = new Map<string, SkillMeta>();
  for (const root of roots) {
    for (const dir of listSkillDir(root)) {
      const path = join(root, dir, "SKILL.md");
      let meta: { name: string; description: string };
      try {
        meta = readSkillMeta(path, dir);
      } catch {
        continue; // no SKILL.md in this dir
      }
      if (!byName.has(meta.name)) {
        byName.set(meta.name, { name: meta.name, description: meta.description, path });
      }
    }
  }
  if (allowlist?.length) {
    const allow = new Set(allowlist.map((n) => n.toLowerCase()));
    return [...byName.values()].filter((s) => allow.has(s.name.toLowerCase()));
  }
  return [...byName.values()];
}

// forge.skillAllowlist value: JSON array of skill names. Unset, invalid, non-array
// or empty -> undefined (no filter). Invalid JSON warns so a typo is visible.
export function parseSkillAllowlist(raw: string | null | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v) && v.length && v.every((n) => typeof n === "string")) return v;
  } catch { /* fallthrough */ }
  console.warn("forge: forge.skillAllowlist is not a JSON array of names; ignored");
  return undefined;
}

// An agent's own skillAllowlist (relay.json) narrows the run catalogue for that stage,
// so a small-context local model is not handed the full index; [] means no skills.
export function skillsForAgent(skills: SkillMeta[], allowlist?: string[]): SkillMeta[] {
  if (!allowlist) return skills;
  const allow = new Set(allowlist.map((n) => n.toLowerCase()));
  return skills.filter((s) => allow.has(s.name.toLowerCase()));
}

// SKILL.md body with the leading frontmatter block removed, capped at 16000
// chars with a trailing "[skill truncated]" line when cut.
export function readSkillBody(path: string): string {
  const text = readFileSync(path, "utf-8");
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  if (body.length <= SKILL_BODY_CAP) return body;
  return body.slice(0, SKILL_BODY_CAP) + "\n[skill truncated]";
}

function dedupeCap(names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) if (!out.includes(n) && out.length < 3) out.push(n);
  return out;
}

// LAST line matching /^\s*Skills:\s*(.*)$/im, split on commas, trimmed, lowered,
// "none" and unknown names dropped, deduped, capped at 3 in written order.
export function parsePlanSkills(plan: string, known: string[]): string[] {
  const knownLower = new Set(known.map((k) => k.toLowerCase()));
  const last = [...plan.matchAll(/^\s*Skills:\s*(.*)$/gim)].at(-1);
  if (!last) return [];
  return dedupeCap(
    last[1].split(",").map((s) => s.trim().toLowerCase())
      .filter((s) => s && s !== "none" && knownLower.has(s)),
  );
}

// Every standalone /name token whose name is known (what the "/" autocomplete inserts).
export function parseOperatorSkills(extra: string, known: string[]): string[] {
  const knownLower = new Set(known.map((k) => k.toLowerCase()));
  const tokens = [...extra.matchAll(/(?<![\w./:-])\/([A-Za-z0-9_:-]+(?:\.[A-Za-z0-9_:-]+)*)(?![\w/:-]|\.\w)/g)].map((m) => m[1].toLowerCase());
  return dedupeCap(tokens.filter((t) => knownLower.has(t)));
}

export const SKILL_INDEX_CAP = 12000;
const SKILL_DESC_CAP = 140;
const SKILL_INDEX_HEAD = "Available skills:\n";
const NAMES_ONLY = "Other skills (names only): ";
const INDEX_TAIL_RESERVE = 60; // room for the "... and N more skills not listed" line

// First sentence of a description, whitespace collapsed, at most 140 chars.
function firstSentence(desc: string): string {
  const flat = desc.replace(/\s+/g, " ").trim();
  const s = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat;
  return s.length > SKILL_DESC_CAP ? s.slice(0, SKILL_DESC_CAP - 3) + "..." : s;
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/);
}

// Plan-prompt skill index. Under SKILL_INDEX_CAP: one line per skill. Over it: skills
// sharing a 4+ letter word with the ticket keep full lines; the rest are names only,
// comma-separated; names past the budget are counted in a trailing "... and N more" line.
export function formatSkillIndex(skills: SkillMeta[], ticketText = "", cap = SKILL_INDEX_CAP): string {
  if (!skills.length) return "";
  const line = (s: SkillMeta) => `- ${s.name}: ${firstSentence(s.description)}`;
  const full = SKILL_INDEX_HEAD + skills.map(line).join("\n");
  if (full.length <= cap) return full;

  const ticketWords = new Set(wordsOf(ticketText).filter((w) => w.length >= 4));
  const matched = (s: SkillMeta) =>
    wordsOf(`${s.name} ${firstSentence(s.description)}`).some((w) => ticketWords.has(w));
  const matchedSkills = skills.filter(matched);
  const budget = Math.max(SKILL_INDEX_HEAD.length, cap - INDEX_TAIL_RESERVE);

  const lines: string[] = [];
  let used = SKILL_INDEX_HEAD.length;
  let i = 0;
  for (; i < matchedSkills.length; i++) {
    const l = line(matchedSkills[i]);
    if (used + l.length + 1 > budget) break;
    lines.push(l);
    used += l.length + 1;
  }

  const names = [...matchedSkills.slice(i), ...skills.filter((s) => !matched(s))].map((s) => s.name);
  let namesText = "";
  let count = 0;
  for (const n of names) {
    const candidate = count ? `${namesText}, ${n}` : `${NAMES_ONLY}${n}`;
    if (used + candidate.length + 1 > budget) break;
    namesText = candidate;
    count++;
  }

  const omitted = names.length - count;
  const body = [...lines, namesText, omitted ? `... and ${omitted} more skills not listed` : ""]
    .filter(Boolean).join("\n");
  return SKILL_INDEX_HEAD + body;
}

export function formatSkillBodies(skills: SkillMeta[]): string {
  return skills.map((s) => `\n### Skill: ${s.name}\n${readSkillBody(s.path)}\n`).join("");
}
