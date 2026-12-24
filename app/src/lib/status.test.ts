import { expect, test } from "vitest";
import { statusLabel } from "./status.js";

test.each([["open", "Open"], ["in_progress", "In progress"], ["awaiting-answers", "Awaiting answers"], ["", ""]])("statusLabel(%s)", (s, label) => {
  expect(statusLabel(s)).toBe(label);
});
