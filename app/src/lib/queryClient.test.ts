import { expect, test, vi } from "vitest";
import { queryClient, setAuthErrorHandler, isAuthRejected, clearAuthRejected } from "./queryClient.js";
import { AuthError } from "../api/errors.js";

test("a 401 (AuthError) fires the handler and sets the rejected flag", () => {
  clearAuthRejected();
  const spy = vi.fn();
  setAuthErrorHandler(spy);
  // Fire the QueryCache's configured onError as a real query failure would.
  queryClient.getQueryCache().config.onError?.(new AuthError("no"), {} as never);
  expect(spy).toHaveBeenCalledOnce();
  expect(isAuthRejected()).toBe(true);
  clearAuthRejected();
  expect(isAuthRejected()).toBe(false);
});

test("a non-auth error does not trigger the bounce", () => {
  clearAuthRejected();
  const spy = vi.fn();
  setAuthErrorHandler(spy);
  queryClient.getQueryCache().config.onError?.(new Error("boom"), {} as never);
  expect(spy).not.toHaveBeenCalled();
  expect(isAuthRejected()).toBe(false);
});

test("a query failing with an unreachable ApiError flips the network flag until a query succeeds", async () => {
  const { ApiError } = await import("../api/errors.js");
  const { queryClient: qc, isNetworkDown } = await import("./queryClient.js");
  await qc.fetchQuery({ queryKey: ["net-a"], queryFn: () => Promise.reject(new ApiError("cannot reach server: x", 0, true)), retry: false }).catch(() => {});
  expect(isNetworkDown()).toBe(true);
  await qc.fetchQuery({ queryKey: ["net-b"], queryFn: async () => 1 });
  expect(isNetworkDown()).toBe(false);
});

test("when the server answers again, queries that failed while it was down refetch on their own", async () => {
  const { ApiError } = await import("../api/errors.js");
  const { QueryObserver } = await import("@tanstack/react-query");
  let up = false;
  const fn = vi.fn(async () => { if (!up) throw new ApiError("cannot reach server: x", 0, true); return "ok"; });
  const obs = new QueryObserver(queryClient, { queryKey: ["net-usage"], queryFn: fn, retry: false });
  const unsub = obs.subscribe(() => {});
  await vi.waitFor(() => expect(obs.getCurrentResult().status).toBe("error"));
  up = true;
  await queryClient.fetchQuery({ queryKey: ["net-ping"], queryFn: async () => 1 });
  await vi.waitFor(() => expect(obs.getCurrentResult().data).toBe("ok"));
  unsub();
});

test("a database_down answer is kept until a query succeeds, then the failed queries run again", async () => {
  const { DatabaseDownError } = await import("../api/errors.js");
  const { databaseDownMessage } = await import("./queryClient.js");
  const { QueryObserver } = await import("@tanstack/react-query");
  let up = false;
  const fn = vi.fn(async () => { if (!up) throw new DatabaseDownError("The disk is full"); return "ok"; });
  const obs = new QueryObserver(queryClient, { queryKey: ["db-down"], queryFn: fn, retry: false });
  const unsub = obs.subscribe(() => {});
  await vi.waitFor(() => expect(databaseDownMessage()).toBe("The disk is full"));
  up = true;
  await queryClient.fetchQuery({ queryKey: ["db-ping"], queryFn: async () => 1 });
  expect(databaseDownMessage()).toBeNull();
  await vi.waitFor(() => expect(obs.getCurrentResult().data).toBe("ok"));
  unsub();
});
