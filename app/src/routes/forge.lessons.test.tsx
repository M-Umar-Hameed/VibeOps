import { expect, test, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";

const apiFetch = vi.fn();
vi.mock("../api/client.js", () => ({ apiFetch: (...a: any[]) => apiFetch(...a) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: any) => <a href={typeof to === "string" ? to : "#"}>{children}</a>,
}));

const { mockState } = vi.hoisted(() => ({ mockState: { activeProjectId: null as string | null } }));
vi.mock("../context/project.js", () => ({
  ProjectProvider: ({ children }: any) => children,
  useProject: () => ({ activeProjectId: mockState.activeProjectId, projects: [], setActiveProject: () => {}, refreshProjects: async () => {} }),
}));

import { ForgeScreen } from "./forge.js";
import { ProjectProvider } from "../context/project.js";

const wrap = (ui: any) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ProjectProvider>{ui}</ProjectProvider>
  </QueryClientProvider>
);

const p1 = "11111111-1111-1111-1111-111111111111";
const p2 = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  mockState.activeProjectId = p1;
  apiFetch.mockReset();
  localStorage.clear();
});

test("shows nothing under ticket list when there are no proposed or in-use lessons", async () => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/tickets")) return [];
    if (path.startsWith("/forge/lessons/overview")) {
      return [{ projectId: p1, projectName: "Alpha", proposals: [], inUse: [] }];
    }
    return [];
  });

  render(wrap(<ForgeScreen />));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith(`/forge/lessons/overview?projectId=${p1}`));
  expect(screen.queryByText(/proposed lesson/i)).toBeNull();
  expect(screen.queryByText(/lessons? in use/i)).toBeNull();
});

test("opens lessons list and supports Use, Edit, Discard and Remove", async () => {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.startsWith("/tickets")) return [];
    if (path.startsWith("/forge/lessons/overview")) {
      return [{
        projectId: p1,
        projectName: "Alpha",
        proposals: [
          { index: 0, text: "- Check exports", seen: 3, auto: null, remark: "did not help" },
        ],
        inUse: [
          { index: 0, text: "- Run typecheck", seenAgain: 2, auto: 2 },
        ],
      }];
    }
    if (opts?.method === "POST") return { ok: true };
    return [];
  });

  render(wrap(<ForgeScreen />));
  const link = await screen.findByRole("button", { name: "1 proposed lesson" });
  fireEvent.click(link);

  expect(await screen.findByText("Check exports")).toBeInTheDocument();
  expect(screen.getByText(/seen 3 times/)).toBeInTheDocument();
  expect(screen.getByText(/did not help/)).toBeInTheDocument();
  expect(screen.getByText("Run typecheck")).toBeInTheDocument();
  expect(screen.getByText(/learned by itself, seen 2 times/)).toBeInTheDocument();
  expect(screen.getByText(/seen again since it is used: 2/)).toBeInTheDocument();

  // Edit then Use sends edited text
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const box = screen.getByLabelText("Edit lesson");
  fireEvent.change(box, { target: { value: "Check named exports" } });
  fireEvent.click(screen.getByRole("button", { name: "Use" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/forge/lessons/promote", {
      method: "POST",
      body: { projectId: p1, index: 0, line: "- Check exports", text: "Check named exports" },
    }),
  );

  // Discard
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/forge/lessons/reject", {
      method: "POST",
      body: { projectId: p1, index: 0, line: "- Check exports" },
    }),
  );

  // Remove
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/forge/lessons/remove", {
      method: "POST",
      body: { projectId: p1, index: 0, line: "- Run typecheck" },
    }),
  );
});

test("shows server error beside the row action", async () => {
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.startsWith("/tickets")) return [];
    if (path.startsWith("/forge/lessons/overview")) {
      return [{
        projectId: p1,
        projectName: "Alpha",
        proposals: [{ index: 0, text: "- Full rule", seen: 1, auto: null, remark: null }],
        inUse: [],
      }];
    }
    if (path === "/forge/lessons/promote" && opts?.method === "POST") {
      throw new Error("Remove one first.");
    }
    return [];
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByRole("button", { name: "1 proposed lesson" }));
  const row = (await screen.findByText("Full rule")).closest("div.rounded-lg") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Use" }));
  expect(await within(row).findByText("Remove one first.")).toBeInTheDocument();
});

test("groups lessons by project and sums proposal count when all projects chosen", async () => {
  mockState.activeProjectId = null;
  apiFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/tickets")) return [];
    if (path === "/forge/lessons/overview") {
      return [
        { projectId: p1, projectName: "Alpha", proposals: [{ index: 0, text: "- Rule alpha", seen: 2, auto: null, remark: null }], inUse: [] },
        { projectId: p2, projectName: "Beta", proposals: [{ index: 0, text: "- Rule beta 1", seen: 1, auto: null, remark: null }, { index: 1, text: "- Rule beta 2", seen: 1, auto: null, remark: null }], inUse: [] },
      ];
    }
    return [];
  });

  render(wrap(<ForgeScreen />));
  fireEvent.click(await screen.findByRole("button", { name: "3 proposed lessons" }));
  expect(await screen.findByRole("heading", { name: "Alpha" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Beta" })).toBeInTheDocument();
  expect(screen.getByText("Rule alpha")).toBeInTheDocument();
  expect(screen.getByText("Rule beta 1")).toBeInTheDocument();
  expect(screen.getByText("Rule beta 2")).toBeInTheDocument();
});

test("keeps edit box and row error on the same lesson when positions shift", async () => {
  let shifted = false;
  apiFetch.mockImplementation(async (path: string, opts?: any) => {
    if (path.startsWith("/tickets")) return [];
    if (path.startsWith("/forge/lessons/overview")) {
      const proposals = shifted
        ? [
          { index: 0, text: "- New top lesson", seen: 1, auto: null, remark: null },
          { index: 1, text: "- First lesson", seen: 2, auto: null, remark: null },
          { index: 2, text: "- Second lesson", seen: 3, auto: null, remark: null },
        ]
        : [
          { index: 0, text: "- First lesson", seen: 2, auto: null, remark: null },
          { index: 1, text: "- Second lesson", seen: 3, auto: null, remark: null },
        ];
      return [{ projectId: p1, projectName: "Alpha", proposals, inUse: [] }];
    }
    if (path === "/forge/lessons/promote" && opts?.method === "POST") {
      throw new Error("Limit reached");
    }
    return [];
  });

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ProjectProvider><ForgeScreen /></ProjectProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "2 proposed lessons" }));
  const row2 = (await screen.findByText("Second lesson")).closest("div.rounded-lg") as HTMLElement;
  fireEvent.click(within(row2).getByRole("button", { name: "Edit" }));
  const box = screen.getByLabelText("Edit lesson");
  fireEvent.change(box, { target: { value: "Edited second" } });
  fireEvent.click(within(row2).getByRole("button", { name: "Use" }));
  expect(await within(row2).findByText("Limit reached")).toBeInTheDocument();

  shifted = true;
  await qc.invalidateQueries({ queryKey: ["forge", "lessons"] });
  await screen.findByText("New top lesson");

  // Edit box and error must stay on "Second lesson" (now index 2), not jump to "First lesson" (now index 1)
  expect(screen.getByText("First lesson")).toBeInTheDocument();
  const editRow = screen.getByLabelText("Edit lesson").closest("div.rounded-lg") as HTMLElement;
  expect(within(editRow).getByText("Limit reached")).toBeInTheDocument();
});
