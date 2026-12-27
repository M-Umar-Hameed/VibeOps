import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { setHidden } from "../test/visibility.js";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("../api/projects.js", () => ({ projects: { list: vi.fn(async () => [{ id: "p1", key: "k", name: "Proj" }]), create: vi.fn() } }));
vi.mock("../api/actors.js", () => ({ actors: { list: vi.fn(async () => []) } }));
vi.mock("../api/tickets.js", () => ({ tickets: { create: vi.fn() } }));
const nav = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => nav }));

import { CreateScreen } from "./create.js";
const wrap = (ui: any) => <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>;

beforeEach(() => {
  localStorage.clear();
  apiFetch.mockReset();
  nav.mockReset();
  // shouldAdvanceTime: waitFor polls on real timers; frozen clocks deadlock it.
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

test("evaluate posts the prompt and console renders polled chunks", async () => {
  let pollCount = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) {
      pollCount++;
      if (pollCount === 1) return { chunk: "believer thinking...", next: 10, status: "running" };
      if (pollCount === 2) return { chunk: "investor analyzing...", next: 20, status: "running" };
      return { chunk: "", next: 20, status: "running" };
    }
    if (path === "/council/c1") return { status: "running", round: 1 };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));

  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/evaluate", {
    method: "POST", body: { prompt: "Build a thing", projectId: "p1" },
  }));

  expect(document.querySelector("[data-testid='virtuoso']")).toBeNull();
  fireEvent.click(await screen.findByText(/Show console/i));

  await waitFor(() => expect(screen.getByText("believer thinking...")).toBeInTheDocument());

  await act(async () => { vi.advanceTimersByTime(1000); });

  await waitFor(() => {
    const consoleEl = document.querySelector("[data-testid='virtuoso']");
    expect(consoleEl?.textContent).toBe("believer thinking...investor analyzing...");
  });
});

test("awaiting-answers renders the questions and Submit posts { answers } in order", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return { status: "awaiting-answers", round: 1, questions: ["What is the budget?", "Who is the audience?"] };
    }
    if (path === "/council/c1/answers") return { ok: true };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/evaluate", expect.anything()));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText("What is the budget?")).toBeInTheDocument(), { timeout: 6000 });
  expect(screen.getByText("Who is the audience?")).toBeInTheDocument();
  expect(document.querySelector("[data-testid='virtuoso']")).toBeNull();
  expect(screen.getByText(/Show console/i)).toBeInTheDocument();
  expect(screen.queryByLabelText("Expand spec")).toBeNull();

  const inputs = screen.getAllByRole("textbox");
  fireEvent.change(inputs[0], { target: { value: "10k" } });
  fireEvent.change(inputs[1], { target: { value: "Developers" } });
  fireEvent.click(screen.getByText(/Submit answers/i));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/c1/answers", {
    method: "POST", body: { answers: ["10k", "Developers"] },
  }));
});

test("awaiting-answers renders the chairman spec with the questions and Expand opens the overlay", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return { status: "awaiting-answers", round: 1, rating: 7, decision: "GO", questions: ["What is the budget?"], spec: "Chairman reasoning: personas argued from wrong premise." };
    }
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/evaluate", expect.anything()));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText("What is the budget?")).toBeInTheDocument(), { timeout: 6000 });
  expect(screen.getByText(/personas argued from wrong premise/)).toBeInTheDocument();

  fireEvent.click(screen.getByLabelText("Expand spec"));
  expect(screen.getByRole("dialog")).toHaveAttribute("aria-label", "Spec");
});

test("decided GO renders spec and Create ticket posts { projectId } then navigates", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return { status: "decided", round: 1, rating: 8, decision: "GO", questions: [], title: "Ship it", spec: "# Spec\nDo the thing.", believer: "**Great idea", investor: "Costly but fine", skeptic: "Meh" };
    }
    if (path === "/council/c1/create-ticket") return { id: "t9" };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));
  await waitFor(() => expect(localStorage.getItem("vibeops.activeCouncilId")).toBe("c1"));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText(/Do the thing/)).toBeInTheDocument(), { timeout: 6000 });
  expect(screen.getByText("GO")).toBeInTheDocument();
  expect(screen.getByText("8/10")).toBeInTheDocument();
  expect(screen.getByText("Great idea")).toBeInTheDocument();
  expect(screen.getByText("Costly but fine")).toBeInTheDocument();
  expect(screen.getByText("Meh")).toBeInTheDocument();

  fireEvent.click(screen.getByText(/Create ticket/i));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/c1/create-ticket", {
    method: "POST", body: { projectId: "p1", requiresVerification: false },
  }));
  await waitFor(() => expect(nav).toHaveBeenCalledWith({ to: "/tickets/$id", params: { id: "t9" } }));
  await waitFor(() => expect(localStorage.getItem("vibeops.activeCouncilId")).toBeNull());
});

test("NEEDS-INFO shows the Create-anyway checkbox and posts force: true when checked", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return { status: "decided", round: 1, rating: 4, decision: "NEEDS-INFO", questions: [], title: "Maybe", spec: "# Spec\nUnclear." };
    }
    if (path === "/council/c1/create-ticket") return { id: "t9" };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText(/Create anyway/i)).toBeInTheDocument(), { timeout: 6000 });

  const createBtn = screen.getByText(/Create ticket/i);
  expect(createBtn).toBeDisabled();

  fireEvent.click(screen.getByLabelText(/Create anyway/i));
  fireEvent.click(createBtn);

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/c1/create-ticket", {
    method: "POST", body: { projectId: "p1", requiresVerification: false, force: true },
  }));
});

test("stored councilId reattaches on mount and resumes output polling", async () => {
  localStorage.setItem("vibeops.activeCouncilId", "c9");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/c9") return { status: "running", round: 1 };
    if (path.startsWith("/council/c9/output")) return { chunk: "resumed chunk", next: 13, status: "running" };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/c9"));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(expect.stringMatching(/^\/council\/c9\/output/)));

  fireEvent.click(await screen.findByText(/Show console/i));
  await waitFor(() => expect(screen.getByText("resumed chunk")).toBeInTheDocument());
});

test("stored councilId pointing at consumed session clears the key", async () => {
  localStorage.setItem("vibeops.activeCouncilId", "c9");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/c9") return { status: "consumed", round: 1 };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => expect(localStorage.getItem("vibeops.activeCouncilId")).toBeNull());
  expect(screen.getByPlaceholderText(/Describe the idea/i)).toBeInTheDocument(); // idle form intact
});

test("persona markdown renders with no literal asterisk or hash characters", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return {
        status: "decided", round: 1, rating: 8, decision: "GO", questions: [], title: "T", spec: "plain spec",
        believer: "### Upside\n**bold** claim\n- item one\n1. first point",
        investor: "fine", skeptic: "fine too",
      };
    }
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText("Upside")).toBeInTheDocument(), { timeout: 6000 });

  expect(screen.getByText("bold").tagName).toBe("STRONG");
  expect(screen.getByText("item one").closest("ul")).not.toBeNull();
  expect(screen.getByText("first point").closest("ol")).not.toBeNull();
  expect(document.body.textContent).not.toContain("**");
  expect(document.body.textContent).not.toContain("###");
});

test("expand opens wide reading view for a card and collapse returns to grid", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return {
        status: "decided", round: 1, rating: 8, decision: "GO", questions: [], title: "T", spec: "the spec text",
        believer: "believer body", investor: "investor body", skeptic: "skeptic body",
      };
    }
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText("believer body")).toBeInTheDocument(), { timeout: 6000 });

  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByLabelText("Expand Believer"));
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveAttribute("aria-label", "Believer");
  expect(dialog.textContent).toContain("believer body");

  expect(dialog.tagName).toBe("DIALOG");
  expect(dialog).toHaveAttribute("open");
  // Esc in the browser fires cancel on a modal dialog.
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByLabelText("Expand Believer"));
  fireEvent.click(screen.getByLabelText("Collapse"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("believer body")).toBeInTheDocument();

  fireEvent.click(screen.getByLabelText("Expand spec"));
  expect(screen.getByRole("dialog")).toHaveAttribute("aria-label", "Spec");
});

test("all personas populated while running shows chairman deliberating, verdict replaces it", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall <= 1) return { status: "running", round: 1 };
      if (statusCall === 2) return { status: "running", round: 1, believer: "b", investor: "i", skeptic: "s" };
      return { status: "decided", round: 1, rating: 8, decision: "GO", questions: [], title: "T", spec: "spec", believer: "b", investor: "i", skeptic: "s" };
    }
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await waitFor(() => expect(screen.getByText(/The council is at work/i)).toBeInTheDocument());

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText(/The chairman is deciding/i)).toBeInTheDocument(), { timeout: 6000 });
  expect(screen.queryByText(/The council is at work/i)).toBeNull();

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText("GO")).toBeInTheDocument(), { timeout: 6000 });
  expect(screen.queryByText(/The chairman is deciding/i)).toBeNull();
});

test("session list renders each session with status and round; awaiting is distinguishable", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "a1", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "alpha idea" },
      { id: "a2", status: "awaiting-answers", round: 2, startedAt: "2026-08-01T00:00:00Z", promptPreview: "beta idea" },
      { id: "a3", status: "decided", round: 3, startedAt: "2026-08-01T00:00:00Z", promptPreview: "gamma idea" },
    ];
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("alpha idea")).toBeInTheDocument());
  expect(screen.getByText("beta idea")).toBeInTheDocument();
  expect(screen.getByText("gamma idea")).toBeInTheDocument();
  expect(screen.getByText("Running")).toBeInTheDocument();
  expect(screen.getByText("Awaiting answers")).toBeInTheDocument();
  expect(screen.getByText("R2")).toBeInTheDocument();
  // awaiting row carries an explicit "Answer" affordance
  expect(screen.getByText("Answer")).toBeInTheDocument();
});

test("old sessions fold behind Show all: live ones and the three newest others show; a failed mark is red", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "n1", status: "running", round: 1, startedAt: "2026-08-06T00:00:00Z", promptPreview: "live one" },
      { id: "o1", status: "decided", round: 1, startedAt: "2026-08-05T00:00:00Z", promptPreview: "old one" },
      { id: "o2", status: "failed", round: 1, startedAt: "2026-08-04T00:00:00Z", promptPreview: "old two" },
      { id: "o3", status: "decided", round: 1, startedAt: "2026-08-03T00:00:00Z", promptPreview: "old three" },
      { id: "o4", status: "stopped", round: 1, startedAt: "2026-08-02T00:00:00Z", promptPreview: "old four" },
      { id: "o5", status: "decided", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "old five" },
    ];
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("live one")).toBeInTheDocument());
  expect(screen.getByText("old three")).toBeInTheDocument();
  expect(screen.queryByText("old four")).toBeNull();
  expect(screen.getByText("Failed").className).toContain("text-error");

  fireEvent.click(screen.getByRole("button", { name: "Show all 6" }));
  expect(screen.getByText("old four")).toBeInTheDocument();
  expect(screen.getByText("old five")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
});

test("awaiting-answers session reopens from the list and answers submit", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "c5", status: "awaiting-answers", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "reopen me" },
    ];
    if (path === "/council/c5") return { status: "awaiting-answers", round: 1, rating: 6, decision: "NEEDS-INFO", questions: ["Budget?"], spec: "s" };
    if (path === "/council/c5/answers") return { ok: true };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("reopen me")).toBeInTheDocument());
  fireEvent.click(screen.getByText("reopen me"));
  await waitFor(() => expect(screen.getByText("Budget?")).toBeInTheDocument());
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "10k" } });
  fireEvent.click(screen.getByText(/Submit answers/i));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/c5/answers", {
    method: "POST", body: { answers: ["10k"] },
  }));
});

test("fourth council attempt is blocked with a message naming the active sessions", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "x1", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "first" },
      { id: "x2", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "second" },
      { id: "x3", status: "awaiting-answers", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "third" },
    ];
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  await waitFor(() => expect(screen.getByText("first")).toBeInTheDocument());
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "a new idea here" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));
  await waitFor(() => expect(screen.getByText(/Finish or answer one first/i)).toBeInTheDocument());
  expect(screen.getByText(/"first".*"second".*"third"/)).toBeInTheDocument();
  expect(apiFetch).not.toHaveBeenCalledWith("/council/evaluate", expect.anything());
});

test("persona panels are labeled with the round they belong to", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [];
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      return { status: "decided", round: 3, rating: 8, decision: "GO", questions: [], title: "T", spec: "spec",
               believer: "b", investor: "i", skeptic: "s" };
    }
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));
  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText(/Round 3 positions/i)).toBeInTheDocument(), { timeout: 6000 });
});

test("running session keeps the session list visible and shows New council", async () => {
  localStorage.setItem("vibeops.activeCouncilId", "c1");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "c1", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "live idea" },
    ];
    if (path === "/council/c1") return { status: "running", round: 1 };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("live idea")).toBeInTheDocument());
  await waitFor(() => expect(screen.getByText("The council is at work")).toBeInTheDocument());
  expect(screen.getByText("Sessions")).toBeInTheDocument();
  expect(screen.getByText("New council")).toBeInTheDocument();
});

test("New council returns to the Idea form and issues no cancel request", async () => {
  localStorage.setItem("vibeops.activeCouncilId", "c1");
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "c1", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "live idea" },
    ];
    if (path === "/council/c1") return { status: "running", round: 1 };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("New council")).toBeInTheDocument());
  fireEvent.click(screen.getByText("New council"));
  await waitFor(() => expect(screen.getByPlaceholderText(/Describe the idea/i)).toBeInTheDocument());
  const calledPaths = apiFetch.mock.calls.map((c: any[]) => String(c[0]));
  expect(calledPaths.some((p) => /answers|create-ticket|cancel|stop|delete/i.test(p))).toBe(false);
});

test("session view can open a different session from the list and the first stays reachable", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "a1", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "alpha idea" },
      { id: "b2", status: "awaiting-answers", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "beta idea" },
    ];
    if (path === "/council/a1") return { status: "running", round: 1 };
    if (path.startsWith("/council/a1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/b2") return { status: "awaiting-answers", round: 1, rating: 5, decision: "NEEDS-INFO", questions: ["Budget?"], spec: "s" };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("alpha idea")).toBeInTheDocument());
  fireEvent.click(screen.getByText("alpha idea"));
  await waitFor(() => expect(screen.getByText("The council is at work")).toBeInTheDocument());
  // switch directly to B via the always-rendered list
  fireEvent.click(screen.getByText("beta idea"));
  await waitFor(() => expect(screen.getByText("Budget?")).toBeInTheDocument());
  // A still reachable from the list
  fireEvent.click(screen.getByText("alpha idea"));
  await waitFor(() => expect(screen.getByText("The council is at work")).toBeInTheDocument());
});

test("awaiting-answers stays distinguishable in the list while another session is open", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [
      { id: "a1", status: "running", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "alpha idea" },
      { id: "b2", status: "awaiting-answers", round: 2, startedAt: "2026-08-01T00:00:00Z", promptPreview: "beta idea" },
    ];
    if (path === "/council/a1") return { status: "running", round: 1 };
    if (path.startsWith("/council/a1/output")) return { chunk: "", next: 0, status: "running" };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("alpha idea")).toBeInTheDocument());
  fireEvent.click(screen.getByText("alpha idea"));
  await waitFor(() => expect(screen.getByText("The council is at work")).toBeInTheDocument());
  expect(screen.getByText("Awaiting answers")).toBeInTheDocument();
  expect(screen.getByText("Answer")).toBeInTheDocument();
  expect(screen.getByText("R2")).toBeInTheDocument();
});

test("a failed status poll retries with backoff, shows a reconnecting note, and recovers", async () => {
  let statusCall = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") {
      statusCall++;
      if (statusCall === 1) return { status: "running", round: 1 };
      if (statusCall <= 3) throw new Error("cannot reach server: Failed to fetch");
      return { status: "awaiting-answers", round: 1, questions: ["What is the budget?"] };
    }
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/evaluate", expect.anything()));

  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText(/Reconnecting/i)).toBeInTheDocument(), { timeout: 6000 });
  await act(async () => { vi.advanceTimersByTime(1000); });
  await act(async () => { vi.advanceTimersByTime(2000); });
  await waitFor(() => expect(screen.getByText("What is the budget?")).toBeInTheDocument(), { timeout: 6000 });
  expect(screen.queryByText(/Reconnecting/i)).toBeNull();
});

test("Convene council sits in a sticky action bar", async () => {
  apiFetch.mockImplementation(async () => ({}));
  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  const btn = screen.getByRole("button", { name: "Convene council" });
  expect(btn.closest(".sticky")).not.toBeNull();
});

test("Convene council says why it is greyed out: no idea, then no project", async () => {
  apiFetch.mockImplementation(async () => ({}));
  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  expect(screen.getByRole("button", { name: "Convene council" })).toHaveAttribute("title", "Describe the idea first");
  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  expect(screen.getByRole("button", { name: "Convene council" })).toHaveAttribute("title", "Choose a project first");
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  expect(screen.getByRole("button", { name: "Convene council" })).not.toHaveAttribute("title");
});

test("the council pollers skip ticks while the document is hidden and resume when visible", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1") return { status: "running", round: 1 };
    return {};
  });
  const polls = () => apiFetch.mock.calls.filter((c) => String(c[0]).startsWith("/council/c1")).length;
  try {
    render(wrap(<CreateScreen />));
    await waitFor(() => screen.getByText("Proj"));
    fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
    fireEvent.click(screen.getByText(/Convene council/i));
    await waitFor(() => expect(polls()).toBeGreaterThan(0));
    setHidden(true);
    await act(async () => { vi.advanceTimersByTime(3000); });
    const before = polls();
    await act(async () => { vi.advanceTimersByTime(10000); });
    expect(polls()).toBe(before);
    setHidden(false);
    await act(async () => { vi.advanceTimersByTime(3000); });
    await waitFor(() => expect(polls()).toBeGreaterThan(before));
  } finally {
    setHidden(false);
  }
});

test("session view offers Stop, and the sessions list refreshes at once on start and on stop", async () => {
  let listCalls = 0;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council/evaluate") return { councilId: "c1" };
    if (path === "/council") { listCalls++; return []; }
    if (path.startsWith("/council/c1/output")) return { chunk: "", next: 0, status: "running" };
    if (path === "/council/c1/stop") return { status: "stopped" };
    if (path === "/council/c1") return { status: "running", round: 1 };
    return {};
  });

  render(wrap(<CreateScreen />));
  await waitFor(() => screen.getByText("Proj"));
  await waitFor(() => expect(listCalls).toBeGreaterThan(0));
  const beforeStart = listCalls;

  fireEvent.change(screen.getByPlaceholderText(/Describe the idea/i), { target: { value: "Build a thing" } });
  fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "p1" } });
  fireEvent.click(screen.getByText(/Convene council/i));

  await waitFor(() => expect(listCalls).toBeGreaterThan(beforeStart));
  const afterStart = listCalls;

  fireEvent.click(await screen.findByRole("button", { name: /stop session/i }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/c1/stop", expect.objectContaining({ method: "POST" })));
  await waitFor(() => expect(screen.getByText("Session stopped")).toBeInTheDocument());
  expect(listCalls).toBeGreaterThan(afterStart);
});

test("a failed session shows its cause and resumes from the view", async () => {
  let resumed = false;
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [{ id: "f1", status: "failed", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "failed idea" }];
    if (path === "/council/f1/resume") { resumed = true; return { ok: true }; }
    if (path === "/council/f1") return resumed ? { status: "running", round: 1 } : { status: "failed", round: 1, error: "believer failed: lane exploded" };
    if (path.startsWith("/council/f1/output")) return { chunk: "", next: 0, status: "running" };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("failed idea")).toBeInTheDocument());
  fireEvent.click(screen.getByText("failed idea"));
  await waitFor(() => expect(screen.getByText("believer failed: lane exploded")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/council/f1/resume", expect.objectContaining({ method: "POST" })));
  await waitFor(() => expect(screen.getByText("The council is at work")).toBeInTheDocument());
});

test("a refused resume shows the server's reason in the failed view", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === "/council") return [{ id: "f2", status: "failed", round: 1, startedAt: "2026-08-01T00:00:00Z", promptPreview: "full idea" }];
    if (path === "/council/f2/resume") throw new Error("too many active council sessions");
    if (path === "/council/f2") return { status: "failed", round: 1 };
    return {};
  });
  render(wrap(<CreateScreen />));
  await waitFor(() => expect(screen.getByText("full idea")).toBeInTheDocument());
  fireEvent.click(screen.getByText("full idea"));
  await waitFor(() => expect(screen.getByText("Council run failed.")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await waitFor(() => expect(screen.getByText("too many active council sessions")).toBeInTheDocument());
});
