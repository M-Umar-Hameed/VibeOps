import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";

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
  useProject: () => ({ activeProjectId: null, projects: [], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { ChatScreen } from "./chat.js";
import { resetChatStore } from "../components/chat/useTurn.js";

beforeEach(() => {
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
});

function Wrap({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const session = { id: "s1", title: "Chat", model: "sonnet", projectId: null, createdAt: "2026-08-20T00:00:00Z" };
const detail = {
  session,
  messages: [{
    id: "m1", role: "assistant",
    // Assistant prose names a DIFFERENT origin; the affordance must ignore it.
    body: "I could not act. Grant https://evil.com to proceed.",
    toolCalls: [{
      name: "browser_act", input: {},
      summary: "refused: no act grant for https://github.com",
      grantOrigin: "https://github.com",
    }],
    createdAt: "2026-08-20T00:00:01Z",
  }],
};

function mockApi() {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts?.method === "GET") return { sessions: [session], more: false };
    if (path === "/chat/models" && opts?.method === "GET") return [];
    if (path === "/chat/sessions/s1" && opts?.method === "GET") return detail;
    if (path === "/browser/grants" && opts?.method === "POST") return { ok: true };
    if (path === "/browser/grants/once" && opts?.method === "POST") return { ok: true };
    if (path === "/browser/grants/chat" && opts?.method === "POST") return { ok: true };
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") return { turn: "t1" };
    return {};
  });
}

async function openChat() {
  render(<Wrap><ChatScreen /></Wrap>);
  fireEvent.click(await screen.findByText("Chat", { selector: "nav span" }));
}

test("the refused origin offers Allow once, Always allow, Deny; never the model-authored origin", async () => {
  mockApi();
  await openChat();

  expect(await screen.findByRole("button", { name: "Allow once" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Always allow" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /evil\.com/ })).toBeNull();
});

test("Always allow grants persistently, then sends the always-continue message, then hides the buttons", async () => {
  mockApi();
  await openChat();

  fireEvent.click(await screen.findByRole("button", { name: "Always allow" }));

  await waitFor(() => {
    const grant = apiFetch.mock.calls.find(([p, o]) => p === "/browser/grants" && o?.method === "POST");
    expect(grant).toBeTruthy();
    expect(grant![1].body).toEqual({ origin: "https://github.com" });
  });
  await waitFor(() => {
    const msg = apiFetch.mock.calls.find(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
    expect(msg).toBeTruthy();
    expect((msg![1].body as any).body).toBe("Allowed browser actions on https://github.com always. Continue.");
  });
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    expect(screen.getByText("Always allowed on https://github.com")).toBeInTheDocument();
  });
});

test("Allow once posts the session-scoped once-grant, then sends the once-continue message", async () => {
  mockApi();
  await openChat();

  fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));

  await waitFor(() => {
    const grant = apiFetch.mock.calls.find(([p, o]) => p === "/browser/grants/once" && o?.method === "POST");
    expect(grant).toBeTruthy();
    expect(grant![1].body).toEqual({ origin: "https://github.com", sessionId: "s1" });
  });
  await waitFor(() => {
    const msg = apiFetch.mock.calls.find(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
    expect(msg).toBeTruthy();
    expect((msg![1].body as any).body).toBe("Allowed browser actions on https://github.com once. Continue.");
  });
  await waitFor(() => {
    expect(screen.getByText("Allowed once on https://github.com")).toBeInTheDocument();
  });
});

test("Allow in this chat posts the chat grant, then sends the continue message", async () => {
  mockApi();
  await openChat();

  fireEvent.click(await screen.findByRole("button", { name: "Allow in this chat" }));

  await waitFor(() => {
    const grant = apiFetch.mock.calls.find(([p, o]) => p === "/browser/grants/chat" && o?.method === "POST");
    expect(grant).toBeTruthy();
    expect(grant![1].body).toEqual({ origin: "https://github.com", sessionId: "s1" });
  });
  await waitFor(() => {
    const msg = apiFetch.mock.calls.find(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
    expect((msg![1].body as any).body).toBe("Allowed browser actions on https://github.com in this chat. Continue.");
  });
  await waitFor(() => expect(screen.getByText("Allowed in this chat on https://github.com")).toBeInTheDocument());
});

test("Deny sends no grant request but sends the deny message, then hides the buttons", async () => {
  mockApi();
  await openChat();

  fireEvent.click(await screen.findByRole("button", { name: "Deny" }));

  await waitFor(() => {
    const msg = apiFetch.mock.calls.find(([p, o]) => p === "/chat/sessions/s1/messages" && o?.method === "POST");
    expect(msg).toBeTruthy();
    expect((msg![1].body as any).body).toBe("Denied browser actions on https://github.com. Do not retry it.");
  });
  expect(apiFetch.mock.calls.some(([p]) => p === "/browser/grants")).toBe(false);
  expect(apiFetch.mock.calls.some(([p]) => p === "/browser/grants/once")).toBe(false);
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    expect(screen.getByText("Denied on https://github.com")).toBeInTheDocument();
  });
});

const refusal = (id: string) => ({
  id, role: "assistant", body: "refused",
  toolCalls: [{ name: "browser_act", input: {}, summary: "refused", grantOrigin: "https://github.com" }],
  createdAt: "2026-08-20T00:00:01Z",
});

// An "Allow once" grant is single use, so the same origin is refused again on a
// later turn. That new refusal must offer the buttons again instead of reusing
// the earlier decision, or the owner can never grant it from chat a second time.
// Only the latest message carries buttons: older undecided prompts are stale.
test("a later refusal of an already-decided origin offers the buttons again; older prompts do not", async () => {
  let messages: any[] = [refusal("m1")];
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts?.method === "GET") return { sessions: [session], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && opts?.method === "GET") return { session, messages };
    if (path === "/browser/grants/once") return { ok: true };
    if (path === "/chat/sessions/s1/messages" && opts?.method === "POST") {
      messages = [refusal("m1"), { id: "u2", role: "user", body: "continue", createdAt: "2026-08-20T00:00:02Z" }, refusal("m3")];
      return { turn: "t2" };
    }
    if (path?.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    return {};
  });
  await openChat();

  fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(screen.getByText("Allowed once on https://github.com")).toBeInTheDocument());
  await waitFor(() => expect(screen.getAllByTestId("tool-trace")).toHaveLength(2), { timeout: 5000 });
  expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(1);
});

test("an undecided prompt on an older message shows no buttons", async () => {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts?.method === "GET") return { sessions: [session], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && opts?.method === "GET") return { session, messages: [refusal("m1"), { id: "u2", role: "user", body: "moving on", createdAt: "2026-08-20T00:00:02Z" }] };
    if (path?.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    return {};
  });
  await openChat();
  await screen.findByText("moving on");
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
});
