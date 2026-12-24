import { expect, test, vi } from "vitest";
import * as cache from "../src/services/actor-cache.js";
import { app } from "../src/api/app.js";
import { AuthError, DatabaseDownError } from "../src/services/errors.js";

const ask = (key: string) => app.request("/projects", { headers: { Authorization: `Bearer ${key}` } });

test("a lookup that fails because the database is down is 503, never 401 or 429", async () => {
  const spy = vi.spyOn(cache, "resolveActorCached")
    .mockRejectedValue(Object.assign(new Error("Failed query"), { cause: new DatabaseDownError("gone") }));
  for (let i = 0; i < 25; i++) {
    const res = await ask("right-key");
    expect(res.status).toBe(503);
    expect((await res.json() as { code: string }).code).toBe("database_down");
  }
  spy.mockRestore();
});

test("an unknown key is still 401 and is limited after 20", async () => {
  const spy = vi.spyOn(cache, "resolveActorCached").mockRejectedValue(new AuthError("invalid api key"));
  for (let i = 0; i < 20; i++) expect((await ask("wrong-key")).status).toBe(401);
  expect((await ask("wrong-key")).status).toBe(429);
  spy.mockRestore();
});
