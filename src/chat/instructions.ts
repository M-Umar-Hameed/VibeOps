import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fenceUntrusted } from "../relay/prompts.js";

export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
export const INSTRUCTION_CAP = 12_000;

export function projectInstructions(copyDir: string): string {
  for (const file of INSTRUCTION_FILES) {
    const full = join(copyDir, file);
    if (!existsSync(full)) continue;
    let text: string;
    try {
      text = readFileSync(full, "utf-8");
    } catch {
      return "";
    }
    const cut = text.length > INSTRUCTION_CAP;
    const fenced = fenceUntrusted(`project instructions: ${file}`, cut ? text.slice(0, INSTRUCTION_CAP) : text);
    return cut
      ? `${fenced}\nCut after ${INSTRUCTION_CAP} characters; the rest is in ${file} (read it with the Read tool).`
      : fenced;
  }
  return "";
}
