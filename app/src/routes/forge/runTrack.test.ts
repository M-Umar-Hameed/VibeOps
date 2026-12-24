import { expect, test } from "vitest";
import { runTrack } from "./runTrack.js";

const ticket = (status: string) => ({ id: "t", title: "T", status, version: 1, body: "" });
const at = (status: string, over: Partial<Parameters<typeof runTrack>[0]> = {}) =>
  runTrack({ ticket: ticket(status), runStage: "", runStatus: "", resumable: false, ...over });

test("a running run shows its stage and asks nothing", () => {
  expect(at("in_progress", { runStage: "review", runStatus: "running" })).toEqual({ stage: 2, state: "running", sentence: "" });
});

test("a passed review waits at Promote", () => {
  expect(at("review", { verdict: "pass" })).toMatchObject({ stage: 3, state: "waiting" });
  expect(at("review")).toMatchObject({ stage: 2, state: "waiting" });
});

test("failed and interrupted runs say what to do", () => {
  expect(at("planned", { runStatus: "failed", lastStage: "work" })).toMatchObject({ stage: 1, state: "failed" });
  expect(at("planned", { runStatus: "rejected" }).sentence).toMatch(/rejected/);
  expect(at("planned", { resumable: true, lastStage: "work" }).sentence).toMatch(/Resume/);
});

test("a closed ticket waits for nothing", () => {
  expect(at("closed", { runStatus: "failed" })).toEqual({ stage: 4, state: "done", sentence: "" });
});
