import { afterEach, expect, test, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const get = vi.fn();
vi.mock("../lib/api.js", () => ({ api: { get: (...a: any[]) => get(...a), post: vi.fn() } }));

import { useJobs, JOBS_ACTIVE_MS, JOBS_IDLE_MS } from "./JobProgress.js";

const job = (id: string, kind: string, state: string) => ({ id, kind, state });
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
};

afterEach(() => {
  vi.useRealTimers();
  setHidden(false);
  get.mockReset();
});

const setup = () => {
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return wrapper;
};

test("two hooks with different filters share one /jobs request", async () => {
  vi.useFakeTimers();
  get.mockResolvedValue([job("a", "sessions", "done"), job("b", "index-repo", "running")]);
  const wrapper = setup();
  const { result } = renderHook(() => [useJobs({ kind: "sessions" }), useJobs({ active: true })], { wrapper });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith("/jobs");
  expect(result.current[0].map((j) => j.id)).toEqual(["a"]);
  expect(result.current[1].map((j) => j.id)).toEqual(["b"]);
});

test("polls every 2s while a job runs", async () => {
  vi.useFakeTimers();
  get.mockResolvedValue([job("b", "x", "running")]);
  renderHook(() => useJobs(), { wrapper: setup() });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  get.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(JOBS_ACTIVE_MS * 3 + 50); });
  expect(get).toHaveBeenCalledTimes(3);
});

test("polls every 30s when idle", async () => {
  vi.useFakeTimers();
  get.mockResolvedValue([job("a", "x", "done")]);
  renderHook(() => useJobs(), { wrapper: setup() });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  get.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(JOBS_IDLE_MS * 2 + 50); });
  expect(get).toHaveBeenCalledTimes(2);
});

test("does not poll while the document is hidden", async () => {
  vi.useFakeTimers();
  get.mockResolvedValue([job("b", "x", "running")]);
  renderHook(() => useJobs(), { wrapper: setup() });
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  act(() => setHidden(true));
  get.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(get).not.toHaveBeenCalled();
});
