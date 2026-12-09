import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

  it("resets ticket before the first arm in live mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "lesson-ab-"));
    const credFile = join(dir, "creds.json");
    writeFileSync(credFile, JSON.stringify({ baseUrl: "http://127.0.0.1:9", apiKey: "test-key" }));
    const preload = `
      const calls = [];
      globalThis.fetch = async (url, init = {}) => {
        const path = new URL(url).pathname;
        const method = init.method || "GET";
        calls.push(method + " " + path);
        if (path === "/forge/lessons/candidates") {
          return new Response(JSON.stringify({ candidates: ["lesson 0"] }), { status: 200 });
        }
        if (path.endsWith("/sandbox")) {
          return new Response(JSON.stringify({ exists: false }), { status: 200 });
        }
        if (path.startsWith("/tickets/")) {
          return new Response(JSON.stringify({ status: "planned", version: 1 }), { status: 200 });
        }
        if (path === "/forge/pipeline") {
          return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
        }
        if (path === "/forge/runs") {
          return new Response(JSON.stringify([{ id: "run-1", status: "passed" }]), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      };
      process.on("exit", () => console.log("CALLS:" + JSON.stringify(calls)));
    `;
    try {
      const res = spawnSync(
        "node",
        ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, "scripts/lesson-ab.mjs", "proj-123", "0", "ticket-1"],
        {
          encoding: "utf8",
          env: { ...process.env, VIBEOPS_CREDENTIALS: credFile, LESSON_AB_POLL_MS: "1" },
        },
      );
      expect(res.status).toBe(0);
      const callsLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith("CALLS:"));
      expect(callsLine).toBeTruthy();
      const calls = JSON.parse(callsLine!.slice("CALLS:".length));
      const firstPipelineIdx = calls.indexOf("POST /forge/pipeline");
      const firstResetPatchIdx = calls.indexOf("PATCH /tickets/ticket-1");
      expect(firstResetPatchIdx).toBeGreaterThan(-1);
      expect(firstResetPatchIdx).toBeLessThan(firstPipelineIdx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks arm as error when polling exceeds max wait", () => {
    const dir = mkdtempSync(join(tmpdir(), "lesson-ab-"));
    const credFile = join(dir, "creds.json");
    writeFileSync(credFile, JSON.stringify({ baseUrl: "http://127.0.0.1:9", apiKey: "test-key" }));
    const preload = `
      let now = 1_000_000;
      Date.now = () => now;
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        if (path === "/forge/lessons/candidates") {
          return new Response(JSON.stringify({ candidates: ["lesson 0"] }), { status: 200 });
        }
        if (path.endsWith("/sandbox")) {
          return new Response(JSON.stringify({ exists: false }), { status: 200 });
        }
        if (path.startsWith("/tickets/")) {
          return new Response(JSON.stringify({ status: "open", version: 1 }), { status: 200 });
        }
        if (path === "/forge/pipeline") {
          return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
        }
        if (path === "/forge/runs") {
          now += 46 * 60 * 1000;
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      };
    `;
    try {
      const res = spawnSync(
        "node",
        ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, "scripts/lesson-ab.mjs", "proj-123", "0", "ticket-1"],
        {
          encoding: "utf8",
          env: { ...process.env, VIBEOPS_CREDENTIALS: credFile, LESSON_AB_POLL_MS: "1" },
        },
      );
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("ticket-1 | error | error | tie");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
