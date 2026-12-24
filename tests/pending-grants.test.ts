import { describe, it, expect } from "vitest";
import { recordBrowserCall, drainBrowserCalls } from "../src/browser/pending-grants.js";

const snapshot = (summary = "ok") => ({ name: "browser_snapshot", summary });

describe("pending-grants", () => {
  it("drains the calls of one chat and keeps the others", () => {
    recordBrowserCall("s1", snapshot("to s1"), 100);
    recordBrowserCall("s2", snapshot("to s2"), 100);
    expect(drainBrowserCalls("s2", 1000)).toEqual([{ ...snapshot("to s2"), at: 100, sessionId: "s2" }]);
    expect(drainBrowserCalls("s1", 1000)).toEqual([{ ...snapshot("to s1"), at: 100, sessionId: "s1" }]);
    expect(drainBrowserCalls("s1", 1000)).toEqual([]);
  });

  it("does not keep a call made outside a chat", () => {
    recordBrowserCall(undefined, snapshot(), 100);
    expect(drainBrowserCalls("s1", 1000)).toEqual([]);
  });

  it("drops a call older than the TTL", () => {
    recordBrowserCall("s1", snapshot(), 0);
    expect(drainBrowserCalls("s1", 30 * 60 * 1000 + 1)).toEqual([]);
  });
});
