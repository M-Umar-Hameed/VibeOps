import { expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TicketListPane } from "./forge/TicketListPane.js";
import type { Ticket } from "./forge/types.js";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const ticket = (id: string, status: string, extra: Partial<Ticket> = {}): Ticket =>
  ({ id, title: `Ticket ${id}`, status, version: 1, body: null, ...extra });

function list(tickets: Ticket[], opts: { activeProjectId?: string | null; projectNames?: Record<string, string> } = {}) {
  return render(
    <QueryClientProvider client={queryClient}>
      <TicketListPane
        tickets={tickets} selectedTicketId={null} activeProjectId={opts.activeProjectId ?? null} agents={[]}
        workDefaultModel="" planAgent="auto::" workAgent="auto::" reviewAgent="auto::"
        onSelectTicket={() => {}} onTicketCreated={() => {}} ticketsError="" projectNames={opts.projectNames}
      />
    </QueryClientProvider>,
  );
}

const groupHeadings = () => screen.queryAllByText(/^(Review|In progress|Planned|Open) \(\d+\)$/).map((h) => h.textContent);

test("tickets that wait for the person come first: review, in progress, planned, open", () => {
  list([ticket("a", "open"), ticket("b", "planned"), ticket("c", "in_progress"), ticket("d", "review")]);
  expect(groupHeadings()).toEqual(["Review (1)", "In progress (1)", "Planned (1)", "Open (1)"]);
});

test("an empty group is not shown at all", () => {
  list([ticket("a", "open")]);
  expect(groupHeadings()).toEqual(["Open (1)"]);
  expect(screen.queryByText("None")).toBeNull();
});

test("with no open ticket in any group, one line says so", () => {
  list([]);
  expect(groupHeadings()).toEqual([]);
  expect(screen.getByText("No open tickets")).toBeInTheDocument();
  expect(screen.queryByText("None")).toBeNull();
});

test("the project's name stands under the title only when no project is active", () => {
  const projectNames = { p1: "Shop" };
  const tickets = [ticket("a", "open", { projectId: "p1" })];
  const { unmount } = list(tickets, { projectNames });
  expect(screen.getByText("Shop")).toBeInTheDocument();
  unmount();
  list(tickets, { activeProjectId: "p1", projectNames });
  expect(screen.queryByText("Shop")).toBeNull();
});
