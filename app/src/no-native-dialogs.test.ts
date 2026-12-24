import { expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name).replace(/\\/g, "/");
    if (e.isDirectory()) return sources(p);
    return /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) ? [p] : [];
  });
}

// The desktop window replaces confirm with a function that returns a promise, which is always true.
test("no source asks with a dialog of the browser", () => {
  const offenders = sources("src").filter((f) => {
    const code = readFileSync(f, "utf8").replace(/^\s*\/\/.*$/gm, "");
    return /(?<![.\w])(confirm|alert|prompt)\(|window\.(confirm|alert|prompt)\b/.test(code);
  });
  expect(offenders).toEqual([]);
});
