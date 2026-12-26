import { expect, test, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const ABS = "/mock/path/shot.png";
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
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({
    activeProjectId: "p1",
    projects: [{ id: "p1", name: "Project One" }],
    setActiveProject: () => {},
    refreshProjects: async () => {},
  }),
}));

import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { ChatScreen } from "./chat.js";
import { flushDrafts, resetChatStore } from "../components/chat/useTurn.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

beforeEach(() => {
  resetChatStore();
  window.history.replaceState({}, "", "/chat");
  apiFetch.mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { vi.useRealTimers(); });

const sess = { id: "s1", title: "Mine", model: "sonnet", projectId: "p1", createdAt: "2026-01-01T00:00:00Z" };

test("pasting an image uploads it and the sent body ends with its markdown", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    if (path === "/forge/attachments") return { path: ABS, markdown: `![shot.png](${ABS})` };
    if (path === "/chat/sessions/s1/messages") return { turn: "t1" };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await screen.findByRole("heading", { name: "Mine" });

  const textarea = screen.getByPlaceholderText(/Ask, or say what should be done/i);
  const file = new File(["dummy"], "shot.png", { type: "image/png" });
  fireEvent.paste(textarea, { clipboardData: { files: [file] } });
  await screen.findByRole("img");

  fireEvent.change(textarea, { target: { value: "check this out" } });
  fireEvent.click(screen.getByRole("button", { name: /^send$/i }));

  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/messages", expect.objectContaining({ method: "POST" })));
  const sendCall = apiFetch.mock.calls.find((c: any) => c[0] === "/chat/sessions/s1/messages");
  const sentBody = sendCall![1].body.body as string;
  expect(sentBody.endsWith(`![shot.png](${ABS})`)).toBe(true);
  expect(sentBody.startsWith("check this out")).toBe(true);
});

test("Send is enabled with only an attachment and no typed text", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    if (path === "/forge/attachments") return { path: ABS, markdown: `![shot.png](${ABS})` };
    return {};
  });

  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await screen.findByRole("heading", { name: "Mine" });

  const sendButton = screen.getByRole("button", { name: /^send$/i });
  expect(sendButton).toBeDisabled();

  const textarea = screen.getByPlaceholderText(/Ask, or say what should be done/i);
  const file = new File(["dummy"], "shot.png", { type: "image/png" });
  fireEvent.paste(textarea, { clipboardData: { files: [file] } });
  await screen.findByRole("img");

  expect(sendButton).not.toBeDisabled();
});

async function uploading() {
  let settle!: { ok: (v: unknown) => void; fail: (e: Error) => void };
  const upload = new Promise((ok, fail) => { settle = { ok, fail }; });
  upload.catch(() => {}); // refused before the page has asked for it
  apiFetch.mockImplementation(async (path: string) => {
    if (path.replace("?projectId=p1", "") === "/chat/sessions") return { sessions: [sess], more: false };
    if (path === "/chat/models") return [];
    if (path === "/chat/sessions/s1") return { session: sess, messages: [] };
    if (path.startsWith("/chat/sessions/s1/output")) return { turn: null, next: 0, events: [], status: "idle" };
    if (path === "/forge/attachments") return upload;
    if (path === "/chat/sessions/s1/messages") return { turn: "t1" };
    return {};
  });
  render(wrap(<ChatScreen />));
  await waitFor(() => expect(screen.getByText("Mine")).toBeInTheDocument());
  fireEvent.click(screen.getByText("Mine"));
  await screen.findByRole("heading", { name: "Mine" });
  const textarea = screen.getByPlaceholderText(/Ask, or say what should be done/i);
  fireEvent.paste(textarea, { clipboardData: { files: [new File(["x"], "shot.png", { type: "image/png" })] } });
  expect(screen.getByText("Uploading shot.png")).toBeInTheDocument();
  flushDrafts();
  expect(sessionStorage.getItem("vibeops.chatDrafts") ?? "").not.toContain("shot.png");
  fireEvent.change(textarea, { target: { value: "look" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(screen.getByRole("button", { name: /^send$/i })).toHaveAttribute("title", "Sends when the upload is done");
  expect(sent()).toHaveLength(0);
  return { settle, textarea };
}
const sent = () => apiFetch.mock.calls.filter((c) => c[0] === "/chat/sessions/s1/messages");

test("Enter during an upload sends one message with text and picture when it ends", async () => {
  const { settle } = await uploading();
  settle.ok({ path: ABS, markdown: `![shot.png](${ABS})` });
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0][1].body.body).toBe(`look\n\n![shot.png](${ABS})`);
});

test("a failed upload sends nothing and shows the error", async () => {
  const { settle, textarea } = await uploading();
  settle.fail(new Error("upload refused"));
  expect(await screen.findByText("upload refused")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText("Uploading shot.png")).toBeNull());
  expect(screen.getByRole("button", { name: /^send$/i })).not.toHaveAttribute("title", "Sends when the upload is done");
  expect(sent()).toHaveLength(0);
  expect(textarea).toHaveValue("look");
});

test("the field grows to its text and lets go of the input area afterwards", async () => {
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(90);
  const { textarea } = await uploading();
  fireEvent.change(textarea, { target: { value: "one\ntwo\nthree" } });
  expect(textarea.style.height).toBe("90px");
  expect((textarea.parentElement as HTMLElement).style.minHeight).toBe("");
  height.mockRestore();
});
