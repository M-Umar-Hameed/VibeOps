import { QueryClient, QueryCache, MutationCache } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { ApiError, AuthError } from "../api/errors.js";

// A 401 anywhere (bad or rotated key) routes the user back to Settings.
let authHandler: () => void = () => {};
export function setAuthErrorHandler(fn: () => void) { authHandler = fn; }

let rejected = false;
export function isAuthRejected(): boolean { return rejected; }
export function clearAuthRejected() { rejected = false; }

let networkDown = false;
const netSubs = new Set<() => void>();
function setNetworkDown(v: boolean) {
  if (v === networkDown) return;
  networkDown = v;
  netSubs.forEach((f) => f());
  // Screens without a poll of their own would stay on their "unavailable" error after the server is back.
  if (!v) void queryClient.refetchQueries({ type: "active", predicate: (q) => q.state.status === "error" });
}
export function isNetworkDown(): boolean { return networkDown; }
export function useNetworkDown(): boolean {
  return useSyncExternalStore((cb) => { netSubs.add(cb); return () => netSubs.delete(cb); }, () => networkDown, () => false);
}

function handle(err: unknown) {
  if (err instanceof ApiError && err.unreachable) setNetworkDown(true);
  if (err instanceof AuthError) { rejected = true; authHandler(); }
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handle, onSuccess: () => setNetworkDown(false) }),
  mutationCache: new MutationCache({ onError: handle }),
  defaultOptions: { queries: { refetchOnWindowFocus: true, retry: 1 } },
});
