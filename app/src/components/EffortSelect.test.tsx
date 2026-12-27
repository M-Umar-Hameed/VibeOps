import { expect, test, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { EffortSelect, keepEffort } from "./EffortSelect.js";
import { shownModel } from "../api/chat.js";

test("EffortSelect gives the model text with the chosen level", () => {
  const onChange = vi.fn();
  const { rerender } = render(
    <EffortSelect model="model-a" levels={["low", "medium", "high", "xhigh", "max"]} onChange={onChange} />,
  );
  const select = screen.getByLabelText("Effort") as HTMLSelectElement;
  expect(Array.from(select.options).map((o) => o.text)).toEqual([
    "Default", "Low", "Medium", "High", "Extra high", "Maximum",
  ]);
  expect(select.value).toBe("");
  fireEvent.change(select, { target: { value: "high" } });
  expect(onChange).toHaveBeenCalledWith("model-a#high");

  rerender(<EffortSelect model="model-a#high" levels={["low", "medium", "high"]} onChange={onChange} />);
  expect((screen.getByLabelText("Effort") as HTMLSelectElement).value).toBe("high");
  fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "" } });
  expect(onChange).toHaveBeenCalledWith("model-a");
});

test("with quiet the first choice says Default effort", () => {
  const { rerender } = render(<EffortSelect model="model-a" levels={["low"]} onChange={vi.fn()} quiet />);
  expect((screen.getByLabelText("Effort") as HTMLSelectElement).options[0].text).toBe("Default effort");
  rerender(<EffortSelect model="model-a" levels={["low"]} onChange={vi.fn()} />);
  expect((screen.getByLabelText("Effort") as HTMLSelectElement).options[0].text).toBe("Default");
});

test("EffortSelect is not on the screen when the model has no levels, an error still is", () => {
  const { rerender } = render(<EffortSelect model="model-a" levels={[]} onChange={vi.fn()} />);
  expect(screen.queryByLabelText("Effort")).toBeNull();
  rerender(<EffortSelect model="model-a" levels={[]} onChange={vi.fn()} error="model-a has no effort levels" />);
  expect(screen.getByRole("alert")).toHaveTextContent("model-a has no effort levels");
});

test("EffortSelect shows an inline error message", () => {
  render(<EffortSelect model="model-a" levels={["low", "high"]} onChange={vi.fn()} error="model-a has no effort level max" />);
  expect(screen.getByRole("alert")).toHaveTextContent("model-a has no effort level max");
});

test("keepEffort preserves a supported level and drops an unsupported one", () => {
  expect(keepEffort("model-a#high", "model-b", ["low", "high"])).toBe("model-b#high");
  expect(keepEffort("model-a#high", "model-b", ["low", "medium"])).toBe("model-b");
  expect(keepEffort("model-a#high", "model-b", [])).toBe("model-b");
  expect(keepEffort("model-a", "model-b", ["low", "high"])).toBe("model-b");
});

test("shownModel formats effort without a hash", () => {
  expect(shownModel("model-a#high")).toBe("model-a, high");
  expect(shownModel("model-a#xhigh")).toBe("model-a, extra high");
  expect(shownModel("model-a")).toBe("model-a");
});
