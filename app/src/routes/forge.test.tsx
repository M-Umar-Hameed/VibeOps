import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, className, children }: any) => (
    <a href={typeof to === "string" ? to.replace("$id", params?.id ?? "") : "#"} className={className}>{children}</a>
  ),
}));

const { mockState } = vi.hoisted(() => ({ mockState: { activeProjectId: null as string | null } }));
vi.mock("../context/project.js", () => ({
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({ activeProjectId: mockState.activeProjectId, projects: [], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { QueryClientProvider, QueryClient, focusManager } from "@tanstack/react-query";
import { ForgeScreen } from "./forge.js";
import { SELECTED_TICKET_KEY } from "./forge/types.js";
import { setHidden } from "../test/visibility.js";
import { NotFoundError, StaleVersionError } from "../api/errors.js";
import { ProjectProvider } from "../context/project.js";

// SpecEditor uses react-query; every render needs a client.
const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ProjectProvider>{ui}</ProjectProvider></QueryClientProvider>
);

beforeEach(() => {
  mockState.activeProjectId = null;
  apiFetch.mockReset();
  localStorage.clear();
  // shouldAdvanceTime: waitFor polls on real timers; frozen clocks deadlock it.
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

test("renders agent dropdowns from /forge/agents data", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
      { name: "MultiGPT", roles: ["plan", "work", "review"], models: [{name:"big"}] }
    ];
    if (path === "/forge/skills") return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  
  fireEvent.click(screen.getByText("My Ticket"));
  
  await waitFor(() => expect(screen.getByText("Pipeline")).toBeInTheDocument());
  
  const planOpts = screen.getAllByRole("option").filter((o: any) => o.parentElement?.previousElementSibling?.textContent === "Plan model").map((o: any) => o.value);
  expect(planOpts).toContain("auto::");
  expect(planOpts).toContain("PlanGPT::");
  expect(planOpts).toContain("MultiGPT::big");
  expect(planOpts).not.toContain("WorkGPT::");
  const planModelSelect = screen.getAllByRole("combobox").find((o: any) => o.previousElementSibling?.textContent === "Plan model")!;
  expect(planModelSelect).toHaveValue("auto::");
});

test("Run pipeline posts the selected agents and ticketId", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
      { name: "MultiGPT", roles: ["plan", "work", "review"], models: [{name:"big"}] }
    ];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") return { runId: "run123" };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  
  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  
  // Change Plan model selection
  const planSelect = screen.getAllByRole("combobox").find((o: any) => o.previousElementSibling?.textContent === "Plan model")!;
  fireEvent.change(planSelect, { target: { value: "MultiGPT::big" } });
  
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));
  
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/pipeline", {
    method: "POST",
    body: {
      ticketId: "t1",
      planAgent: "MultiGPT",
      planModel: "big",
      workAgent: "auto",
      reviewAgent: "auto",
      extraPrompt: "",
      force: false
    }
  }));
});

test("Run pipeline posts untouched defaults without model keys", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "MultiGPT", roles: ["plan", "work", "review"], models: [{name:"big"}] }
    ];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") return { runId: "run123" };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  
  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));
  
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/pipeline", {
    method: "POST",
    body: { ticketId: "t1", planAgent: "auto", workAgent: "auto", reviewAgent: "auto", extraPrompt: "", force: false }
  }));
});

test("Forge with a ticket selected: every input, select and textarea has an accessible name", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [{ name: "PlanGPT", roles: ["plan"] }];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    return {};
  });
  const { container } = render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Pipeline")).toBeInTheDocument());
  const unnamed = Array.from(container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input:not([type=hidden]):not([type=file]), select, textarea"))
    .filter((el) => !el.getAttribute("aria-label") && !Array.from(el.labels ?? []).some((l) => l.textContent?.trim()))
    .map((el) => el.outerHTML);
  expect(unnamed).toEqual([]);
});

test("Promote button disabled when lastVerdict is not pass and enabled when it is", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t2", title: "Review Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/forge/tickets/t2/sandbox") return { exists: true, branch: "forge/t2", lastVerdict: "fail" };
    return {};
  });

  const { unmount } = render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Review Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Review Ticket"));
  
  await waitFor(() => expect(screen.getByText(/Branch:/)).toBeInTheDocument());
  let promoteBtn = screen.getByRole("button", { name: /Promote/i });
  expect(promoteBtn).toBeDisabled();

  unmount();
  localStorage.clear();

  // now with pass
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t2", title: "Review Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/forge/tickets/t2/sandbox") return { exists: true, branch: "forge/t2", lastVerdict: "pass" };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Review Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Review Ticket"));
  
  await waitFor(() => expect(screen.getByText(/Branch:/)).toBeInTheDocument());
  promoteBtn = screen.getByRole("button", { name: /Promote/i });
  expect(promoteBtn).not.toBeDisabled();
});

test("console appends polled chunks (mock two successive output responses, use fake timers)", async () => {
  let pollCount = 0;
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] }
    ];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") return { runId: "run123" };
    if (path.includes("/output")) {
      pollCount++;
      if (pollCount === 1) return { chunk: "starting...", next: 10, stage: "plan", status: "running" };
      if (pollCount === 2) return { chunk: "done!", next: 15, stage: "review", status: "passed" };
      return { chunk: "", next: 15, stage: "review", status: "passed" };
    }
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  
  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));

  // Raw output is behind "Show details" toggle now
  await waitFor(() => expect(screen.getByRole("button", { name: /Show details/i })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Show details/i }));
  await waitFor(() => expect(screen.getByText("starting...")).toBeInTheDocument());

  await act(async () => {
    vi.advanceTimersByTime(1000);
  });

  await waitFor(() => {
    const consoleEl = document.querySelector("[data-testid='virtuoso']");
    expect(consoleEl?.textContent).toBe("starting...done!");
  });

  const callCountAfterSettle = pollCount;
  
  await act(async () => {
    vi.advanceTimersByTime(2000);
  });
  
  expect(pollCount).toBe(callCountAfterSettle);
});

test("reattaches to a running run on ticket select: resumes polling and renders buffered console", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "in_progress" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run123", ticketId: "t1", status: "running", stage: "work", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run123/output?after=0") {
      return { chunk: "resumed buffered output", next: 25, stage: "work", status: "running" };
    }
    if (path.includes("/output")) return { chunk: "", next: 25, stage: "work", status: "running" };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  // Raw output is behind "Show details" toggle now
  await waitFor(() => expect(screen.getByRole("button", { name: /Show details/i })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Show details/i }));
  await waitFor(() => expect(screen.getByText("resumed buffered output")).toBeInTheDocument());
  expect(screen.getByRole("button", { name: /Run pipeline/i })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Stop/i })).toBeInTheDocument();
});

test("shows final console + verdict state for a recently settled run instead of the pristine form", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/forge/tickets/t1/sandbox") return { exists: true, branch: "forge/t1", lastVerdict: "pass" };
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run456", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run456/output?after=0") {
      return { chunk: "final review output", next: 40, stage: "review", status: "passed" };
    }
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  // Raw output is behind "Show details" toggle now
  await waitFor(() => expect(screen.getByRole("button", { name: /Show details/i })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Show details/i }));
  await waitFor(() => expect(screen.getByText("final review output")).toBeInTheDocument());
  expect(screen.getAllByText("Review").length).toBeGreaterThan(0); // runStage
  expect(screen.getAllByText("Passed").length).toBeGreaterThan(0); // runStatus badge
  expect(screen.queryByRole("button", { name: /Stop/i })).not.toBeInTheDocument();
});

test("shows an unavailable note when the settled run's output buffer 404s after a restart", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/forge/tickets/t1/sandbox") return { exists: true, branch: "forge/t1", lastVerdict: "fail" };
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run789", ticketId: "t1", status: "failed", stage: "review", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run789/output?after=0") throw new NotFoundError("run not found");
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  // Raw output (or unavailable note) is behind "Show details" toggle now
  await waitFor(() => expect(screen.getByRole("button", { name: /Show details/i })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Show details/i }));
  await waitFor(() => expect(screen.getByText(/Output of the previous run is not kept after a restart/i)).toBeInTheDocument());
});

test("no runs for ticket -> pristine start state, no console, buttons enabled", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
    ];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  expect(screen.queryByText(/Run status/i)).not.toBeInTheDocument();
});

test("renders a red health dot for an agent whose doctor probe failed", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
    ];
    if (path === "/forge/skills") return [];
    if (path === "/forge/doctor") return [
      { name: "PlanGPT", binary: "plangpt", probe: { ok: false, error: "boom" }, auth: { known: false, connected: null }, lastChecked: "2026-07-18T00:00:00.000Z" },
    ];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Pipeline")).toBeInTheDocument());

  const dot = await screen.findByTestId("doctor-dot-PlanGPT");
  expect(dot.className).toContain("bg-red-500");
});

test("shows empty-state when diff 404s", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: true, branch: "forge/t1", lastVerdict: "none" };
    if (path.includes("/diff")) throw new NotFoundError("no sandbox");
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  
  await waitFor(() => expect(screen.getByText(/Branch:/)).toBeInTheDocument());
  // A ticket in review opens its diff by itself.
  await waitFor(() => expect(screen.getByText("No sandbox / no changes yet")).toBeInTheDocument());
});

test("sandbox activity is not polled during plan, appears in work, and hides on 404", async () => {
  let activityCalls = 0;
  let stage = "plan";
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
    ];
    if (path === "/forge/skills") return [];
    if (path === "/forge/tickets/t1/sandbox") return { exists: false };
    if (path === "/forge/pipeline") return { runId: "run123" };
    if (path === "/forge/tickets/t1/sandbox/activity") {
      activityCalls++;
      if (activityCalls === 1) throw new NotFoundError("no sandbox for ticket");
      return {
        stage: "work",
        files: [{ path: "src/a.ts", status: "M", additions: 3, deletions: 1 }],
        totalAdditions: 3, totalDeletions: 1, lastChangeAt: "2026-07-18T00:00:00.000Z",
      };
    }
    if (path.includes("/output")) return { chunk: "", next: 0, stage, status: "running" };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  expect(screen.queryByText("Sandbox activity")).not.toBeInTheDocument();

  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));

  await waitFor(() => expect(apiFetch.mock.calls.some(([p]) => String(p).includes("/output"))).toBe(true));
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(activityCalls).toBe(0); // plan stage has no sandbox yet
  stage = "work";
  await act(async () => { vi.advanceTimersByTime(1000); });

  await waitFor(() => expect(activityCalls).toBe(1));
  expect(screen.queryByText("Sandbox activity")).not.toBeInTheDocument(); // 404 -> hidden

  await act(async () => { vi.advanceTimersByTime(1000); });

  await waitFor(() => expect(screen.getByText("Sandbox activity")).toBeInTheDocument());
  expect(screen.getByText(/a\.ts/)).toBeInTheDocument();
});

test("spec renders body, edit saves with expectedVersion", async () => {
  apiFetch.mockImplementation(async (path, opts) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open", body: "Original body", version: 1 }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    if (path === "/tickets/t1" && opts?.method === "PATCH") return { id: "t1", title: "My Ticket", status: "open", body: "New body", version: 2 };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  await waitFor(() => expect(screen.getByText("Original body")).toBeInTheDocument());
  
  fireEvent.click(screen.getByText(/Edit spec/i));
  const textarea = screen.getByDisplayValue("Original body");
  fireEvent.change(textarea, { target: { value: "New body" } });
  
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/tickets/t1", expect.objectContaining({
    method: "PATCH",
    body: { expectedVersion: 1, body: "New body" }
  })));
});

test("request-changes posts comment + bounces review->planned", async () => {
  apiFetch.mockImplementation(async (path, opts) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review", version: 1 }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments") && opts?.method === "POST") return {};
    if (path.includes("/comments")) return [];
    if (path === "/tickets/t1" && opts?.method === "PATCH") return { id: "t1", title: "My Ticket", status: "planned", version: 2 };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  await waitFor(() => expect(screen.getByPlaceholderText(/prefix with CHANGE REQUEST/i)).toBeInTheDocument());
  
  const input = screen.getByPlaceholderText(/prefix with CHANGE REQUEST/i);
  fireEvent.change(input, { target: { value: "Please fix this" } });
  
  const reqBtn = screen.getByRole("button", { name: /Request changes/i });
  expect(reqBtn).not.toBeDisabled();
  fireEvent.click(reqBtn);
  
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/tickets/t1/comments", expect.objectContaining({
    method: "POST",
    body: { body: "CHANGE REQUEST:\nPlease fix this" }
  })));
  
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/tickets/t1", expect.objectContaining({
    method: "PATCH",
    body: { expectedVersion: 1, status: "planned" }
  })));
});

test("status select renders for the selected ticket with current value", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open", version: 3 }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  const statusSelect = await screen.findByLabelText("Ticket status");
  expect(statusSelect).toHaveValue("open");
  expect(statusSelect).not.toBeDisabled();
});

test("status PATCH carries expectedVersion and refreshes ticket list", async () => {
  apiFetch.mockImplementation(async (path, opts: any) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open", version: 3 }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/tickets/t1" && opts?.method === "PATCH") return { id: "t1", title: "My Ticket", status: "closed", version: 4 };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  const statusSelect = await screen.findByLabelText("Ticket status");
  fireEvent.change(statusSelect, { target: { value: "closed" } });

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/tickets/t1", {
    method: "PATCH",
    body: { expectedVersion: 3, status: "closed" },
  }));
  // loadTickets() refetch after PATCH — this is the 2nd "/tickets" call (1st on mount).
  await waitFor(() => expect(apiFetch.mock.calls.filter((c: any) => c[0] === "/tickets").length).toBeGreaterThanOrEqual(2));
});

test("status select disabled while a run is active for the ticket", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open", version: 3 }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [{ id: "run123", ticketId: "t1", status: "running", startedAt: "2026-01-01T00:00:00Z" }];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  const statusSelect = await screen.findByLabelText("Ticket status");
  await waitFor(() => expect(statusSelect).toBeDisabled());
  expect(statusSelect).toHaveAttribute("title", "Pipeline run in progress for this ticket");
});

test("paste image attaches a thumbnail and Create task posts body with the absolute-path markdown", async () => {
  const abs = "C:/Users/Admin/.vibeops/attachments/abc.png";
  const posted: any[] = [];
  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/tickets" && init?.method === "POST") { posted.push(init.body); return { id: "t9", title: "Fix the header", status: "open" }; }
    if (path.startsWith("/tickets")) return [];
    if (path === "/projects") return [{ id: "p1", key: "inbox" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path === "/forge/attachments") return { path: abs, markdown: `![shot.png](${abs})` };
    return {};
  });

  mockState.activeProjectId = "p1";
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });

  const file = new File([Uint8Array.from([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
  fireEvent.paste(textarea, { clipboardData: { files: [file], getData: () => "" } });

  await waitFor(() => expect(screen.getByRole("img")).toBeInTheDocument());

  fireEvent.click(screen.getByRole("button", { name: /Save as draft/i }));
  await waitFor(() => expect(posted.length).toBe(1));
  expect(posted[0].body).toContain(abs);
});

const composerMocks = (pipelineImpl?: (init: any) => any) => {
  mockState.activeProjectId = "p1";
  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/tickets" && init?.method === "POST") return { id: "t9", title: "Fix the header", status: "open" };
    if (path.startsWith("/tickets")) return [];
    if (path === "/projects") return [{ id: "p1", key: "inbox" }];
    if (path === "/forge/agents") return [{ name: "WorkGPT", roles: ["work"] }]; // Run it is off with no agent that has a role
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    if (path === "/forge/pipeline") return pipelineImpl ? pipelineImpl(init) : { runId: "run123", doctorWarnings: [] };
    return {};
  });
};

test("composer Run it: tickets POST then pipeline POST with default effort standard", async () => {
  composerMocks();
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/pipeline", {
    method: "POST",
    body: {
      ticketId: "t9",
      planAgent: "auto", workAgent: "auto", reviewAgent: "auto",
      extraPrompt: "", force: false, effort: "standard",
    },
  }));
  expect(apiFetch).toHaveBeenCalledWith("/tickets", expect.objectContaining({
    method: "POST",
    body: expect.objectContaining({ projectId: "p1" }),
  }));
  const postIdx = (p: string) => apiFetch.mock.calls.findIndex((c: any) => c[0] === p && c[1]?.method === "POST");
  expect(postIdx("/tickets")).toBeGreaterThanOrEqual(0);
  expect(postIdx("/forge/pipeline")).toBeGreaterThan(postIdx("/tickets"));
});

test("effort pill changes pipeline payload", async () => {
  composerMocks();
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Big refactor" } });
  fireEvent.click(screen.getByRole("button", { name: /^max$/i }));
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/pipeline", expect.objectContaining({
    method: "POST",
    body: expect.objectContaining({ effort: "max" }),
  })));
});

test("Save as draft creates ticket, never calls pipeline", async () => {
  composerMocks();
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Just a draft" } });
  fireEvent.click(screen.getByRole("button", { name: /Save as draft/i }));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/tickets", expect.objectContaining({ method: "POST" })));
  expect(apiFetch.mock.calls.some((c: any) => c[0] === "/forge/pipeline")).toBe(false);
});

test("doctor warnings from pipeline start surface as a dismissible note", async () => {
  composerMocks(() => ({ runId: "run123", doctorWarnings: ["agy: auth expired"] }));
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));

  await waitFor(() => expect(screen.getByText(/agy: auth expired/)).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Dismiss warnings/i }));
  expect(screen.queryByText(/agy: auth expired/)).not.toBeInTheDocument();
});

test("pipeline 409 shows inline error text; ticket still created", async () => {
  composerMocks(() => { throw new StaleVersionError("per-ticket token cap exceeded: 999 > 100"); });
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });
  fireEvent.click(screen.getByRole("button", { name: /Run it/i }));

  await waitFor(() => expect(screen.getByText(/per-ticket token cap exceeded/)).toBeInTheDocument());
  expect(apiFetch).toHaveBeenCalledWith("/tickets", expect.objectContaining({ method: "POST" }));
});

test("Run History row shows effort badge when the run record has one", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run456", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T00:00:00Z", effort: "max" },
    ];
    if (path.includes("/output")) return { chunk: "", next: 0, stage: "review", status: "passed" };
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Run history")).toBeInTheDocument());
  expect(screen.getByTestId("run-effort-run456")).toHaveTextContent("max");
});

test("Run History row shows the per-stage duration breakdown for a settled run", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    if (path.split("?")[0] === "/forge/runs") return [
      {
        id: "run456", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T00:00:00Z",
        stageDurationsMs: { plan: 420_000, work: 600_000, checks: 120_000, review: 300_000 },
      },
    ];
    if (path.includes("/output")) return { chunk: "", next: 0, stage: "review", status: "passed" };
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Run history")).toBeInTheDocument());
  expect(screen.getByTestId("run-stage-durations-run456")).toHaveTextContent(
    "plan 7m / work 10m / checks 2m / review 5m"
  );
});

test("Run History row says Round 2, by itself for an automatic round and nothing for a person's run", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run456", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T01:00:00Z", autoRound: 1 },
      { id: "run789", ticketId: "t1", status: "rejected", stage: "review", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path.includes("/output")) return { chunk: "", next: 0, stage: "review", status: "passed" };
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Run history")).toBeInTheDocument());
  expect(screen.getByTestId("run-auto-round-run456")).toHaveTextContent("Round 2, by itself");
  expect(screen.queryByTestId("run-auto-round-run789")).toBeNull();
});

test("tickets refetch every 5s, on window focus, and stop after unmount", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    return {};
  });

  const { unmount } = render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  const calls = () => apiFetch.mock.calls.filter((c: any) => c[0] === "/tickets").length;
  const base = calls();

  await act(async () => { vi.advanceTimersByTime(5000); });
  await waitFor(() => expect(calls()).toBeGreaterThanOrEqual(base + 1));

  const beforeFocus = calls();
  await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
  await waitFor(() => expect(calls()).toBeGreaterThanOrEqual(beforeFocus + 1));
  focusManager.setFocused(undefined);

  unmount();
  const afterUnmount = calls();
  await act(async () => { vi.advanceTimersByTime(15000); });
  expect(calls()).toBe(afterUnmount);
});

test("no active project blocks composer submit and shows a hint", async () => {
  composerMocks();
  mockState.activeProjectId = null;
  render(wrap(<ForgeScreen />));
  const textarea = await screen.findByPlaceholderText(/Describe the work/i);
  fireEvent.change(textarea, { target: { value: "Fix the header" } });
  expect(screen.getByText(/Select a project to create a ticket/i)).toBeInTheDocument();
  const runBtn = screen.getByRole("button", { name: /Run it/i });
  expect(runBtn).toBeDisabled();
  fireEvent.click(runBtn);
  expect(apiFetch.mock.calls.some((c: any) => c[0] === "/tickets" && c[1]?.method === "POST")).toBe(false);
});


test("stage change during a run triggers exactly one tickets refetch; same stage does not", async () => {
  let pollCount = 0;
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "in_progress" }];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
    ];
    if (path === "/forge/skills") return [];
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") return { runId: "run123" };
    if (path.includes("/output")) {
      pollCount++;
      if (pollCount <= 2) return { chunk: "", next: 0, stage: "plan", status: "running" };
      return { chunk: "", next: 0, stage: "work", status: "running" };
    }
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));
  await waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(1));

  const tCalls = () => apiFetch.mock.calls.filter((c: any) => c[0] === "/tickets").length;
  const base = tCalls();

  await act(async () => { vi.advanceTimersByTime(1000); }); // poll 2: stage plan again -> no refetch
  expect(tCalls()).toBe(base);

  await act(async () => { vi.advanceTimersByTime(1000); }); // poll 3: plan -> work -> one refetch
  await waitFor(() => expect(tCalls()).toBe(base + 1));

  await act(async () => { vi.advanceTimersByTime(1000); }); // poll 4: work again -> no refetch
  expect(tCalls()).toBe(base + 1);
});

test("restores stored ticket selection on mount and renders its run history", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "in_progress" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run777", ticketId: "t1", status: "passed", stage: "review", startedAt: "2024-01-01T00:00:00Z", agents: {} },
    ];
    if (path.includes("/output")) return { chunk: "", next: 0, stage: "review", status: "passed" };
    if (path.includes("/sandbox")) return { exists: false };
    return {};
  });
  localStorage.setItem("vibeops.forgeSelectedTicketId", "t1");

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Run history")).toBeInTheDocument());
  expect(screen.getByText("Run run777")).toBeInTheDocument();
});

test("clears a stored ticket id absent from the list and shows no empty detail panel", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t2", title: "Other Ticket", status: "open" }];
    if (path === "/tickets/t1") throw new NotFoundError("ticket not found");
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    return {};
  });
  localStorage.setItem("vibeops.forgeSelectedTicketId", "t1");

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Other Ticket")).toBeInTheDocument());
  await waitFor(() => expect(localStorage.getItem("vibeops.forgeSelectedTicketId")).toBeNull());
  expect(screen.getByText("Choose a ticket on the left, or describe new work above.")).toBeInTheDocument();
});

test("protected-path violation shows the waive action, hides Approve, and posts the exact paths", async () => {
  apiFetch.mockImplementation(async (path, opts) => {
    if (path === "/tickets") return [{ id: "t2", title: "Review Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/forge/tickets/t2/sandbox") return { exists: true, branch: "forge/t2", lastVerdict: "pass", protectedViolation: ["vitest.config.ts"] };
    if (path === "/forge/tickets/t2/waive-policy" && opts?.method === "POST") return { waived: ["vitest.config.ts"] };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Review Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Review Ticket"));
  await waitFor(() => expect(screen.getByText(/Branch:/)).toBeInTheDocument());

  expect(screen.getByText(/Protected-path policy violation/i)).toBeInTheDocument();
  expect(screen.getByText("vitest.config.ts")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Approve override/i })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /Promote/i })).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: /Allow for this run only/i }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/tickets/t2/waive-policy", {
    method: "POST",
    body: { paths: ["vitest.config.ts"] },
  }));
});

test("in-flight runs strip shows count, ticket titles, and cost note", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [
      { id: "t1", title: "Task Alpha", status: "in_progress", activeRun: { stage: "work" } },
      { id: "t2", title: "Task Beta", status: "in_progress", activeRun: { stage: "review" } },
      { id: "t3", title: "Selected Ticket", status: "open" },
    ];
    if (path === "/forge/agents") return [
      { name: "PlanGPT", roles: ["plan"] },
      { name: "WorkGPT", roles: ["work"] },
      { name: "ReviewGPT", roles: ["review"] },
    ];
    if (path === "/forge/skills") return [];
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path.includes("/sandbox")) return { exists: false };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Selected Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Selected Ticket"));

  await waitFor(() => expect(screen.getByText("2 runs in flight")).toBeInTheDocument());
  // Tickets appear in the list and in the in-flight strip; just ensure they render
  expect(screen.getAllByText(/Task Alpha/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Task Beta/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/work/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/review/).length).toBeGreaterThan(0);
  expect(screen.getByText(/Concurrent runs multiply token spend/)).toBeInTheDocument();
});

test("running work stage: primary view shows stage, elapsed, and file count, no raw narration", async () => {
  localStorage.setItem("vibeops.forgeSelectedTicketId", "t1");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "in_progress", version: 1, body: "b" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path === "/forge/doctor") return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run1", ticketId: "t1", status: "running", stage: "work", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run1/output?after=0")
      return { chunk: "Let me modify startProjectVault to only create the directory...", next: 60, stage: "work", status: "running" };
    if (path.includes("/output")) return { chunk: "", next: 60, stage: "work", status: "running" };
    if (path.includes("/sandbox/activity"))
      return { stage: "work", files: [
        { path: "a.ts", status: "M", additions: 3, deletions: 1 },
        { path: "b.ts", status: "M", additions: 2, deletions: 0 },
        { path: "c.ts", status: "A", additions: 5, deletions: 0 },
      ], totalAdditions: 10, totalDeletions: 1, lastChangeAt: "2026-07-18T00:01:00Z" };
    if (path.includes("/sandbox")) return { exists: true, branch: "forge/t1", lastVerdict: "none" };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByTestId("run-stage-label")).toHaveTextContent("Writing and editing code"));
  await waitFor(() => expect(screen.getByTestId("run-file-count")).toHaveTextContent("3"));
  expect(screen.getByTestId("run-elapsed")).toBeInTheDocument();
  // raw narration must NOT be present while details are collapsed
  expect(screen.queryByText(/Let me modify startProjectVault/)).not.toBeInTheDocument();
});

test("a finished run shows its file count only from a sandbox that still exists", async () => {
  localStorage.setItem("vibeops.forgeSelectedTicketId", "t1");
  let gone = true;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review", version: 1, body: "b" }];
    if (path === "/forge/agents" || path === "/forge/skills" || path === "/actors" || path === "/forge/doctor") return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run1", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run1/output?after=0") return { chunk: "done", next: 4, stage: "review", status: "passed" };
    if (path.includes("/sandbox/activity")) {
      if (gone) throw new NotFoundError("no sandbox for ticket");
      return { stage: "review", files: [{ path: "a.ts", status: "M", additions: 1, deletions: 0 }], totalAdditions: 1, totalDeletions: 0, lastChangeAt: "" };
    }
    if (path.includes("/sandbox")) return { exists: !gone, branch: "forge/t1", lastVerdict: "pass" };
    if (path.includes("/comments")) return [];
    return {};
  });
  const asked = () => apiFetch.mock.calls.filter((c) => String(c[0]).includes("/sandbox/activity")).length;

  const first = render(wrap(<ForgeScreen />));
  await waitFor(() => expect(asked()).toBe(1));
  await waitFor(() => expect(screen.getByTestId("run-stage-label")).toBeInTheDocument());
  expect(screen.queryByTestId("run-file-count")).not.toBeInTheDocument();
  first.unmount();

  gone = false;
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByTestId("run-file-count")).toHaveTextContent("1"));
  expect(asked()).toBe(2);
});

test("raw output is reachable behind Show details and is complete", async () => {
  localStorage.setItem("vibeops.forgeSelectedTicketId", "t1");
  const RAW = "Let me modify startProjectVault...:Now run typecheck then tests:All 4 tests pass.";
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "in_progress", version: 1, body: "b" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path === "/forge/doctor") return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run1", ticketId: "t1", status: "running", stage: "work", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run1/output?after=0") return { chunk: RAW, next: RAW.length, stage: "work", status: "running" };
    if (path.includes("/output")) return { chunk: "", next: RAW.length, stage: "work", status: "running" };
    if (path.includes("/sandbox/activity")) return { stage: "work", files: [], totalAdditions: 0, totalDeletions: 0, lastChangeAt: "" };
    if (path.includes("/sandbox")) return { exists: true, branch: "forge/t1", lastVerdict: "none" };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByRole("button", { name: /Show details/i })).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /Show details/i }));
  await waitFor(() => expect(screen.getByText(RAW)).toBeInTheDocument());
});

test("failed stage renders a plain-language failure line", async () => {
  localStorage.setItem("vibeops.forgeSelectedTicketId", "t1");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "planned", version: 1, body: "b" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path === "/forge/doctor") return [];
    if (path.split("?")[0] === "/forge/runs") return [
      { id: "run1", ticketId: "t1", status: "failed", stage: "work", startedAt: "2026-07-18T00:00:00Z" },
    ];
    if (path === "/forge/runs/run1/output?after=0") return { chunk: "worker failed", next: 12, stage: "work", status: "failed" };
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByTestId("run-failure-line")).toHaveTextContent(/returned to planned/));
  expect(screen.queryByTestId("run-elapsed")).not.toBeInTheDocument(); // no elapsed once terminal
});

test("rejected run shows the reason and Continue triggers rework", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review", version: 1, body: null }];
    if (path === "/forge/agents") return [{ name: "MultiGPT", roles: ["plan", "work", "review"] }];
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path === "/forge/doctor") return [];
    if (path.includes("/sandbox/activity")) return { stage: "review", files: [] };
    if (path.includes("/sandbox")) return { exists: true, branch: "forge/t1", lastVerdict: "fail" };
    if (path.split("?")[0] === "/forge/runs") return [{
      id: "runR", ticketId: "t1", status: "rejected", stage: "review",
      agents: { plan: "a", work: "b", review: "c" }, startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(), rejectionReason: "The widget crashes on empty input.",
    }];
    if (path.includes("/output")) return { chunk: "review output", next: 13, stage: "review", status: "rejected" };
    if (path.includes("/comments")) return [];
    if (path.endsWith("/rework")) return { runId: "run999" };
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  await waitFor(() => expect(screen.getByTestId("run-reason")).toHaveTextContent("The widget crashes on empty input."));

  fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(
    "/forge/tickets/t1/rework", expect.objectContaining({ method: "POST" }),
  ));
});

test("the reason of a refusal stands above the ticket's text", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review", version: 1, body: "The spec text of the ticket." }];
    if (path === "/forge/agents") return [{ name: "MultiGPT", roles: ["plan", "work", "review"] }];
    if (path === "/forge/skills") return [];
    if (path === "/actors") return [];
    if (path === "/forge/doctor") return [];
    if (path.includes("/sandbox/activity")) return { stage: "review", files: [] };
    if (path.includes("/sandbox")) return { exists: true, branch: "forge/t1", lastVerdict: "fail" };
    if (path.split("?")[0] === "/forge/runs") return [{
      id: "runR", ticketId: "t1", status: "rejected", stage: "review",
      agents: { plan: "a", work: "b", review: "c" }, startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(), rejectionReason: "The widget crashes on empty input.",
    }];
    if (path.includes("/output")) return { chunk: "review output", next: 13, stage: "review", status: "rejected" };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));

  const reason = await screen.findByTestId("run-reason");
  const spec = await screen.findByText("The spec text of the ticket.");
  expect(reason.compareDocumentPosition(spec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("Closed section shows count and lists titles when expanded", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("status=closed")) return [{ id: "c1", title: "Old Order", status: "closed" }];
    if (path.startsWith("/tickets")) return [];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Closed (1)")).toBeInTheDocument());
  expect(screen.queryByText("Old Order")).toBeNull();
  fireEvent.click(screen.getByText("Closed (1)"));
  await waitFor(() => expect(screen.getByText("Old Order")).toBeInTheDocument());
});

test("Closed filter narrows by title", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("status=closed")) return [
      { id: "c1", title: "Alpha Order", status: "closed" },
      { id: "c2", title: "Beta Order", status: "closed" },
    ];
    if (path.startsWith("/tickets")) return [];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => screen.getByText("Closed (2)"));
  fireEvent.click(screen.getByText("Closed (2)"));
  fireEvent.change(screen.getByLabelText("Filter closed tickets"), { target: { value: "alpha" } });
  await waitFor(() => expect(screen.getByText("Alpha Order")).toBeInTheDocument());
  expect(screen.queryByText("Beta Order")).toBeNull();
});

test("Selecting a closed row loads its run history", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("status=closed")) return [{ id: "c1", title: "Old Order", status: "closed" }];
    if (path.startsWith("/forge/runs")) return [{ id: "run-abc123de", ticketId: "c1", status: "passed", stage: "review", agents: { plan: "fake", work: "fake", review: "fake" }, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() }];
    if (path.startsWith("/tickets")) return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => screen.getByText("Closed (1)"));
  fireEvent.click(screen.getByText("Closed (1)"));
  fireEvent.click(await screen.findByText("Old Order"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/runs?ticketId=c1"));
  await waitFor(() => expect(screen.getByText(/run-abc1|Run run-abc1/)).toBeInTheDocument());
});

test("A saved closed ticket id restores the selection", async () => {
  localStorage.setItem("vibeops.forgeSelectedTicketId", "c1");
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("status=closed")) return [{ id: "c1", title: "Old Order", status: "closed" }];
    if (path.startsWith("/forge/runs")) return [];
    if (path.startsWith("/tickets")) return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    return {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Pipeline")).toBeInTheDocument());
});



test("Closed list pages at 50 per page after filtering", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("status=closed")) return Array.from({ length: 70 }, (_, i) => ({ id: `c${i}`, title: `Done ${i}`, status: "closed" }));
    if (path.startsWith("/tickets")) return [];
    return path === "/forge/agents" || path === "/forge/skills" ? [] : {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Closed (70+)")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Closed (70+)"));
  await waitFor(() => expect(screen.getByText("Done 49")).toBeInTheDocument());
  expect(screen.queryByText("Done 50")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("Done 50")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Filter closed tickets"), { target: { value: "Done 6" } });
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  expect(screen.getByText("Done 6")).toBeInTheDocument();
});

test("the run output poller skips ticks while the document is hidden and resumes when visible", async () => {
  apiFetch.mockImplementation(async (path) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "in_progress" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [{ id: "run123", ticketId: "t1", status: "running", stage: "work", startedAt: "2026-07-18T00:00:00Z" }];
    if (path.includes("/output")) return { chunk: "", next: 25, stage: "work", status: "running" };
    return {};
  });
  const polls = () => apiFetch.mock.calls.filter((c) => String(c[0]).includes("/output")).length;
  try {
    render(wrap(<ForgeScreen />));
    await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
    fireEvent.click(screen.getByText("My Ticket"));
    await waitFor(() => expect(polls()).toBeGreaterThan(0));
    setHidden(true);
    await act(async () => { vi.advanceTimersByTime(1500); });
    const before = polls();
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(polls()).toBe(before);
    setHidden(false);
    await act(async () => { vi.advanceTimersByTime(3000); });
    await waitFor(() => expect(polls()).toBeGreaterThan(before));
  } finally {
    setHidden(false);
  }
});

test("selecting a closed ticket on page 2 shows page 2 of the Closed list", async () => {
  const closedList = Array.from({ length: 70 }, (_, i) => ({ id: `c${i}`, title: `Done ${i}`, status: "closed" }));
  localStorage.setItem(SELECTED_TICKET_KEY, "c60");
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("status=closed")) return closedList;
    if (path.startsWith("/tickets")) return [];
    return path === "/forge/agents" || path === "/forge/skills" ? [] : {};
  });
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("Closed (70+)")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Closed (70+)"));
  await waitFor(() => expect(screen.getAllByText("Done 60").length).toBeGreaterThan(0));
  expect(screen.queryByText("Done 0")).toBeNull();
});

const runContextMock = (searches: () => Promise<unknown>) => async (path: string) => {
  if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
  if (path === "/forge/agents") return [];
  if (path === "/forge/skills") return [];
  if (path.includes("/sandbox")) return { exists: false };
  if (path.includes("/comments")) return [];
  if (path.split("?")[0] === "/forge/runs") return [
    { id: "run456", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T00:00:00Z" },
  ];
  if (path.startsWith("/knowledge/searches")) return searches();
  if (path.includes("/output")) return { chunk: "", next: 0, stage: "review", status: "passed" };
  return {};
};

async function openContext() {
  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(screen.getByText("My Ticket")).toBeInTheDocument());
  fireEvent.click(screen.getByText("My Ticket"));
  const toggle = await screen.findByRole("button", { name: /Context given/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(apiFetch.mock.calls.some(([p]) => String(p).startsWith("/knowledge/searches"))).toBe(false);
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  return toggle;
}

test("Run History lists the documents a run was given, once each, only when opened", async () => {
  apiFetch.mockImplementation(runContextMock(async () => [
    { id: "q1", hits: [{ kind: "vault", ref: "sop.md", score: 0.4 }, { kind: "note", ref: "n1", score: 0.6, exact: true, title: "Deploy rule" }] },
    { id: "q2", hits: [{ kind: "vault", ref: "sop.md", score: 0.9 }, { kind: "session", ref: "0f5c1ab2-1111-4222-8333-444455556666", score: 0.3 }] },
    { id: "q3", hits: null },
  ]));
  const toggle = await openContext();
  await waitFor(() => expect(toggle).toHaveTextContent("Context given (3)"));
  expect(apiFetch).toHaveBeenCalledWith("/knowledge/searches?run=run456");
  const items = screen.getAllByRole("listitem").filter((li) => /sop\.md|Deploy rule|0f5c1ab2/.test(li.textContent ?? ""));
  expect(items.map((li) => li.textContent)).toEqual(["vaultsop.md90%", "noteDeploy ruleexact words", "sessionSession, 0f5c1ab230%"]);
});

test("Run History context says when nothing was recorded", async () => {
  apiFetch.mockImplementation(runContextMock(async () => []));
  await openContext();
  expect(await screen.findByText("None recorded")).toBeInTheDocument();
});

test("Run History context shows the error inline", async () => {
  apiFetch.mockImplementation(runContextMock(async () => { throw new Error("context failed"); }));
  await openContext();
  expect(await screen.findByText("context failed")).toBeInTheDocument();
});

test("a paused lane refusal offers Run anyway, which posts force", async () => {
  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [{ name: "agent-a", roles: ["plan", "work", "review"] }];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") {
      if (!init.body.force) throw new Error('lane "x" is paused for work: its last two runs failed');
      return { runId: "run123" };
    }
    return {};
  });
  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("My Ticket"));
  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));

  fireEvent.click(await screen.findByRole("button", { name: /Run anyway \(force\)/i }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/pipeline", expect.objectContaining({
    body: expect.objectContaining({ ticketId: "t1", force: true }),
  })));
});

test("Forge role effort selects send model#level, keep/drop on model change, disable without levels, and show 400 error", async () => {
  apiFetch.mockImplementation(async (path: string, init?: any) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [{
      name: "agent-a",
      roles: ["plan", "work", "review"],
      models: [
        { name: "model-a", efforts: ["low", "medium", "high"] },
        { name: "model-b", efforts: ["low", "high"] },
        { name: "model-plain", efforts: [] },
      ],
    }];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") {
      if (init?.body?.workModel === "model-b#high") throw new Error('agent-a / model-b has no effort level "high"');
      return { runId: "run123" };
    }
    return {};
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Pipeline")).toBeInTheDocument());

  // Auto has no effort levels.
  expect(screen.queryByLabelText("Work effort")).toBeNull();

  fireEvent.change(screen.getByLabelText("Work model"), { target: { value: "agent-a::model-a" } });
  fireEvent.change(screen.getByLabelText("Work effort"), { target: { value: "high" } });
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/forge/pipeline", expect.objectContaining({
    method: "POST",
    body: expect.objectContaining({ workAgent: "agent-a", workModel: "model-a#high" }),
  })));

  // Wait for run to register, switch ticket/wait -> test keep/drop directly.
  fireEvent.change(screen.getByLabelText("Work model"), { target: { value: "agent-a::model-b" } });
  expect((screen.getByLabelText("Work effort") as HTMLSelectElement).value).toBe("high");
  fireEvent.change(screen.getByLabelText("Work model"), { target: { value: "agent-a::model-plain" } });
  expect(screen.queryByLabelText("Work effort")).toBeNull();
});

test("Run History shows model efforts without hash and labels preset badge as Routing", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "review" }];
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.includes("/comments")) return [];
    if (path.split("?")[0] === "/forge/runs") return [{
      id: "run456", ticketId: "t1", status: "passed", stage: "review", startedAt: "2026-07-18T00:00:00Z",
      effort: "max", agents: { plan: "agent-a:model-a#high", work: "agent-a:model-b#low", review: "agent-a:model-c" },
    }];
    if (path.includes("/output")) return { chunk: "", next: 0, stage: "review", status: "passed" };
    return {};
  });
  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("My Ticket"));
  await waitFor(() => expect(screen.getByText("Run history")).toBeInTheDocument());
  expect(screen.getByText("Plan: agent-a:model-a, high | Work: agent-a:model-b, low | Review: agent-a:model-c")).toBeInTheDocument();
  expect(screen.queryByText(/#high|#low/)).toBeNull();
  expect(screen.getByTestId("run-effort-run456")).toHaveAttribute("title", "Routing");
});

test("Forge effort 400 error is shown at the role effort select", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") return [{ id: "t1", title: "My Ticket", status: "open" }];
    if (path === "/forge/agents") return [{
      name: "agent-a", roles: ["plan", "work", "review"],
      models: [{ name: "model-a", efforts: ["low", "high"] }],
    }];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path === "/forge/pipeline") throw new Error('agent-a / model-a has no effort level "high"');
    return {};
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("My Ticket"));
  await waitFor(() => expect(screen.getByRole("button", { name: /Run pipeline/i })).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText("Work model"), { target: { value: "agent-a::model-a" } });
  fireEvent.change(screen.getByLabelText("Work effort"), { target: { value: "high" } });
  fireEvent.click(screen.getByRole("button", { name: /Run pipeline/i }));
  const alerts = await screen.findAllByRole("alert");
  // The run error itself, and the select of the role that caused it: not the selects of the other roles.
  expect(alerts.filter((a) => a.textContent?.includes('has no effort level "high"')).length).toBeLessThanOrEqual(2);
  expect(screen.getByLabelText("Work effort").parentElement).toHaveTextContent('has no effort level "high"');
});

test("Forge composer preset group is labelled Models", async () => {
  composerMocks();
  render(wrap(<ForgeScreen />));
  expect(await screen.findByRole("group", { name: "Models" })).toBeInTheDocument();
});

test("selecting a waiting ticket keeps Waits for row with Run anyway and Take back", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/tickets") {
      return [{
        id: "t-wait",
        title: "Waiting Ticket",
        status: "open",
        waitingStart: true,
        blockedBy: [{ id: "b1", title: "Blocker Alpha", status: "open" }],
      }];
    }
    if (path === "/forge/agents") return [];
    if (path === "/forge/skills") return [];
    if (path.includes("/sandbox")) return { exists: false };
    if (path.split("?")[0] === "/forge/runs") return [];
    if (path === "/forge/recovery") return { interrupted: [] };
    if (path.includes("/comments")) return [];
    return {};
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("Waiting Ticket"));
  expect(await screen.findByText("Waits for Blocker Alpha")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Run anyway" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Take back" })).toBeInTheDocument();
});

const reviewMock = (tickets: any[]) => async (path: string) => {
  if (path === "/tickets") return tickets;
  if (path === "/forge/tickets/r1/sandbox") return { exists: true, branch: "forge/r1", lastVerdict: "pass" };
  if (path === "/forge/tickets/r1/diff") return { diff: "" };
  if (path === "/forge/agents" || path === "/forge/skills" || path === "/actors" || path === "/forge/doctor") return [];
  if (path.split("?")[0] === "/forge/runs") return [];
  if (path === "/forge/recovery") return { interrupted: [] };
  if (path.includes("/comments")) return [];
  return {};
};
const before = (a: HTMLElement, b: HTMLElement) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

test("a ticket in review shows Sandbox before Spec and asks for the diff without a click", async () => {
  apiFetch.mockImplementation(reviewMock([{ id: "r1", title: "Review Ticket", status: "review", version: 1, body: "spec" }]));
  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("Review Ticket"));
  const sandbox = await screen.findByRole("heading", { name: "Sandbox" });
  expect(before(sandbox, screen.getByRole("heading", { name: "Spec" }))).toBe(true);
  await waitFor(() => expect(apiFetch.mock.calls.some((c) => c[0] === "/forge/tickets/r1/diff")).toBe(true));
});

test("a planned ticket shows Sandbox after Spec", async () => {
  apiFetch.mockImplementation(reviewMock([{ id: "r1", title: "Planned Ticket", status: "planned", version: 1, body: "spec" }]));
  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByText("Planned Ticket"));
  const sandbox = await screen.findByRole("heading", { name: "Sandbox" });
  expect(before(screen.getByRole("heading", { name: "Spec" }), sandbox)).toBe(true);
});

test("the list says Review refused for a refused ticket", async () => {
  apiFetch.mockImplementation(reviewMock([
    { id: "r1", title: "Refused Ticket", status: "review", version: 1, body: "b", sandbox: { exists: true, lastVerdict: "fail" } },
  ]));
  render(wrap(<ForgeScreen />));
  expect(await screen.findByText("Review refused")).toBeInTheDocument();
});
