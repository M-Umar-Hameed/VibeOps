import { expect, test, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { StageTrack, ticketTrack } from "./StageTrack.js";

test.each([
  ["open", 0, "idle", "Nothing passed yet"],
  ["planned", 1, "idle", "Plan passed"],
  ["in_progress", 1, "running", "Work, running"],
  ["review", 2, "waiting", "Review, waiting for you"],
  ["closed", 4, "done", "All stages passed"],
])("ticket %s maps to the track", (status, stage, state, label) => {
  expect(ticketTrack(status)).toEqual({ stage, state });
  render(<StageTrack {...ticketTrack(status)} />);
  expect(screen.getByRole("img", { name: label })).toBeInTheDocument();
});

test("a live run shows its stage as running", () => {
  expect(ticketTrack("planned", { stage: "review" })).toEqual({ stage: 2, state: "running" });
});

test("a failed stage says so", () => {
  render(<StageTrack stage={1} state="failed" />);
  expect(screen.getByRole("img", { name: "Work, failed" })).toBeInTheDocument();
});

test("large track names the stops and selects one", () => {
  const onSelect = vi.fn();
  render(<StageTrack stage={2} state="waiting" size="large" notes={["2", "1", "3 wait for you", "12"]} onSelect={onSelect} />);
  fireEvent.click(screen.getByRole("button", { name: /Review/ }));
  expect(onSelect).toHaveBeenCalledWith(2);
  expect(screen.getByText("3 wait for you")).toBeInTheDocument();
});
