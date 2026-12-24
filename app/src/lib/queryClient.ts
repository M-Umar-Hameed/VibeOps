import { QueryClient, QueryCache, MutationCache } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { ApiError, AuthError, DatabaseDownError } from "../api/errors.js";

// A 401 anywhere (bad or rotated key) routes the user back to Settings.
let authHandler: () => void = () => {};
export function setAuthErrorHandler(fn: () => void) { authHandler = fn; }

const netSubs = new Set<() => void>();
const subscribe = (cb: () => void) => { netSubs.add(cb); return () => { netSubs.delete(cb); }; };

let rejected = false;
function setRejected(v: boolean) {
  if (v === rejected) return;
  rejected = v;
  netSubs.forEach((f) => f());
}
export function isAuthRejected(): boolean { return rejected; }
export function clearAuthRejected() { setRejected(false); }
export function useAuthRejected(): boolean {
  return useSyncExternalStore(subscribe, isAuthRejected, () => false);
}

let networkDown = false;
function setNetworkDown(v: boolean) {
  if (v === networkDown) return;
  networkDown = v;
  netSubs.forEach((f) => f());
  // Screens without a poll of their own would stay on their "unavailable" error after the server is back.
  if (!v) refetchFailed();
}
export function refetchFailed() {
  void queryClient.refetchQueries({ type: "active", predicate: (q) => q.state.status === "error" });
}
export function isNetworkDown(): boolean { return networkDown; }
export function useNetworkDown(): boolean {
  return useSyncExternalStore(subscribe, () => networkDown, () => false);
}

let databaseDown: string | null = null;
function setDatabaseDown(v: string | null) {
  if (v === databaseDown) return;
  databaseDown = v;
  netSubs.forEach((f) => f());
  if (v === null) refetchFailed();
}
export function databaseDownMessage(): string | null { return databaseDown; }
export function useDatabaseDown(): string | null {
  return useSyncExternalStore(subscribe, databaseDownMessage, () => null);
}

function handle(err: unknown) {
  if (err instanceof DatabaseDownError) setDatabaseDown(err.message);
  if (err instanceof ApiError && err.unreachable) setNetworkDown(true);
  if (err instanceof AuthError) { setRejected(true); authHandler(); }
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handle, onSuccess: () => { setNetworkDown(false); setRejected(false); setDatabaseDown(null); } }),
  mutationCache: new MutationCache({ onError: handle }),
  defaultOptions: { queries: { refetchOnWindowFocus: true, retry: 1 } },
});
