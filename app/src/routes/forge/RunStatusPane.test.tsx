import { expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { RunStatusPane } from "./RunStatusPane.js";

const LOG = "=== FORGE work (lane:model) ===\n> Read src/a.ts\nNow the change.\n  > Grep foo\n> Edit src/b.ts\nnot a step > here\n";
const pane = (over: Partial<Parameters<typeof RunStatusPane>[0]> = {}) => (
  <RunStatusPane
    activeRunId="r1" runChunks={[LOG]} runOutput={LOG} runStage="work" runStatus="running" runError="" outputUnavailable={false}
    showDetails={false} setShowDetails={() => {}} runStartedAt={null} nowMs={0} sandboxActivity={null} onOpenActivityFile={() => {}} {...over}
  />
);

test("a run that has ended says Last run, not Stage", () => {
  const { rerender } = render(pane());
  expect(screen.getByText("Stage:")).toBeInTheDocument();
  rerender(pane({ runStage: "review", runStatus: "passed" }));
  expect(screen.queryByText("Stage:")).toBeNull();
  expect(screen.getByText("Last run:")).toBeInTheDocument();
  expect(screen.getByTestId("run-stage-label")).toHaveTextContent("Review, passed");
});

test("a running stage shows the agent's newest step while the log is closed", () => {
  const { rerender } = render(pane());
  expect(screen.getByTestId("run-last-step")).toHaveTextContent(/^Edit src\/b\.ts$/);
  rerender(pane({ runOutput: LOG + "  > Bash npm test\n" }));
  expect(screen.getByTestId("run-last-step")).toHaveTextContent(/^Bash npm test$/);
  rerender(pane({ showDetails: true }));
  expect(screen.queryByTestId("run-last-step")).toBeNull();
  rerender(pane({ runStatus: "passed" }));
  expect(screen.queryByTestId("run-last-step")).toBeNull();
  rerender(pane({ runOutput: "=== FORGE plan ===\n" }));
  expect(screen.queryByTestId("run-last-step")).toBeNull();
});
