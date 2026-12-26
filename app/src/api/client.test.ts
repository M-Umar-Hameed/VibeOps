import { beforeEach, expect, test, vi } from "vitest";
import { apiFetch, apiFetchBlob, setFetchImpl, setSettingsImpl } from "./client.js";
import { AuthError, StaleVersionError, NotFoundError, ApiError, DatabaseDownError } from "./errors.js";

beforeEach(() => {
  setSettingsImpl(async () => ({ baseUrl: "http://x", apiKey: "KEY" }));
});

function mockRes(status: number, body: any) {
  return { ok: status >= 200 && status < 300, status, statusText: "s", json: async () => body } as Response;
}

test("injects bearer + base url + app client header", async () => {
  const spy = vi.fn(async () => mockRes(200, { ok: 1 }));
  setFetchImpl(spy as any);
  await apiFetch("/tickets", {});
  expect(spy).toHaveBeenCalledWith("http://x/tickets", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer KEY", "X-VibeOps-Client": "app" }),
  }));
});

test("apiFetchBlob sends app client header", async () => {
  const spy = vi.fn(async () => Object.assign(mockRes(200, {}), { blob: async () => new Blob(["ok"]) }));
  setFetchImpl(spy as any);
  await apiFetchBlob("/file");
  expect(spy).toHaveBeenCalledWith("http://x/file", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer KEY", "X-VibeOps-Client": "app" }),
  }));
});

test("maps status codes to typed errors", async () => {
  setFetchImpl((async () => mockRes(401, { error: "no" })) as any);
  await expect(apiFetch("/x", {})).rejects.toBeInstanceOf(AuthError);
  setFetchImpl((async () => mockRes(404, { error: "no" })) as any);
  await expect(apiFetch("/x", {})).rejects.toBeInstanceOf(NotFoundError);
  setFetchImpl((async () => mockRes(409, { error: "no" })) as any);
  await expect(apiFetch("/x", {})).rejects.toBeInstanceOf(StaleVersionError);
  setFetchImpl((async () => mockRes(500, { error: "no" })) as any);
  await expect(apiFetch("/x", {})).rejects.toBeInstanceOf(ApiError);
});

test("connection failure -> ApiError unreachable", async () => {
  setFetchImpl((async () => { throw new Error("refused"); }) as any);
  await expect(apiFetch("/x", {})).rejects.toMatchObject({ unreachable: true });
});

test("409 attaches parsed JSON body to StaleVersionError", async () => {
  setFetchImpl((async () => mockRes(409, { activeRuns: ["a", "b"] })) as any);
  await expect(apiFetch("/x", {})).rejects.toSatisfy((e: unknown) => {
    return e instanceof StaleVersionError &&
      JSON.stringify((e as StaleVersionError & { body?: unknown }).body) ===
        JSON.stringify({ activeRuns: ["a", "b"] });
  });
});

test("hands an abort signal to fetch", async () => {
  const spy = vi.fn(async () => mockRes(200, {}));
  setFetchImpl(spy as any);
  const { signal } = new AbortController();
  const { api } = await import("../lib/api.js");
  await api.get("/x", signal);
  expect(spy).toHaveBeenCalledWith("http://x/x", expect.objectContaining({ signal }));
});

test("a list that was made without a vector of the question is marked", async () => {
  setFetchImpl((async () => Object.assign(mockRes(200, []), { headers: new Headers({ "X-Words-Only": "1" }) })) as any);
  expect((await apiFetch("/knowledge", {})).wordsOnly).toBe(true);
});

test("a 503 with code database_down carries the server's words", async () => {
  setFetchImpl((async () => mockRes(503, { code: "database_down", message: "The disk is full" })) as any);
  const err = await apiFetch("/x", {}).catch((e) => e);
  expect(err).toBeInstanceOf(DatabaseDownError);
  expect(err).toMatchObject({ message: "The disk is full", status: 503 });
  setFetchImpl((async () => mockRes(503, { error: "busy" })) as any);
  expect(await apiFetch("/x", {}).catch((e) => e)).not.toBeInstanceOf(DatabaseDownError);
});
