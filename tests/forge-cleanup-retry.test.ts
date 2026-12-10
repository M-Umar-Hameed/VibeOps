import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

describe("forge test cleanup retry options", () => {
  it("every recursive rmSync in forge tests passes maxRetries and retryDelay", () => {
    const testsDir = join(process.cwd(), "tests");
    const files = readdirSync(testsDir)
      .filter((f) => f.startsWith("forge-") && f.endsWith(".test.ts") && f !== "forge-cleanup-retry.test.ts")
      .sort();

    const pattern = /rmSync\([^\n]*?\{[^}\n]*recursive:\s*true[^}\n]*\}/g;
    const offenders: string[] = [];
    let totalMatches = 0;

    for (const file of files) {
      const content = readFileSync(join(testsDir, file), "utf8");
      const matches = content.match(pattern) ?? [];
      totalMatches += matches.length;
      for (const match of matches) {
        if (!/\bmaxRetries:\s*5\b/.test(match) || !/\bretryDelay:\s*200\b/.test(match)) {
          offenders.push(`${file}: ${match}`);
        }
      }
    }

    expect(totalMatches).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
