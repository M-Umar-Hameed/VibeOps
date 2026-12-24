import { expect, test } from "vitest";
import { indexSummary } from "./index-summary.js";

test("the result of Index docs names failed documents only when there are some", () => {
  expect(indexSummary({ indexed: 3, skipped: 1, removed: 0 })).toBe("indexed 3, skipped 1, removed 0");
  expect(indexSummary({ indexed: 2, skipped: 1, removed: 0, failed: 1 })).toBe("indexed 2, skipped 1, removed 0, failed 1 (see the server log)");
});
