import { expect, test, vi } from "vitest";

const apiFetch = vi.fn(async () => []);
vi.mock("./client.js", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...(a as [])) }));

import { tickets } from "./tickets.js";

test("the ticket list asks for trimmed bodies; the detail fetch stays full", async () => {
  await tickets.list({ projectId: "p1" });
  expect(apiFetch).toHaveBeenCalledWith("/tickets", { query: { projectId: "p1", bodyPreview: "1" } });
  await tickets.get("t1");
  expect(apiFetch).toHaveBeenLastCalledWith("/tickets/t1", {});
});
