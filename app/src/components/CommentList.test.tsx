import { expect, test, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("./Avatar.js", () => ({ Avatar: () => null }));

import { CommentList } from "./CommentList.js";

const comment = (over: object) => ({ id: "c1", ticketId: "t", authorId: "a", body: "x", createdAt: "2026-07-18T00:00:00Z", ...over });

test("a comment shows its signs as marks and a Forge comment says what it is", () => {
  const { container, rerender } = render(
    <CommentList items={[comment({ body: "This is **bold** text", kind: "review" })]} actorName={() => "Owner"} />,
  );
  expect(container.querySelector("strong")).toHaveTextContent("bold");
  expect(screen.getByText("Review")).toBeInTheDocument();

  rerender(<CommentList items={[comment({ body: "plain" })]} actorName={() => "Owner"} />);
  expect(screen.queryByText("Review")).toBeNull();
});
