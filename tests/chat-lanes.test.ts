import { expect, it } from "vitest";
import * as store from "../src/chat/store.js";
import { laneFiles } from "../src/chat/roster.js";
import { CHAT_CAPABILITIES, CLI_CAPABILITIES } from "../src/chat/turns.js";
import { createProject } from "../src/services/projects.js";

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const lane = (cmd: string[], type?: "sdk" | "http", extra?: { local?: boolean; baseUrl?: string }) => ({ cmd, roles: [], type, ...extra });

it("says per lane what a chat turn can do with files", () => {
  expect(laneFiles(lane([], "sdk"))).toBe("read");
  expect(laneFiles(lane([], "http"))).toBe("read");
  expect(laneFiles(lane(["claude", "{prompt}"]))).toBe("read");
  expect(laneFiles(lane(["codex", "exec", "{prompt}"]))).toBe("read");
  expect(laneFiles(lane(["claude", "{prompt}", "--dangerously-skip-permissions"]))).toBe("read");
  expect(laneFiles(lane(["codex", "exec", "--sandbox", "read-only", "{prompt}"]))).toBe("read");
  expect(laneFiles(lane(["agy", "{prompt}"]))).toBe("read");
  expect(laneFiles(lane(["kimi", "{prompt}"]))).toBe("write");
});

it("laneFiles returns read for own-loop lanes (http, or local with a baseUrl)", () => {
  expect(laneFiles(lane([], "http", { baseUrl: "https://example.com/v1" }))).toBe("read");
  expect(laneFiles(lane(["local-bin", "{prompt}"], undefined, { local: true, baseUrl: "http://127.0.0.1:8080/v1" }))).toBe("read");
  expect(laneFiles(lane(["local-bin", "{prompt}"], undefined, { local: true }))).toBe("write");
});

it("does not promise a command line lane the run log", () => {
  expect(CHAT_CAPABILITIES).toContain("log of its last Forge run");
  expect(CLI_CAPABILITIES).toContain("cannot read the log of a Forge run");
  expect(CLI_CAPABILITIES).toContain("take effect at once");
});

it("lists the chats of one project together with those without one", async () => {
  const a = await createProject({ key: `lane-a-${uniq()}`, name: "a" });
  const b = await createProject({ key: `lane-b-${uniq()}`, name: "b" });
  const title = `lanes-${uniq()}`;
  const mine = await store.createSession(title, "sonnet", a.id);
  await store.createSession(title, "sonnet", b.id);
  const free = await store.createSession(title, "sonnet");
  const rows = await store.listSessions({ q: title, projectId: a.id });
  expect(rows.map((r) => r.id).sort()).toEqual([mine.id, free.id].sort());
});
