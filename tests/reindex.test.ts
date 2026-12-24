import { afterEach, expect, test, vi } from "vitest";
import { startReindexTimers } from "../src/services/reindex.js";

afterEach(() => { vi.useRealTimers(); });

test("notes are swept while the conversion still runs, and no run overlaps the one before", async () => {
  vi.useFakeTimers();
  const convert = vi.fn(() => new Promise<void>(() => {}));
  const sweep = vi.fn(async () => 0);
  startReindexTimers(convert, sweep);
  await vi.advanceTimersByTimeAsync(60_000);
  expect([convert.mock.calls.length, sweep.mock.calls.length]).toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect([convert.mock.calls.length, sweep.mock.calls.length]).toEqual([1, 2]);
});
