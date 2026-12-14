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
  constructor() { FakeES.last = this; }
  addEventListener() {}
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
