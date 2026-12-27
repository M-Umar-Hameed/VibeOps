import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { WorkOrderComposer, modelOptionsForRole, splitPair } from "./WorkOrderComposer.js";

const createTicket = vi.fn(async (_draft: any) => ({ id: "t1" }));
const launchPipeline = vi.fn(async (_t: any, _effort: any, _work?: any) => ({}));
const onCreated = vi.fn();

beforeEach(() => { createTicket.mockClear(); launchPipeline.mockClear(); onCreated.mockClear(); });

const OPTS = [{ value: "fake:smart", label: "fake / smart" }];

test("modelOptionsForRole builds agent:model pairs for the given role", () => {
  const agents = [
    { name: "fake", roles: ["work", "plan"], models: [{ name: "smart", efforts: ["low", "high"] }, { name: "fast" }] },
    { name: "planner", roles: ["plan"], models: [{ name: "x" }] },
  ];
  expect(modelOptionsForRole(agents, "work")).toEqual([
    { value: "fake:smart", label: "fake / smart", efforts: ["low", "high"] },
    { value: "fake:fast", label: "fake / fast", efforts: [] },
  ]);
});

test("splitPair splits on the first colon", () => {
  expect(splitPair("fake:smart")).toEqual({ agent: "fake", model: "smart" });
  expect(splitPair("fake")).toEqual({ agent: "fake", model: undefined });
});

test("RUN IT sends the chosen work model as a parsed pair", async () => {
  render(
    <WorkOrderComposer
      createTicket={createTicket}
      launchPipeline={launchPipeline}
      onCreated={onCreated}
      modelOptions={OPTS}
      defaultModel=""
    />,
  );
  fireEvent.change(screen.getByPlaceholderText(/Describe the work/i), { target: { value: "Do it" } });
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "fake:smart" } });
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));
  await waitFor(() => expect(launchPipeline).toHaveBeenCalled());
  expect(launchPipeline.mock.calls[0][2]).toEqual({ agent: "fake", model: "smart" });
});

test("defaultModel preselects the control", async () => {
  render(
    <WorkOrderComposer
      createTicket={createTicket}
      launchPipeline={launchPipeline}
      onCreated={onCreated}
      modelOptions={OPTS}
      defaultModel="fake:smart"
    />,
  );
  await waitFor(() => expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("fake:smart"));
});

test("an empty text gives Run it and Save as draft the title, a text takes it away; the list begins with Work model: auto", () => {
  render(
    <WorkOrderComposer
      createTicket={createTicket}
      launchPipeline={launchPipeline}
      onCreated={onCreated}
      modelOptions={OPTS}
      defaultModel=""
    />,
  );
  expect((screen.getByLabelText("Model") as HTMLSelectElement).options[0].text).toBe("Work model: auto");
  expect(screen.getByRole("button", { name: /Run it/i })).toHaveAttribute("title", "Describe the work first");
  expect(screen.getByRole("button", { name: /Save as draft/i })).toHaveAttribute("title", "Describe the work first");
  fireEvent.change(screen.getByPlaceholderText(/Describe the work/i), { target: { value: "Do it" } });
  expect(screen.getByRole("button", { name: /Run it/i })).not.toHaveAttribute("title");
  expect(screen.getByRole("button", { name: /Save as draft/i })).not.toHaveAttribute("title");
});

test("preset group is labelled Models and effort select sends level, keeps/drops on model change, disables without levels, and shows 400 error", async () => {
  const opts = [
    { value: "fake:model-a", label: "fake / model-a", efforts: ["low", "medium", "high"] },
    { value: "fake:model-b", label: "fake / model-b", efforts: ["low", "high"] },
    { value: "fake:model-plain", label: "fake / model-plain", efforts: [] },
  ];
  const failLaunch = vi.fn(async (_t: any, _effort: any, _work?: any) => { throw new Error('fake / model-b has no effort level "high"'); });
  render(
    <WorkOrderComposer
      createTicket={createTicket}
      launchPipeline={failLaunch}
      onCreated={onCreated}
      modelOptions={opts}
      defaultModel=""
    />,
  );
  expect(screen.getByRole("group", { name: "Models" })).toBeInTheDocument();
  expect(screen.queryByLabelText("Effort")).toBeNull();

  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "fake:model-a" } });
  fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "high" } });
  // Keep level when new model has it.
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "fake:model-b" } });
  expect((screen.getByLabelText("Effort") as HTMLSelectElement).value).toBe("high");

  // Run triggers error shown inline at the select.
  fireEvent.change(screen.getByPlaceholderText(/Describe the work/i), { target: { value: "Do it" } });
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));
  await waitFor(() => expect(failLaunch).toHaveBeenCalled());
  expect(failLaunch.mock.calls[0][2]).toEqual({ agent: "fake", model: "model-b#high" });
  expect(await screen.findByRole("alert")).toHaveTextContent('has no effort level "high"');

  // Drop level and disable when switching to model without levels.
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "fake:model-plain" } });
  expect(screen.queryByLabelText("Effort")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("defaultModel with effort splits across model and effort selects", async () => {
  const opts = [{ value: "fake:model-a", label: "fake / model-a", efforts: ["low", "high"] }];
  render(
    <WorkOrderComposer
      createTicket={createTicket}
      launchPipeline={launchPipeline}
      onCreated={onCreated}
      modelOptions={opts}
      defaultModel="fake:model-a#high"
    />,
  );
  await waitFor(() => {
    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("fake:model-a");
    expect((screen.getByLabelText("Effort") as HTMLSelectElement).value).toBe("high");
  });
});
