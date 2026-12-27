import { describe, it, expect } from "vitest";
import { titleFrom } from "../src/chat/turns.js";

describe("chat title from the first message", () => {
  it("keeps a first line of up to 80 characters whole", () => {
    const line = "a".repeat(80);
    expect(titleFrom(line)).toBe(line);
  });

  it("cuts a longer first line at a word within 80 characters and adds ...", () => {
    expect(titleFrom(`${"word ".repeat(16)}end`)).toBe(`${"word ".repeat(15)}word...`);
  });

  it("cuts a single word longer than 80 characters at 80 and adds ...", () => {
    expect(titleFrom("x".repeat(100))).toBe(`${"x".repeat(80)}...`);
  });
});
