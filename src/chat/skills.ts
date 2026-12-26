import { homedir } from "node:os";
import {
  formatSkillBodies,
  formatSkillIndex,
  listSkills,
  parseOperatorSkills,
  readSkillBody,
  skillsForAgent,
  type SkillMeta,
} from "../forge/skills.js";
import type { ToolDef } from "./http-lane.js";

export const SMALL_WINDOW_TOKENS = 32_000;
export const SMALL_INDEX_CAP = 4_000; // 1,000 tokens at 4 chars/token

export function chatSkills(folder?: string, allowlist?: string[]): SkillMeta[] {
  return skillsForAgent(listSkills(folder ?? homedir()), allowlist);
}

export function chatSkillIndex(skills: SkillMeta[], userBody = "", contextTokens?: number): string {
  const cap = contextTokens !== undefined && contextTokens < SMALL_WINDOW_TOKENS ? SMALL_INDEX_CAP : undefined;
  return formatSkillIndex(skills, userBody, cap);
}

export function inlineSkills(body: string, skills: SkillMeta[]): string {
  if (!skills.length || !body.includes("/")) return "";
  const names = parseOperatorSkills(body, skills.map((s) => s.name));
  if (!names.length) return "";
  const byLower = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  const picked = names.map((n) => byLower.get(n)).filter((s): s is SkillMeta => !!s);
  return formatSkillBodies(picked).trimStart();
}

export function withFront(front: string, userBody: string): string {
  return front ? `${front}\n\nThe owner's message:\n${userBody}` : userBody;
}

export function chatSkillBlock(skills: SkillMeta[], userBody = "", contextTokens?: number): string {
  return [chatSkillIndex(skills, userBody, contextTokens), inlineSkills(userBody, skills)].filter(Boolean).join("\n\n");
}

export function readChatSkill(skills: SkillMeta[], rawName: string): { ok: true; text: string } | { ok: false; text: string } {
  const name = rawName.trim();
  const match = skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!match) {
    const avail = skills.map((s) => s.name).join(", ") || "none";
    return { ok: false, text: `unknown skill "${name}". Available: ${avail}` };
  }
  return { ok: true, text: readSkillBody(match.path) };
}

export function skillReadTool(skills: SkillMeta[]): ToolDef {
  return {
    name: "skill_read",
    description: "Read the body of one skill from the available skills list.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    async run(args) {
      const name = (args as { name?: unknown } | null)?.name;
      if (typeof name !== "string" || !name.trim()) return "skill_read needs {name}";
      return readChatSkill(skills, name).text;
    },
  };
}
