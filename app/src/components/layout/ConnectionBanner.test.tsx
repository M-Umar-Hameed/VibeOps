import { expect, test, vi, afterEach, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

vi.mock("../../settings.js", () => ({ getSettings: async () => ({ baseUrl: "http://x", apiKey: "K" }) }));

import { startEventStream, stopEventStream, setEventSourceImpl } from "../../lib/events.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

class FakeES {
  static last: FakeES | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners: Record<string, (e: { data: string }) => void> = {};
  constructor() { FakeES.last = this; }
  addEventListener(t: string, cb: (e: { data: string }) => void) { this.listeners[t] = cb; }
  close() {}
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { stopEventStream(); vi.useRealTimers(); });

const MSG = "Cannot reach the VibeOps server. Retrying...";

test("banner shows after the stream is down for more than 3 s and hides on reconnect", async () => {
  setEventSourceImpl(FakeES as any);
  await act(async () => { await startEventStream(new QueryClient()); });
  render(<ConnectionBanner />);
  act(() => FakeES.last!.onopen?.());
  expect(screen.queryByText(MSG)).toBeNull();

  act(() => FakeES.last!.onerror?.());
  act(() => { vi.advanceTimersByTime(2500); });
  expect(screen.queryByText(MSG)).toBeNull();
  act(() => { vi.advanceTimersByTime(1000); });
  expect(screen.getByText(MSG)).toBeInTheDocument();

  act(() => FakeES.last!.onopen?.());
  expect(screen.queryByText(MSG)).toBeNull();
});

test("a brief disconnect under 3 s never shows the banner", async () => {
  setEventSourceImpl(FakeES as any);
  await act(async () => { await startEventStream(new QueryClient()); });
  render(<ConnectionBanner />);
  act(() => FakeES.last!.onerror?.());
  act(() => { vi.advanceTimersByTime(2000); });
  act(() => FakeES.last!.onopen?.());
  act(() => { vi.advanceTimersByTime(5000); });
  expect(screen.queryByText(MSG)).toBeNull();
});

test("a refused key is said as such, until a query succeeds", async () => {
  const { queryClient } = await import("../../lib/queryClient.js");
  const { AuthError } = await import("../../api/errors.js");
  render(<ConnectionBanner />);
  act(() => { queryClient.getQueryCache().config.onError?.(new AuthError("no"), {} as never); });
  expect(screen.getByRole("alert")).toHaveTextContent("VibeOps refuses the key of this window. Enter the right one under Settings, Local server");
  expect(screen.queryByText(MSG)).toBeNull();
  act(() => { queryClient.getQueryCache().config.onSuccess?.(1, {} as never); });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the database words of the server come before every other line but the refused key", async () => {
  const { queryClient } = await import("../../lib/queryClient.js");
  const { AuthError, DatabaseDownError } = await import("../../api/errors.js");
  render(<ConnectionBanner />);
  act(() => { queryClient.getQueryCache().config.onError?.(new DatabaseDownError("The disk is full"), {} as never); });
  expect(screen.getByRole("alert")).toHaveTextContent("The disk is full");
  act(() => { queryClient.getQueryCache().config.onError?.(new AuthError("no"), {} as never); });
  expect(screen.getByRole("alert")).toHaveTextContent("VibeOps refuses the key");
  act(() => { queryClient.getQueryCache().config.onSuccess?.(1, {} as never); });
  expect(screen.queryByRole("alert")).toBeNull();
});

const TIDY = "VibeOps is tidying its database and answers again in a moment";
const send = (running: boolean) => FakeES.last!.listeners["database.cleanup"]!({ data: JSON.stringify({ running }) });

test("tidying is said quietly, instead of the server being out of reach", async () => {
  setEventSourceImpl(FakeES as any);
  await act(async () => { await startEventStream(new QueryClient()); });
  render(<ConnectionBanner />);
  act(() => FakeES.last!.onopen?.());
  act(() => send(true));
  expect(screen.getByRole("status")).toHaveTextContent(TIDY);
  act(() => FakeES.last!.onerror?.());
  act(() => { vi.advanceTimersByTime(5000); });
  expect(screen.queryByText(MSG)).toBeNull();
  act(() => FakeES.last!.onopen?.());
  expect(screen.queryByText(TIDY)).toBeNull();
  act(() => send(true));
  act(() => send(false));
  expect(screen.queryByText(TIDY)).toBeNull();
});
