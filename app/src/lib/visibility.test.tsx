import { afterEach, expect, test, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";

const state = { visible: false, minimized: false };
let onFocus: () => void = () => {};
vi.mock("./tauri", () => ({ hasTauri: () => true }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isVisible: async () => state.visible,
    isMinimized: async () => state.minimized,
    onFocusChanged: async (f: () => void) => { onFocus = f; return () => {}; },
    onResized: async () => () => {},
  }),
}));

import { useHiddenMark } from "./visibility";

const Probe = () => { useHiddenMark(); return null; };
afterEach(() => { delete document.documentElement.dataset.hidden; });

test("a window that lies in the tray counts as hidden although its page says visible, and is live again when it is shown", async () => {
  render(<Probe />);
  expect(document.visibilityState).toBe("visible");
  await waitFor(() => expect(document.documentElement.dataset.hidden).toBe("true"));
  state.visible = true;
  await act(async () => { onFocus(); });
  await waitFor(() => expect(document.documentElement.dataset.hidden).toBeUndefined());
  state.minimized = true;
  await act(async () => { onFocus(); });
  await waitFor(() => expect(document.documentElement.dataset.hidden).toBe("true"));
});
