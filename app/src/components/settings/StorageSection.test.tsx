import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { setHidden } from "../../test/visibility.js";

const usage = vi.fn();
const cleanUp = vi.fn();
vi.mock("../../api/storage.js", () => ({ storage: { usage: () => usage(), cleanUp: () => cleanUp() } }));
const apiGet = vi.fn();
const apiPatch = vi.fn();
vi.mock("../../lib/api.js", () => ({ api: { get: (p: string) => apiGet(p), patch: (p: string, b: unknown) => apiPatch(p, b) } }));

import { StorageSection, formatBytes } from "./StorageSection.js";
import { queryClient } from "../../lib/queryClient.js";

const parts = [
  { key: "database", label: "Database", bytes: 5 * 1024 ** 2 },
  { key: "database-copies", label: "Copies of the database", bytes: 10 * 1024 ** 2 },
  { key: "sandboxes", label: "Sandboxes", bytes: 3 * 1024 ** 3 },
  { key: "chat-copies", label: "Copies of chats", bytes: 0 },
  { key: "logs", label: "Logs and output of runs", bytes: 2048 },
  { key: "attachments", label: "Attachments", bytes: 100 },
  { key: "leftovers", label: "Leftovers in the temporary folder", bytes: 2 * 1024 ** 3 },
  { key: "models", label: "Local models VibeOps loaded", bytes: 0 },
];
const ready = { state: "ready", parts, freeBytes: 50 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 };

beforeEach(() => {
  usage.mockReset();
  cleanUp.mockReset();
  apiGet.mockReset();
  apiGet.mockResolvedValue({ value: null });
  apiPatch.mockReset();
  apiPatch.mockResolvedValue({ ok: true });
  queryClient.removeQueries();
  setHidden(false);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test("formats sizes", () => {
  expect([0, 100, 2048, 5 * 1024 ** 2, 3 * 1024 ** 3].map(formatBytes)).toEqual(["0 B", "100 B", "2.0 KB", "5.0 MB", "3.0 GB"]);
});

test("shows a plain table with a line for each part and the free space of the drive", async () => {
  usage.mockResolvedValue(ready);
  render(<StorageSection />);

  const rows = await screen.findAllByRole("row");
  expect(rows).toHaveLength(parts.length + 1);
  expect(within(rows[0]).getByText("Database")).toBeTruthy();
  expect(within(rows[0]).getByText("5.0 MB")).toBeTruthy();
  expect(within(rows[2]).getByText("3.0 GB")).toBeTruthy();
  expect(within(rows[8]).getByText("50.0 GB of 500 GB")).toBeTruthy();
  expect(screen.queryByText("Counting")).toBeNull();
});

test("says counting while the server counts, then shows the sizes", async () => {
  usage.mockResolvedValueOnce({ state: "counting", parts: [], freeBytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3 });
  usage.mockResolvedValue(ready);
  render(<StorageSection />);

  expect(await screen.findByText("Counting")).toBeTruthy();
  await waitFor(() => expect(screen.getByText("Sandboxes")).toBeTruthy(), { timeout: 5000 });
  expect(screen.queryByText("Counting")).toBeNull();
});

test("clean up now runs the clean-up and says what it freed", async () => {
  usage.mockResolvedValue(ready);
  cleanUp.mockResolvedValue({ freed: { leftoversBytes: 2 * 1024 ** 3, sandboxesBytes: 1024 ** 2, chatCopiesBytes: 0 }, totalBytes: 2 * 1024 ** 3 + 1024 ** 2 });
  render(<StorageSection />);

  fireEvent.click(await screen.findByRole("button", { name: "Clean up now" }));

  const note = await screen.findByRole("status");
  expect(note.textContent).toContain("Freed 2.0 GB");
  expect(note.textContent).toContain("leftovers 2.0 GB");
  expect(note.textContent).toContain("sandboxes 1.0 MB");
  expect(cleanUp).toHaveBeenCalledTimes(1);
});

test("the folder field shows the saved folder", async () => {
  usage.mockResolvedValue(ready);
  apiGet.mockResolvedValue({ value: "D:/temp-files" });
  render(<StorageSection />);

  const field = screen.getByLabelText("Folder for temporary files") as HTMLInputElement;
  await waitFor(() => expect(field.value).toBe("D:/temp-files"));
  expect(apiGet).toHaveBeenCalledWith("/settings/storage.tempDir");
});

test("the folder field saves a new folder when it is left", async () => {
  usage.mockResolvedValue(ready);
  render(<StorageSection />);

  const field = screen.getByLabelText("Folder for temporary files");
  fireEvent.change(field, { target: { value: "E:/temp-files" } });
  fireEvent.blur(field);

  await waitFor(() => expect(apiPatch).toHaveBeenCalledWith("/settings/storage.tempDir", { value: "E:/temp-files" }));
});

test("the folder field shows the refusal of the server under it", async () => {
  usage.mockResolvedValue(ready);
  apiPatch.mockRejectedValue(new Error("the folder must be a full path"));
  render(<StorageSection />);

  const field = screen.getByLabelText("Folder for temporary files");
  fireEvent.change(field, { target: { value: "relative/folder" } });
  fireEvent.blur(field);

  expect(await screen.findByText("the folder must be a full path")).toBeTruthy();
  expect((field as HTMLInputElement).value).toBe("relative/folder");
});

test("does not ask again while the window is hidden, and asks when it is shown", async () => {
  usage.mockResolvedValue({ state: "counting", parts: [], freeBytes: null, totalBytes: null });
  setHidden(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<StorageSection />);

  await vi.advanceTimersByTimeAsync(0);
  expect(usage).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(usage).toHaveBeenCalledTimes(1);

  act(() => setHidden(false));
  await vi.advanceTimersByTimeAsync(2_100);
  expect(usage.mock.calls.length).toBeGreaterThan(1);
});
