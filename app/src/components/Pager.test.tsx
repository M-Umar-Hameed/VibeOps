import { expect, test } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { usePaged, PAGE_SIZE } from "./Pager.js";

const all = Array.from({ length: 120 }, (_, i) => `item-${i}`);

function Demo() {
  const [q, setQ] = useState("");
  const filtered = all.filter((s) => s.includes(q));
  const { rows, pager } = usePaged(filtered, q);
  return (
    <div>
      <input aria-label="q" value={q} onChange={(e) => setQ(e.target.value)} />
      <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>
      {pager}
    </div>
  );
}

test("renders one page of PAGE_SIZE rows with a count", () => {
  render(<Demo />);
  expect(PAGE_SIZE).toBe(50);
  expect(screen.getAllByRole("listitem")).toHaveLength(50);
  expect(screen.getByText("1-50 of 120")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Prev" })).toBeDisabled();
});

test("Next and Prev move between pages; last page is partial", () => {
  render(<Demo />);
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("51-100 of 120")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(20);
  expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Prev" }));
  expect(screen.getByText("51-100 of 120")).toBeInTheDocument();
});

test("filter applies across all rows then pages, resetting to page one", () => {
  render(<Demo />);
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  fireEvent.change(screen.getByLabelText("q"), { target: { value: "item-11" } });
  expect(screen.getAllByRole("listitem").map((n) => n.textContent)).toEqual(["item-11", "item-110", "item-111", "item-112", "item-113", "item-114", "item-115", "item-116", "item-117", "item-118", "item-119"]);
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
});

test("no pager when everything fits on one page", () => {
  render(<Demo />);
  fireEvent.change(screen.getByLabelText("q"), { target: { value: "item-1" } });
  fireEvent.change(screen.getByLabelText("q"), { target: { value: "item-99" } });
  expect(screen.queryByRole("button", { name: "Prev" })).toBeNull();
});
