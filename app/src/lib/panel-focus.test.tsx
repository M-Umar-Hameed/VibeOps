import { expect, test } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { usePanelFocus } from "./panel-focus.js";

function Panel() {
  const [open, setOpen] = useState(false);
  const ref = usePanelFocus(open, () => setOpen(false));
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      {open && <div ref={ref}><p>text</p><input aria-label="Name" /></div>}
    </>
  );
}

test("the focus goes in, Esc closes, the focus comes back", () => {
  render(<Panel />);
  const opener = screen.getByRole("button", { name: "Open" });
  opener.focus();
  fireEvent.click(opener);
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(opener).toHaveFocus();
});
