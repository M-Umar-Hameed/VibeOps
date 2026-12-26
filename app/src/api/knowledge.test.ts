import { expect, test, vi } from "vitest";

const apiFetch = vi.fn().mockResolvedValue([]);
vi.mock("./client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));

import { knowledge } from "./knowledge.js";

test("search sends project when given", async () => {
  await knowledge.search("x", 5, "p1");
  expect(apiFetch).toHaveBeenCalledWith("/knowledge", { query: { q: "x", limit: "5", project: "p1" } });
});

test("map calls", async () => {
  await knowledge.map();
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/map");
  await knowledge.brain("main");
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/map/main");
  await knowledge.shared("a1", "b1");
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/map/shared", { query: { a: "a1", b: "b1" } });
});

test("points, entry and content calls", async () => {
  await knowledge.points("a/b");
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/map/a%2Fb/points");
  await knowledge.entry("note", "n1");
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/entry", { query: { kind: "note", ref: "n1" } });
  await knowledge.content("chat", "c1", 20);
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/entry/content", { query: { kind: "chat", ref: "c1", from: "20" } });
});

test("an entry that is not there rejects", async () => {
  apiFetch.mockRejectedValueOnce(new Error("Not found"));
  await expect(knowledge.entry("note", "gone")).rejects.toThrow("Not found");
});

test("search leaves limit and project undefined when omitted", async () => {
  await knowledge.search("x");
  expect(apiFetch).toHaveBeenCalledWith("/knowledge", { query: { q: "x", limit: undefined, project: undefined } });
});
