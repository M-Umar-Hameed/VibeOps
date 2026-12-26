import { expect, test } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

// The database client waits at the top of its file. In the built server a circle of imports around it never ends or
// does not even load, while everything runs from source.
test("no files of the server import each other in a circle", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".ts")).map((f) => join("src", f));
  const deps = new Map(files.map((file) => {
    const found = [...readFileSync(file, "utf-8").matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)from\s+"(\.[^"]+)";/gm)]
      .filter(([, names]) => !/^\{[^}]*\}\s*$/.test(names) || names.replace(/[{}]/g, "").split(",").some((n) => n.trim() && !n.trim().startsWith("type ")))
      .map(([, , from]) => join(dirname(file), from.replace(/\.js$/, ".ts")));
    return [file, found.filter((f) => existsSync(f))];
  }));

  const done = new Set<string>();
  const circles: string[] = [];
  const visit = (file: string, path: string[]) => {
    const at = path.indexOf(file);
    if (at >= 0) return void circles.push([...path.slice(at), file].map((f) => relative("src", f)).join(" > "));
    if (done.has(file)) return;
    for (const d of deps.get(file) ?? []) visit(d, [...path, file]);
    done.add(file);
  };
  for (const f of files) visit(f, []);
  expect(circles).toEqual([]);
});
