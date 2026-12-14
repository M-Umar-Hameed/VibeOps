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
