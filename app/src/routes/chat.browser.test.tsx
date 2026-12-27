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
const apiFetchBlob = vi.fn();
vi.mock("../api/client.js", async (orig) => ({ ...(await (orig() as Promise<object>)), apiFetchBlob: (p: string) => apiFetchBlob(p) }));
vi.mock("../context/project.js", () => ({
  useProject: () => ({ activeProjectId: null, projects: [], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { ChatScreen } from "./chat.js";
import { QuestionList } from "../components/chat/QuestionCard.js";
import { Steps } from "../components/chat/Steps.js";
import { resetChatStore } from "../components/chat/useTurn.js";

beforeEach(() => {
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  apiFetchBlob.mockReset();
});

function Wrap({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const question = {
  id: "q1", sessionId: "s1", turnId: "t1", tool: "browser_act", summary: "Act on https://example.com",
  detail: { kind: "browser", origin: "https://example.com", steps: ["Open https://example.com/login in a new tab", "Click ref12", "Type 14 characters into ref15", "Press Enter"] },
  lastSentence: null, origins: ["https://page.example"], status: "open", answerText: null,
};

test("the browser card shows the steps in words and four buttons, even after foreign text", async () => {
  apiFetch.mockImplementation(async (path: string) => (path === "/chat/sessions/s1/questions" ? { questions: [question] } : {}));
  render(<Wrap><QuestionList sessionId="s1" pending /></Wrap>);

  expect(await screen.findByText(/Act on/)).toHaveTextContent("Act on https://example.com?");
  expect(screen.getByText("Type 14 characters into ref15")).toBeInTheDocument();
  expect(screen.getByText("Press Enter")).toBeInTheDocument();
  for (const name of ["Allow once", "Allow in this chat", "Always allow", "No"]) {
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
  }
});

test.each([
  ["Allow once", "once"],
  ["Allow in this chat", "always"],
  ["Always allow", "everywhere"],
])("%s answers %s", async (label, answer) => {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path === "/chat/sessions/s1/questions") return { questions: [question] };
    if (path === "/chat/questions/q1" && opts?.method === "POST") return { ...question, status: answer };
    return {};
  });
  render(<Wrap><QuestionList sessionId="s1" pending /></Wrap>);
  fireEvent.click(await screen.findByRole("button", { name: label }));
  await waitFor(() => {
    const post = apiFetch.mock.calls.find(([p, o]) => p === "/chat/questions/q1" && o?.method === "POST");
    expect(post![1].body).toEqual({ answer });
  });
});

test("the card of a free model asks about the own data and offers one button for notes, tickets and pages", async () => {
  const own = {
    ...question, tool: "knowledge_search", summary: "knowledge_search {\"query\":\"rules\"}", origins: [],
    detail: { kind: "own-data", input: "knowledge_search {\"query\":\"rules\"}", always: "notes, tickets and browser pages" },
  };
  apiFetch.mockImplementation(async (path: string) => (path === "/chat/sessions/s1/questions" ? { questions: [own] } : {}));
  render(<Wrap><QuestionList sessionId="s1" pending /></Wrap>);
  expect(await screen.findByText("This model is free, and its host may keep what it reads. Let it see your own data?")).toBeInTheDocument();
  expect(screen.getByText("knowledge_search {\"query\":\"rules\"}")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Always in this chat: notes, tickets and browser pages" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
});

test("No takes a reason", async () => {
  apiFetch.mockImplementation(async (path: string) => (path === "/chat/sessions/s1/questions" ? { questions: [question] } : {}));
  render(<Wrap><QuestionList sessionId="s1" pending /></Wrap>);
  fireEvent.click(await screen.findByRole("button", { name: "No" }));
  expect(screen.getByRole("textbox", { name: "Tell it why (optional)" })).toBeInTheDocument();
});

test("the picture of browser_marks is small in the steps and a click makes it large", async () => {
  const name = "marks-0a1b2c3d-0000-4000-8000-123456789abc.png";
  apiFetchBlob.mockResolvedValue(new Blob(["x"], { type: "image/png" }));
  URL.createObjectURL = vi.fn(() => "blob:marks");
  URL.revokeObjectURL = vi.fn();
  render(
    <Steps
      copy="s1"
      steps={[{ id: 1, name: "browser_marks", input: {}, state: "ok", summary: "ok: 3 marks", result: `Annotated screenshot: /tmp/x/${name}\n3 marked element(s).` } as any]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /1 step/ }));
  fireEvent.click(screen.getByRole("button", { name: /Marked the page/ }));

  const small = await screen.findByRole("button", { name: "Show the picture large" });
  expect(apiFetchBlob).toHaveBeenCalledWith(`/chat/sessions/s1/marks/${name}`);
  expect(screen.getByRole("img", { name: "The page with numbered marks" })).toBeInTheDocument();
  fireEvent.click(small);
  expect(screen.getByRole("button", { name: "Show the picture small" })).toBeInTheDocument();
});

test("a missing extension shows one Connect the browser button for Settings", async () => {
  const detail = {
    session: { id: "s1", title: "Chat", model: "sonnet", projectId: null, createdAt: "2026-08-20T00:00:00Z" },
    messages: [{
      id: "m1", role: "assistant", body: "I could not open it.",
      toolCalls: [{ name: "browser_act", input: {}, summary: "no instance", result: "no browser extension is connected. Open the settings and press Connect." }],
      createdAt: "2026-08-20T00:00:01Z",
    }],
  };
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions" && opts?.method === "GET") return { sessions: [detail.session], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1" && opts?.method === "GET") return detail;
    return {};
  });
  render(<Wrap><ChatScreen /></Wrap>);
  fireEvent.click(await screen.findByText("Chat", { selector: "nav span" }));
  expect(await screen.findAllByRole("button", { name: "Connect the browser" })).toHaveLength(1);
});
