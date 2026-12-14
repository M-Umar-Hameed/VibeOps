import { expect, test } from "vitest";
import { formatUptime } from "./format-uptime.js";

test("formatUptime renders a compact duration", () => {
  expect(formatUptime(0)).toBe("0m");
  expect(formatUptime(45_000)).toBe("0m");
  expect(formatUptime(5 * 60_000)).toBe("5m");
  expect(formatUptime((3 * 3600 + 12 * 60) * 1000)).toBe("3h 12m");
  expect(formatUptime((2 * 86400 + 4 * 3600 + 1 * 60) * 1000)).toBe("2d 4h");
});
