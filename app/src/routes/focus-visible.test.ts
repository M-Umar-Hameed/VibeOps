import { expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Owned by other in-flight work; remove from this list once they adopt the focus ring.
const pending = new Set([
  "src/routes/create.tsx",
  "src/routes/chat.tsx",
  "src/components/settings/LocalModelsCard.tsx",
]);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name).replace(/\\/g, "/");
    if (e.isDirectory()) return tsxFiles(p);
    return p.endsWith(".tsx") && !p.endsWith(".test.tsx") ? [p] : [];
  });
}

test("every class list that removes the outline keeps a visible focus ring", () => {
  const offenders: string[] = [];
  for (const f of tsxFiles("src")) {
    if (pending.has(f)) continue;
    const literals = readFileSync(f, "utf8").match(/"[^"\n]*"|`[^`]*`/g) ?? [];
    for (const lit of literals) {
      if (/\boutline-none\b/.test(lit) && !/focus(-visible)?:ring-1\b/.test(lit)) offenders.push(`${f}: ${lit.slice(0, 80)}`);
    }
  }
  expect(offenders).toEqual([]);
});
