import { afterAll, beforeEach, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFileTools } from "../src/chat/file-tools.js";
import { checkPathLimits } from "../src/chat/gate.js";

const dir = mkdtempSync(join(tmpdir(), "edit-message-"));
const file = join(dir, "cart.test.js");
const text = 'import { a } from "./a.js";\n\ntest("one", () => {\n  check(a(1), 2);\n});\n\ntest("two", () => {\n  check(a(2), 3);\n});\n';
const edit = buildFileTools({ allow: async () => ({ kind: "allow" }), copyDir: dir, signal: new AbortController().signal, home: dir })
  .find((t) => t.name === "edit_file")!;
const run = (...edits: { old: string; new: string }[]) => edit.run({ path: "cart.test.js", edits });

beforeEach(() => writeFileSync(file, text));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a path with a slash in front is a file of the project when the project has its first folder", async () => {
  const asked: unknown[] = [];
  const tools = buildFileTools({ allow: async (_t, input) => { asked.push(input); return { kind: "allow" }; }, copyDir: dir, signal: new AbortController().signal, home: dir });
  const call = (name: string, args: object) => tools.find((t) => t.name === name)!.run(args);
  mkdirSync(join(dir, "vibeops-src"), { recursive: true });
  writeFileSync(join(dir, "vibeops-src", "a.js"), "export const a = 1;\n");
  expect(await call("read_file", { path: "/vibeops-src/a.js" })).toContain("export const a = 1;");
  expect(await call("write_file", { path: "/vibeops-src/new.js", content: "x\n" })).toContain("vibeops-src/new.js");
  expect(existsSync(join(dir, "vibeops-src", "new.js"))).toBe(true);
  const other = process.platform === "win32" ? "\\vibeops-src\\a.js" : "/vibeops-src/a.js";
  expect(await call("edit_file", { path: other, edits: [{ old: "a = 1", new: "a = 2" }] })).toContain("edited");
  expect(JSON.stringify(asked)).not.toMatch(/"path":"([A-Z]:)?(\/|\\\\)vibeops-src/);

  // A folder the project does not have stays what it is, and the check refuses it as before.
  asked.length = 0;
  await call("read_file", { path: "/vibeops-not-there/a.js" });
  expect(checkPathLimits((asked[0] as { path: string }).path, dir, null, false)).toMatch(/^refused: .* is outside the project folder/);
});

test("one line too many: the message names it, and no edit is written", async () => {
  const said = await run(
    { old: 'import { a } from "./a.js";', new: 'import { a, b } from "./a.js";' },
    { old: 'test("two", () => {\n  check(a(2), 3);\n});\n}', new: "x" },
  );
  expect(said).toContain("text not found for edit 2 in cart.test.js, nothing was written.");
  expect(said).toContain('Lines 1 to 3 of your old text are lines 7 to 9 of the file, but its line 4 is "}" and the file has "" there.');
  expect(readFileSync(file, "utf8")).toBe(text);
});

test("blank lines and spaces at line ends do not stop an edit when only one place fits", async () => {
  // One blank line too many, as small models write it.
  expect(await run({ old: 'import { a } from "./a.js";\n\n\ntest("one"', new: 'import { b } from "./b.js";\n\ntest("one"' })).toBe("edited cart.test.js (1 edit)");
  expect(readFileSync(file, "utf8")).toBe(text.replace('import { a } from "./a.js";', 'import { b } from "./b.js";'));

  // A blank line missing, spaces at a line end of the file, and line ends of Windows.
  writeFileSync(file, text.replace("check(a(1), 2);", "check(a(1), 2);  ").replace(/\n/g, "\r\n"));
  expect(await run({ old: '  check(a(1), 2);\n});\ntest("two", () => {\n', new: '  check(a(1), 1);\n});\n\ntest("zwei", () => {\n' })).toContain("edited");
  expect(readFileSync(file, "utf8")).toBe(text.replace("check(a(1), 2);", "check(a(1), 1);").replace('"two"', '"zwei"').replace(/\n/g, "\r\n"));

  // Taken out: no empty line stays behind.
  writeFileSync(file, text);
  await run({ old: 'import { a } from "./a.js";\n\n\ntest("one", () => {\n  check(a(1), 2);\n});\n', new: "" });
  expect(readFileSync(file, "utf8")).toBe('\ntest("two", () => {\n  check(a(2), 3);\n});\n');
});

test("two places that fit only without their blank lines stay untouched", async () => {
  const twice = "one();\n\nlast();\n\none();\n\nlast();\n";
  writeFileSync(file, twice);
  expect(await run({ old: "one();\nlast();", new: "x" })).toContain("nothing was written.");
  // Brackets alone name no place.
  writeFileSync(file, "a {\n}\n\n}\n");
  expect(await run({ old: "}\n}", new: "x" })).toContain("nothing was written.");
  expect(readFileSync(file, "utf8")).toBe("a {\n}\n\n}\n");
});

test("only the spaces differ: the message says which lines to copy", async () => {
  const said = await run({ old: 'test("one", () => {\n    check(a(1), 2);\n});', new: "x" });
  expect(said).toContain("Only the spaces differ: copy lines 3 to 5 exactly.");
});

test("an invented folder: the refusal names the file that is meant", () => {
  const outside = join(tmpdir(), "workspace");
  expect(checkPathLimits(join(outside, "cart.test.js"), dir, null, false)).toMatch(/is outside the project folder\. Paths are relative to that folder: cart\.test\.js$/);
  expect(checkPathLimits(join(outside, "none.js"), dir, null, false)).toMatch(/is outside the project folder\. Paths are relative to that folder$/);
});

test("a text that is nowhere gets the nearest lines alone", async () => {
  const said = await run({ old: "check(a(9), 9);", new: "x" });
  expect(said).toContain("nothing was written. Nearest lines:");
});
