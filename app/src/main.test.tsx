import { expect, test, vi } from "vitest";
import { waitFor } from "@testing-library/react";

let onRejected: () => void = () => {};
vi.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render: () => {} }) } }));
vi.mock("./lib/queryClient.js", async (orig) => ({
  ...(await orig<typeof import("./lib/queryClient.js")>()),
  setAuthErrorHandler: (fn: () => void) => { onRejected = fn; },
}));

test("a refused key opens the Local node tab of the settings", async () => {
  await import("./main.js");
  onRejected();
  await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/settings?tab=node"));
});
