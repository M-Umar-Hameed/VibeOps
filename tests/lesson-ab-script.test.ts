import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";

describe("scripts/lesson-ab.mjs", () => {
  it("prints planned requests in --dry-run without reading credentials", () => {
    const res = spawnSync(
      "node",
      ["scripts/lesson-ab.mjs", "proj-123", "0", "ticket-1", "ticket-2", "--dry-run"],
      {
        encoding: "utf8",
        env: { ...process.env, VIBEOPS_CREDENTIALS: "/nonexistent/credentials.json" },
      },
    );
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split(/\r?\n/);
    expect(lines[0]).toBe("GET /forge/lessons/candidates?projectId=proj-123");
    const pipelineLines = lines.filter((l) => l.startsWith("POST /forge/pipeline "));
    expect(pipelineLines).toHaveLength(4);
    const withExtra = pipelineLines.filter((l) => l.includes("extraPrompt"));
    const withoutExtra = pipelineLines.filter((l) => !l.includes("extraPrompt"));
    expect(withExtra).toHaveLength(2);
    expect(withoutExtra).toHaveLength(2);
    expect(withExtra[0]).toContain("Prompting lesson to follow: <candidate 0>");
  });

  it("exits with 2 and prints usage on bad arguments", () => {
    const res = spawnSync("node", ["scripts/lesson-ab.mjs", "proj-123", "not-an-int", "ticket-1"], {
      encoding: "utf8",
      env: { ...process.env, VIBEOPS_CREDENTIALS: "/nonexistent/credentials.json" },
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Usage:");
  });
});
