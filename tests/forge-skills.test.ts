import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  listSkills, readSkillBody, parsePlanSkills, parseOperatorSkills, formatSkillIndex,
  parseSkillAllowlist, skillsForAgent,
} from "../src/forge/skills.js";

function writeSkill(root: string, dir: string, frontmatter: string, body: string): string {
  const d = join(root, ".claude", "skills", dir);
  mkdirSync(d, { recursive: true });
  const path = join(d, "SKILL.md");
  writeFileSync(path, `---\n${frontmatter}\n---\n${body}`);
  return path;
}

let home: string, workdir: string, prevHome: string | undefined, prevProfile: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-home-"));
  workdir = mkdtempSync(join(tmpdir(), "skills-wd-"));
  prevHome = process.env.HOME; prevProfile = process.env.USERPROFILE;
  process.env.HOME = home; process.env.USERPROFILE = home;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("listSkills reads both roots, workdir wins on a name clash, frontmatter falls back to dir name", () => {
  writeSkill(home, "alpha", "name: alpha\ndescription: home alpha", "home body");
  writeSkill(home, "beta", "name: beta\ndescription: home beta", "beta body");
  writeSkill(workdir, "alpha", "name: alpha\ndescription: workdir alpha", "workdir body");
  writeSkill(workdir, "gamma", "description: no name here", "gamma body");
  const byName = Object.fromEntries(listSkills(workdir).map((s) => [s.name, s]));
  expect(byName.alpha.description).toBe("workdir alpha");
  expect(byName.beta.description).toBe("home beta");
  expect(byName.gamma).toBeTruthy();
});

test("listSkills lists workdir skills before home skills", () => {
  writeSkill(home, "alpha", "name: alpha\ndescription: home alpha", "home body");
  writeSkill(workdir, "zeta", "name: zeta\ndescription: workdir zeta", "workdir body");
  expect(listSkills(workdir).map((s) => s.name)[0]).toBe("zeta");
});

test("listSkills filters with allowlist case-insensitively and returns all when allowlist is empty", () => {
  writeSkill(home, "alpha", "name: alpha\ndescription: home alpha", "home body");
  writeSkill(home, "beta", "name: beta\ndescription: home beta", "beta body");
  writeSkill(workdir, "gamma", "name: gamma\ndescription: workdir gamma", "gamma body");
  expect(listSkills(workdir, ["BETA", "gamma"]).map((s) => s.name)).toEqual(["gamma", "beta"]);
  expect(listSkills(workdir, []).map((s) => s.name)).toEqual(["gamma", "alpha", "beta"]);
});

test("parseSkillAllowlist parses JSON array of names or returns undefined", () => {
  expect(parseSkillAllowlist('["a","b"]')).toEqual(["a", "b"]);
  expect(parseSkillAllowlist(undefined)).toBeUndefined();
  expect(parseSkillAllowlist("")).toBeUndefined();
  expect(parseSkillAllowlist("[]")).toBeUndefined();
  expect(parseSkillAllowlist("not json")).toBeUndefined();
  expect(parseSkillAllowlist('{"a":1}')).toBeUndefined();
  expect(parseSkillAllowlist('[1]')).toBeUndefined();
});

test("listSkills returns [] when the skills roots are missing", () => {
  expect(listSkills(join(tmpdir(), "no-such-dir-xyz-123"))).toEqual([]);
});

test("readSkillBody strips frontmatter and caps at 16000 with a truncation marker", () => {
  const p = writeSkill(workdir, "big", "name: big\ndescription: d", "X".repeat(20000));
  const body = readSkillBody(p);
  expect(body.startsWith("X")).toBe(true);
  expect(body).not.toContain("name: big");
  expect(body.endsWith("[skill truncated]")).toBe(true);
});

test("readSkillBody returns the full body under the cap with no marker", () => {
  const p = writeSkill(workdir, "small", "name: small\ndescription: d", "short body");
  expect(readSkillBody(p)).toContain("short body");
  expect(readSkillBody(p)).not.toContain("[skill truncated]");
});

test("parsePlanSkills takes the LAST Skills line, drops unknown and none, caps at 3, case-insensitive", () => {
  const known = ["a", "b", "c", "d"];
  expect(parsePlanSkills("Skills: x\nmid\nSkills: a, b, unknown, none", known)).toEqual(["a", "b"]);
  expect(parsePlanSkills("Skills: a, b, c, d", known)).toEqual(["a", "b", "c"]);
  expect(parsePlanSkills("Skills: none", known)).toEqual([]);
  expect(parsePlanSkills("no skills line", known)).toEqual([]);
  expect(parsePlanSkills("Skills: A", ["a"])).toEqual(["a"]);
});

test("parseOperatorSkills finds known /tokens, dedupes and caps at 3", () => {
  const known = ["demo", "forge", "docx"];
  expect(parseOperatorSkills("please use /demo and /forge", known)).toEqual(["demo", "forge"]);
  expect(parseOperatorSkills("/demo /demo /unknown", known)).toEqual(["demo"]);
  expect(parseOperatorSkills("no tokens", known)).toEqual([]);
});

test("parseOperatorSkills ignores /name inside paths and URLs, allows trailing punctuation", () => {
  const known = ["demo", "forge", "plan", "skills", "y"];
  expect(parseOperatorSkills("Review: src/plan/x.ts breaks; see /skills/y and https://h/forge/demo", known)).toEqual([]);
  expect(parseOperatorSkills("use /demo, then (/forge).", known)).toEqual(["demo", "forge"]);
  expect(parseOperatorSkills("/demo.", known)).toEqual(["demo"]);
});

test("formatSkillIndex is empty for no skills, else 'name: description' lines", () => {
  expect(formatSkillIndex([])).toBe("");
  const s = formatSkillIndex([{ name: "demo", description: "d", path: "/x" }]);
  expect(s).toContain("Available skills:");
  expect(s).toContain("- demo: d");
});

const mk = (name: string, description: string) => ({ name, description, path: "/x" });

test("the skill index stays under the cap with 200 skills", () => {
  const list = Array.from({ length: 200 }, (_, i) => mk(`skill-${i}`, "D".repeat(399) + "."));
  const out = formatSkillIndex(list, "unrelated title");
  expect(out.length).toBeLessThanOrEqual(12000);
  for (const s of list) expect(out).toContain(s.name);
});

test("a skill that matches the ticket keeps its description", () => {
  const list = [
    ...Array.from({ length: 200 }, (_, i) => mk(`filler-${i}`, `Generic helper ${i} ${"w".repeat(120)}. Extra.`)),
    mk("pdf-tools", "Merge pdf files. Extra detail."),
  ];
  const out = formatSkillIndex(list, "merge pdf report");
  expect(out).toContain("- pdf-tools: Merge pdf files.");
  expect(out).not.toContain("Extra detail");
  expect(out).toContain("filler-0, ");
  expect(out).not.toContain("- filler-0:");
});

test("a short list is unchanged except for long descriptions", () => {
  const long = "L".repeat(300);
  const out = formatSkillIndex([
    mk("short", "Short one."),
    mk("two", "First sentence here. Second sentence here."),
    mk("long", long),
  ]);
  expect(out).toContain("- short: Short one.\n");
  expect(out).toContain("- two: First sentence here.\n");
  expect(out).not.toContain("Second sentence");
  const longLine = out.split("\n").find((l) => l.startsWith("- long: "))!;
  expect(longLine.length - "- long: ".length).toBeLessThanOrEqual(140);
  expect(out).not.toContain("names only");
});

test("skillsForAgent narrows the catalogue to the agent's own allowlist", () => {
  const all = [{ name: "Debug", description: "d", path: "/a" }, { name: "seo", description: "s", path: "/b" }];
  expect(skillsForAgent(all)).toBe(all);
  expect(skillsForAgent(all, ["debug"]).map((s) => s.name)).toEqual(["Debug"]);
  expect(skillsForAgent(all, [])).toEqual([]);
});
