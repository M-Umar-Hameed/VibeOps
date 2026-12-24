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

test("repository documents are read 10 minutes after the start, then daily, and again soon after a run was in the way", async () => {
  vi.useFakeTimers();
  const docs = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const idle = () => new Promise<void>(() => {});
  startReindexTimers(idle, idle, docs);
  const calls = async (minutes: number) => { await vi.advanceTimersByTimeAsync(minutes * 60_000); return docs.mock.calls.length; };
  expect([await calls(9), await calls(1), await calls(10), await calls(24 * 60 - 1), await calls(1)]).toEqual([0, 1, 2, 2, 3]);
});
