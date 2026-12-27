import { beforeEach, expect, test, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const apiFetch = vi.fn();
const openOutsideMock = vi.fn();

vi.mock("../../lib/api.js", () => ({
  api: {
    get: (p: string) => apiFetch(p, { method: "GET" }),
    post: (p: string, b?: unknown) => apiFetch(p, { method: "POST", body: b }),
  },
}));

vi.mock("../Markdown.js", () => ({
  openOutside: (url: string) => openOutsideMock(url),
}));

import { ProgramLine } from "./ProgramLine.js";
import type { ChatProgram } from "../../api/chat.js";

function mount(sessionId = "s1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProgramLine sessionId={sessionId} />
    </QueryClientProvider>,
  );
}

let programs: ChatProgram[];
let outputs: Record<string, string>;

beforeEach(() => {
  programs = [];
  outputs = {};
  apiFetch.mockReset();
  openOutsideMock.mockReset();
  apiFetch.mockImplementation(async (path: string, opts: { method: string }) => {
    if (path === "/chat/sessions/s1/programs" && opts.method === "GET") {
      return { programs };
    }
    const outMatch = /^\/chat\/sessions\/s1\/programs\/([^/]+)\/output$/.exec(path);
    if (outMatch && opts.method === "GET") {
      return { output: outputs[decodeURIComponent(outMatch[1])] ?? "" };
    }
    if (/^\/chat\/sessions\/s1\/programs\/[^/]+\/stop$/.test(path) && opts.method === "POST") {
      return { ok: true };
    }
    throw new Error(`unexpected ${opts.method} ${path}`);
  });
});

test("renders nothing when no program is running", async () => {
  programs = [{ name: "done", command: "npm test", state: "exited", startedAt: Date.now() - 5000, exitCode: 0 }];
  const { container } = mount();
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/programs", { method: "GET" }));
  expect(container.textContent).toBe("");
});

test("renders two lines and handles Open, Output and Stop", async () => {
  const now = Date.now();
  programs = [
    { name: "dev", command: "npm run dev", state: "running", startedAt: now - 4 * 60_000, address: "http://localhost:5173" },
    { name: "watch", command: "npm run watch", state: "running", startedAt: now - 30_000 },
  ];
  outputs.dev = "vite ready at http://localhost:5173";

  mount();

  await screen.findByText(/^4m \d+s, localhost:5173, npm run dev$/);
  expect(screen.getByText(/^\d+s, npm run watch$/)).toBeTruthy();

  const openButtons = screen.getAllByRole("button", { name: "Open" });
  expect(openButtons).toHaveLength(1);
  fireEvent.click(openButtons[0]);
  expect(openOutsideMock).toHaveBeenCalledWith("http://localhost:5173");

  const outputButtons = screen.getAllByRole("button", { name: "Output" });
  fireEvent.click(outputButtons[0]);
  await screen.findByText("vite ready at http://localhost:5173");
  expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/programs/dev/output", { method: "GET" });

  const stopButtons = screen.getAllByRole("button", { name: "Stop" });
  fireEvent.click(stopButtons[1]);
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith("/chat/sessions/s1/programs/watch/stop", { method: "POST", body: undefined });
  });
});
