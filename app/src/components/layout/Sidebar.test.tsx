import { beforeEach, expect, test, vi } from "vitest";
import { render, screen, within, fireEvent, waitFor } from "@testing-library/react";

vi.mock("../../lib/api.js", () => ({ 
  api: { get: vi.fn(async () => ({})), post: vi.fn(async () => ({})), patch: vi.fn(async () => ({})) } 
}));

vi.mock("../../api/projects.js", () => ({ 
  projects: { list: vi.fn(async () => []), create: vi.fn() } 
}));

vi.mock("../../lib/native-dialog.js", () => ({ 
  dialogAvailable: vi.fn(async () => false), pickFolder: vi.fn() 
}));

const shown = vi.hoisted(() => ({ projects: [] as { id: string; name: string; repoPath: string | null }[], active: null as string | null }));
vi.mock("../../context/project.js", () => ({
  useProject: () => ({ projects: shown.projects, activeProjectId: shown.active, setActiveProject: vi.fn(), refreshProjects: vi.fn() }),
  ProjectProvider: (p: any) => <div>{p.children}</div>
}));

vi.mock("@tanstack/react-router", () => ({
  Link: (p: any) => <a data-testid="link">{p.children}</a>,
  useLocation: () => ({ pathname: "/" }),
}));

import { Sidebar } from "./Sidebar.js";
import { api } from "../../lib/api.js";
import { projects } from "../../api/projects.js";

// The fold choice is kept in localStorage; each test starts unfolded and with no active project.
beforeEach(() => {
  localStorage.clear();
  shown.active = null;
});

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Project ${String(i).padStart(2, "0")}`, repoPath: null }));
const projectRows = () => screen.queryAllByRole("button", { name: /^Actions for / });

test("Knowledge is visible in the menu without opening a group", () => {
  render(<Sidebar />);

  const navs = document.querySelectorAll("nav");
  expect(navs.length).toBe(1);

  const primaryNav = navs[0];
  expect(primaryNav.querySelectorAll("a").length).toBe(7);

  expect(within(primaryNav).getByText("Board")).toBeInTheDocument();
  expect(within(primaryNav).getByText("New ticket")).toBeInTheDocument();
  expect(within(primaryNav).getByText("Forge")).toBeInTheDocument();
  expect(within(primaryNav).getByText("Knowledge")).toBeInTheDocument();
  expect(within(primaryNav).getByText("Usage")).toBeInTheDocument();
  expect(within(primaryNav).getByText("Settings")).toBeInTheDocument();

  expect(screen.queryByText("Library")).not.toBeInTheDocument();
  expect(screen.queryByText("New Work Order")).not.toBeInTheDocument();
  expect(screen.queryByText("Terminal Access")).not.toBeInTheDocument();
});

test("Restart server asks first", async () => {
  const realConfirm = window.confirm;
  window.confirm = (() => Promise.resolve(false)) as any;
  render(<Sidebar />);
  fireEvent.click(screen.getByRole("button", { name: /Restart server/ }));
  expect(screen.getByRole("group", { name: "Restart the server? Running Forge runs are interrupted." })).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Restart server/ }));
  fireEvent.click(screen.getByRole("button", { name: "Restart" }));
  expect(api.post).toHaveBeenCalledWith("/system/shutdown", { restart: true });
  window.confirm = realConfirm;
});

test("Add project makes one call and needs no key", async () => {
  vi.mocked(projects.create).mockResolvedValue({ id: "p9", isGit: true } as any);
  render(<Sidebar />);
  fireEvent.click(screen.getByRole("button", { name: /Add project/ }));
  expect(screen.getByPlaceholderText("Project key (optional)")).not.toBeRequired();
  fireEvent.change(screen.getByPlaceholderText("Project name"), { target: { value: "New Proj" } });
  fireEvent.change(screen.getByPlaceholderText("Folder"), { target: { value: "/tmp/new" } });
  fireEvent.change(screen.getByPlaceholderText("Project key (optional)"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(projects.create).toHaveBeenCalledWith({ name: "New Proj", key: undefined, repoPath: "/tmp/new" }));
  expect(api.patch).not.toHaveBeenCalled();
});

test("Add project offers git init when the folder is not a repository", async () => {
  vi.mocked(projects.create).mockResolvedValue({ id: "p9", isGit: false } as any);
  render(<Sidebar />);
  fireEvent.click(screen.getByRole("button", { name: /Add project/ }));
  fireEvent.change(screen.getByPlaceholderText("Project name"), { target: { value: "Plain" } });
  fireEvent.change(screen.getByPlaceholderText("Folder"), { target: { value: "/tmp/plain" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(await screen.findByRole("button", { name: "Initialize git" })).toBeInTheDocument();
});

// Adapted: the folder used to show whenever it differed from the name; now it shows only for a name that another project shares.
test("a folder stands beside a name only when another project has that name too", () => {
  shown.projects = [
    { id: "1", name: "monorepo", repoPath: "/work/monorepo" },
    { id: "2", name: "clip-forge: grid", repoPath: "/work/Grid" },
    { id: "3", name: "Shop", repoPath: "C:\\work\\tickets" },
    { id: "4", name: "shop", repoPath: "/work/shop-b" },
    { id: "5", name: "No folder", repoPath: null },
  ];
  try {
    render(<Sidebar />);
    const rowOf = (name: string) => screen.getByText(name).closest("button")!.textContent;
    expect(rowOf("monorepo")).toBe("foldermonorepo");
    expect(rowOf("clip-forge: grid")).toBe("folderclip-forge: grid");
    expect(rowOf("No folder")).toBe("folderNo folder");
    expect(rowOf("Shop")).toBe("folderShoptickets");
    expect(rowOf("shop")).toBe("foldershopshop-b");
  } finally {
    shown.projects = [];
  }
});

test("the tooltip of a project is its name and, when there is one, its folder on a second line", () => {
  shown.projects = [
    { id: "1", name: "monorepo", repoPath: "/work/monorepo" },
    { id: "2", name: "No folder", repoPath: null },
  ];
  try {
    render(<Sidebar />);
    expect(screen.getByText("monorepo").closest("button")!.getAttribute("title")).toBe("monorepo\n/work/monorepo");
    expect(screen.getByText("No folder").closest("button")!.getAttribute("title")).toBe("No folder");
  } finally {
    shown.projects = [];
  }
});

test("projects that begin alike are told apart by their end", () => {
  shown.projects = [
    { id: "1", name: "clip-forge, repairs by eye: cloth-tear", repoPath: null },
    { id: "2", name: "clip-forge, repairs by eye: arena-3d", repoPath: null },
    { id: "3", name: "A long name that no other project shares", repoPath: null },
    { id: "4", name: "memory test with notes", repoPath: null },
    { id: "5", name: "memory test without notes", repoPath: null },
    { id: "6", name: "A long name that ends in averyveryverylongword", repoPath: null },
  ];
  try {
    render(<Sidebar />);
    const parts = (name: string) => [...screen.getByRole("button", { name }).querySelectorAll(".whitespace-pre > span")].map((s) => s.textContent);
    expect(parts("clip-forge, repairs by eye: cloth-tear")).toEqual(["clip-forge, repairs by eye: ", "cloth-tear"]);
    expect(parts("clip-forge, repairs by eye: arena-3d")).toEqual(["clip-forge, repairs by eye: ", "arena-3d"]);
    // The word that differs is in the middle: its end alone would look like the other name.
    expect(parts("memory test without notes")).toEqual(["memory test ", "without notes"]);
    expect(parts("memory test with notes")).toEqual(["memory test with notes", ""]);
    expect(parts("A long name that no other project shares")).toEqual(["A long name that no other project ", "shares"]);
  } finally {
    shown.projects = [];
  }
});

test("the actions button of a project row is in the tab order and shows on focus", () => {
  shown.projects = [{ id: "1", name: "monorepo", repoPath: "/work/monorepo" }];
  try {
    render(<Sidebar />);
    const actions = screen.getByRole("button", { name: "Actions for monorepo" });
    expect(actions.tabIndex).toBe(0);
    expect(actions.className).toContain("opacity-0");
    expect(actions.className).toContain("group-hover:opacity-100");
    expect(actions.className).toContain("focus:opacity-100");
    actions.focus();
    expect(document.activeElement).toBe(actions);
  } finally {
    shown.projects = [];
  }
});

test("a long list folds to 8 projects, a click shows all, and the choice stays", () => {
  shown.projects = many(12);
  try {
    const first = render(<Sidebar />);
    expect(projectRows()).toHaveLength(8);
    fireEvent.click(screen.getByRole("button", { name: /Show all 12/ }));
    expect(projectRows()).toHaveLength(12);
    expect(localStorage.getItem("vibeops.sidebar.allProjects")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: /Show fewer/ }));
    expect(projectRows()).toHaveLength(8);
    expect(localStorage.getItem("vibeops.sidebar.allProjects")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Show all 12/ }));
    first.unmount();
    render(<Sidebar />);
    expect(projectRows()).toHaveLength(12);
    expect(screen.getByRole("button", { name: /Show fewer/ })).toBeInTheDocument();
  } finally {
    shown.projects = [];
  }
});

test("the active project stays visible while the list is folded", () => {
  shown.projects = many(12);
  shown.active = "p10";
  try {
    render(<Sidebar />);
    expect(projectRows()).toHaveLength(9);
    expect(screen.getByRole("button", { name: "Actions for Project 10" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for Project 09" })).toBeNull();
  } finally {
    shown.projects = [];
  }
});

test("ten projects are all shown and no fold row stands", () => {
  shown.projects = many(10);
  try {
    render(<Sidebar />);
    expect(projectRows()).toHaveLength(10);
    expect(screen.queryByRole("button", { name: /Show all|Show fewer/ })).toBeNull();
  } finally {
    shown.projects = [];
  }
});

test("blocked storage does not break the sidebar", () => {
  const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  shown.projects = many(12);
  try {
    render(<Sidebar />);
    expect(projectRows()).toHaveLength(8);
    expect(screen.getByRole("button", { name: /Show all 12/ })).toBeInTheDocument();
  } finally {
    getItem.mockRestore();
    shown.projects = [];
  }
});
