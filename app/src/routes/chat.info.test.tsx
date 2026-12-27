import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../lib/api.js", () => ({
  api: {
    get: (p: string) => apiFetch(p, { method: "GET" }),
    post: (p: string, b?: unknown) => apiFetch(p, { method: "POST", body: b }),
    patch: (p: string, b?: unknown) => apiFetch(p, { method: "PATCH", body: b }),
    del: (p: string, b?: unknown) => apiFetch(p, { method: "DELETE", body: b }),
  },
}));
vi.mock("../context/project.js", () => ({
  useProject: () => ({
    activeProjectId: "p1",
    projects: [{ id: "p1", name: "Shop", repoPath: "/repo/shop" }],
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

import { ChatScreen } from "./chat.js";
import { InfoLine } from "../components/chat/InfoLine.js";
import { ContextRing } from "../components/chat/ContextRing.js";
import { SummaryLine } from "../components/chat/SummaryLine.js";
import { resetChatStore } from "../components/chat/useTurn.js";

const roster = [{
  agent: "agent-a",
  toolCapable: true,
  models: [{ name: "model-a", efforts: ["low", "high"] }],
}];
const at = "2026-01-01T00:00:01Z";
const sess = { id: "s1", title: "Info chat", model: "agent-a::model-a#high", projectId: "p1", freedom: "ask", createdAt: at };

const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

let detail: any;
let compactHandler: () => Promise<any>;

beforeEach(() => {
  resetChatStore();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/chat?s=s1");
  detail = { session: sess, messages: [], more: false, running: false, turn: null };
  compactHandler = async () => ({ ok: true, count: 2 });
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: any) => {
    if (path === "/chat/models") return roster;
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts.method === "GET") {
      return { sessions: [{ ...sess, updatedAt: at, running: false, last: null }], more: false };
    }
    if (path === "/chat/sessions/s1" && opts.method === "GET") return detail;
    if (path === "/chat/sessions/s1/compact" && opts.method === "POST") return compactHandler();
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: "t1", status: "running", next: 0, events: [] };
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
});

test("InfoLine shows all numbers, opens and closes details, and formats low and high tok/s", () => {
  const { unmount } = render(
    <InfoLine
      meta={{
        status: "ok",
        ms: 42_000,
        model: "model-a#high",
        cost: 25_000,
        lane: "sdk",
        use: { in: 1200, cached: 800, out: 240, firstMs: 1500, genMs: 10_000, waitMs: 3000 },
      }}
      stepCount={3}
    />,
  );
  const toggle = screen.getByRole("button", { name: "42 s, 24 tok/s, model-a high" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Read new")).toBeNull();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Read new")).toBeInTheDocument();
  expect(screen.getByText("1,200")).toBeInTheDocument();
  expect(screen.getByText("From the cache")).toBeInTheDocument();
  expect(screen.getByText("800")).toBeInTheDocument();
  expect(screen.getByText("Written")).toBeInTheDocument();
  expect(screen.getByText("240")).toBeInTheDocument();
  expect(screen.getByText("First sign after")).toBeInTheDocument();
  expect(screen.getByText("2 s")).toBeInTheDocument();
  expect(screen.getByText("Waited for you")).toBeInTheDocument();
  expect(screen.getByText("3 s")).toBeInTheDocument();
  expect(screen.getByText("Cost")).toBeInTheDocument();
  expect(screen.getByText("$0.03")).toBeInTheDocument();
  expect(screen.getByText("Steps")).toBeInTheDocument();
  expect(screen.getByText("3")).toBeInTheDocument();
  expect(screen.getByText("Lane")).toBeInTheDocument();
  expect(screen.getByText("sdk")).toBeInTheDocument();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Read new")).toBeNull();
  unmount();

  // Only the time: no button, no zero/dash placeholders.
  render(<InfoLine meta={{ status: "ok", ms: 7000 }} />);
  expect(screen.getByText("7 s")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByText("0")).toBeNull();
  expect(screen.queryByText("-")).toBeNull();
});

test("InfoLine formats tokens per second with one decimal below 10 and hides zero cost", () => {
  render(
    <InfoLine
      meta={{
        status: "ok",
        ms: 5000,
        model: "model-b#low",
        cost: 0,
        use: { out: 25, genMs: 10_000 },
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "5 s, 2.5 tok/s, model-b low" }));
  expect(screen.getByText("Written")).toBeInTheDocument();
  expect(screen.queryByText("Cost")).toBeNull();
  expect(screen.queryByText("Read new")).toBeNull();
  expect(screen.queryByText("From the cache")).toBeNull();
});

test("ContextRing renders at 20 percent, switches to amber at 85 percent, and hides without window", () => {
  const { rerender } = render(wrap(<ContextRing sessionId="s1" context={40_000} windowSize={200_000} messageCount={4} pending={false} />));
  const btn20 = screen.getByRole("button", { name: "40,000 of 200,000 tokens in the window" });
  expect(btn20).toHaveAttribute("title", "40,000 of 200,000 tokens in the window");
  const arc20 = btn20.querySelectorAll("circle")[1];
  expect(arc20.getAttribute("class")).toContain("stroke-outline");
  expect(btn20.querySelector("svg")?.getAttribute("style")).toBeNull();

  rerender(wrap(<ContextRing sessionId="s1" context={170_000} windowSize={200_000} messageCount={4} pending={false} />));
  const btn85 = screen.getByRole("button", { name: "170,000 of 200,000 tokens in the window" });
  expect(btn85.querySelectorAll("circle")[1].getAttribute("class")).toContain("stroke-primary-fixed-dim");

  rerender(wrap(<ContextRing sessionId="s1" context={40_000} windowSize={undefined} messageCount={8} pending={false} />));
  expect(screen.queryByRole("button")).toBeNull();
});

test("ContextRing compact menu runs POST /compact and displays refusals inline", async () => {
  render(wrap(<ContextRing sessionId="s1" context={41_000} windowSize={200_000} messageCount={8} pending={false} />));
  const ring = screen.getByRole("button", { name: "41,000 of 200,000 tokens in the window" });
  fireEvent.click(ring);
  fireEvent.click(screen.getByRole("menuitem", { name: "Summarise older messages" }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/compact", { method: "POST", body: {} }));

  compactHandler = async () => { throw new Error("a turn is already running for this session"); };
  fireEvent.click(ring);
  fireEvent.click(screen.getByRole("menuitem", { name: "Summarise older messages" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("a turn is already running for this session");
});

test("ContextRing menu stays closed when there are six messages or a turn runs", () => {
  const { rerender } = render(wrap(<ContextRing sessionId="s1" context={41_000} windowSize={200_000} messageCount={6} pending={false} />));
  fireEvent.click(screen.getByRole("button", { name: "41,000 of 200,000 tokens in the window" }));
  expect(screen.queryByRole("menu")).toBeNull();

  rerender(wrap(<ContextRing sessionId="s1" context={41_000} windowSize={200_000} messageCount={8} pending={true} />));
  fireEvent.click(screen.getByRole("button", { name: "41,000 of 200,000 tokens in the window" }));
  expect(screen.queryByRole("menu")).toBeNull();
});

test("SummaryLine starts closed and toggles summary text on click", () => {
  render(<SummaryLine count={12} body="Goal: build the feature." />);
  const toggle = screen.getByRole("button", { name: /12 messages summarised/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Goal: build the feature.")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Goal: build the feature.")).toBeInTheDocument();
});

test("chat screen shows one quiet control row with accessible names, ring, summary, and Send turns into Stop", async () => {
  detail = {
    session: sess,
    messages: [
      { id: "m1", role: "user", body: "one", createdAt: at },
      { id: "m2", role: "assistant", body: "two", createdAt: at, meta: { status: "ok" } },
      { id: "m3", role: "user", body: "three", createdAt: at },
      { id: "m4", role: "assistant", body: "four", createdAt: at, meta: { status: "ok" } },
      { id: "m5", role: "user", body: "five", createdAt: at },
      { id: "m6", role: "assistant", body: "six", createdAt: at, meta: { status: "ok" } },
      { id: "m7", role: "user", body: "seven", createdAt: at },
      {
        id: "m8",
        role: "assistant",
        body: "eight",
        createdAt: at,
        meta: { status: "ok", use: { context: 41_000, window: 200_000 } },
      },
      { id: "sum1", role: "assistant", body: "Earlier summary text", createdAt: at, meta: { status: "ok", summary: { upTo: "m2", count: 2 } } },
    ],
    more: false,
    running: false,
    turn: null,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ChatScreen />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("button", { name: /2 messages summarised/ })).toBeInTheDocument();

  const attach = screen.getByRole("button", { name: "Attach a file" });
  const row = attach.parentElement!.parentElement!;
  expect(within(row).getByLabelText("Agent")).toBeInTheDocument();
  expect(within(row).getByLabelText("Effort")).toBeInTheDocument();
  expect(within(row).getByLabelText("Freedom")).toBeInTheDocument();
  expect(within(row).getByRole("button", { name: "41,000 of 200,000 tokens in the window" })).toBeInTheDocument();
  const send = within(row).getByRole("button", { name: "Send" });
  expect(send).toHaveAttribute("title", "Enter sends, Shift+Enter new line");
  expect(screen.getByPlaceholderText("Ask, or say what should be done")).toBeInTheDocument();

  // While running, Send turns into Stop.
  detail = { ...detail, running: true, turn: "t1" };
  await qc.invalidateQueries({ queryKey: ["chat", "session", "s1"] });
  expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
});
