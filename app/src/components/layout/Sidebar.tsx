import { useState, useEffect } from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { useProject } from "../../context/project.js";
import { projects as projectsApi } from "../../api/projects.js";
import { ApiError } from "../../api/errors.js";
import { api } from "../../lib/api.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { pickFolder, dialogAvailable } from "../../lib/native-dialog.js";
import { ImportFromFolder } from "../projects/ImportFromFolder.js";
import { ConfirmButton } from "../ConfirmButton.js";
import { ProjectContextMenu } from "./ProjectContextMenu.js";
import type { Project } from "../../api/types.js";

const NAV = [
  ["/", "dashboard", "Board"],
  ["/create", "confirmation_number", "New ticket"],
  ["/forge", "construction", "Forge"],
  ["/chat", "chat", "Chat"],
  ["/knowledge", "analytics", "Knowledge"],
  ["/usage", "insights", "Usage"],
  ["/settings", "settings", "Settings"],
] as const;

const ICON = "material-symbols-outlined text-[18px] w-5 text-center shrink-0";
const row = (active: boolean) =>
  `flex items-center gap-3 h-9 px-3 rounded-lg text-sm text-left transition-colors duration-150 cursor-pointer ${
    active ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:bg-white/5 hover:text-on-surface"
  }`;

// The folder stands beside the name only when another project has that name too (case aside): then only the folder tells them apart.
function folderHint(p: Project, all: Project[]): string {
  const name = p.name.toLowerCase();
  const twin = all.some((q) => q.id !== p.id && q.name.toLowerCase() === name);
  return twin ? (p.repoPath?.split(/[\\/]/).pop() ?? "") : "";
}

// Long names that begin alike: the part from the first word that differs always shows, and what is before it gives way.
function nameEnd(p: Project, all: Project[]): string {
  if (p.name.length <= 24) return "";
  const alike = Math.max(0, ...all.map((q) => {
    let n = 0;
    while (q.id !== p.id && n < p.name.length && p.name[n].toLowerCase() === q.name[n]?.toLowerCase()) n++;
    return n;
  }));
  if (alike < 12) return "";
  const end = p.name.slice(p.name.lastIndexOf(" ", alike - 1) + 1);
  return end.length <= 18 ? end : p.name.slice(-12).replace(/^\S*\s+/, "");
}

// A long list folds to its first projects (they are the ones in use); the active one stays visible.
const FOLD_OVER = 10;
const FOLD_SHOWN = 8;
const SHOW_ALL_KEY = "vibeops.sidebar.allProjects";

// Blocked storage: the choice then lasts only while the sidebar is mounted.
function readShowAll(): boolean {
  try {
    return localStorage.getItem(SHOW_ALL_KEY) === "1";
  } catch {
    return false;
  }
}

function writeShowAll(on: boolean): void {
  try {
    if (on) localStorage.setItem(SHOW_ALL_KEY, "1");
    else localStorage.removeItem(SHOW_ALL_KEY);
  } catch {
    // blocked storage: nothing to keep
  }
}

export function Sidebar({ setIsOpen = (_v: boolean) => {} }) {
  const location = useLocation();
  const path = location.pathname;
  const { projects, activeProjectId, setActiveProject, refreshProjects } = useProject();

  const isActive = (route: string) => path === route;

  const [showAll, setShowAll] = useState(readShowAll);
  const folded = projects.length > FOLD_OVER && !showAll;
  const hiddenActive = folded ? projects.slice(FOLD_SHOWN).find((p) => p.id === activeProjectId) : undefined;
  const shownProjects = folded ? [...projects.slice(0, FOLD_SHOWN), ...(hiddenActive ? [hiddenActive] : [])] : projects;
  const toggleShowAll = () => {
    setShowAll(!showAll);
    writeShowAll(!showAll);
  };

  const [isAdding, setIsAdding] = useState(false);
  const [addName, setAddName] = useState("");
  const [addKey, setAddKey] = useState("");
  const [addPath, setAddPath] = useState("");
  const [addError, setAddError] = useState("");
  const [needsGitInitFor, setNeedsGitInitFor] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [canBrowse, setCanBrowse] = useState(false);
  const [restartError, setRestartError] = useState("");
  const [menu, setMenu] = useState<{ project: Project; x: number; y: number } | null>(null);

  useEffect(() => {
    dialogAvailable().then(setCanBrowse);
  }, []);

  const resetForm = () => {
    setAddName("");
    setAddKey("");
    setAddPath("");
    setAddError("");
    setNeedsGitInitFor(null);
    setIsAdding(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddError("");
    setIsSubmitting(true);
    try {
      const newProject = await projectsApi.create({
        name: addName,
        key: addKey || undefined,
        repoPath: addPath || undefined,
      });
      await refreshProjects();
      setActiveProject(newProject.id);

      if (addPath && newProject.isGit === false) {
        setNeedsGitInitFor(newProject.id);
      } else {
        resetForm();
      }
    } catch (err: any) {
      setAddError(err.message || "Failed to create project");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleInitGit = async () => {
    if (!needsGitInitFor) return;
    setAddError("");
    setIsSubmitting(true);
    try {
      await api.post(`/projects/${needsGitInitFor}/git-init`);
      await refreshProjects();
      resetForm();
    } catch (err: any) {
      setAddError(err.message || "Failed to initialize git");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <aside className={`fixed left-0 top-0 h-full w-[240px] bg-surface-container-low border-r border-white/10 flex flex-col z-50 translate-x-0`}>
      <div className="h-[52px] px-5 flex items-center gap-2 shrink-0">
        <img src="/logo.svg" alt="" width={20} height={20} />
        <h1 className="text-base font-semibold text-on-surface">VibeOps</h1>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden terminal-scroll px-2 py-2">
        <nav className="flex flex-col gap-0.5 mb-6">
          {NAV.map(([to, icon, label]) => (
            <Link key={to} to={to} onClick={() => setIsOpen(false)} aria-current={isActive(to) ? "page" : undefined} className={row(isActive(to))}>
              <span className={`${ICON} ${isActive(to) ? "text-primary-fixed-dim" : ""}`} style={{ fontVariationSettings: isActive(to) ? "'FILL' 1" : "" }}>{icon}</span>
              {label}
            </Link>
          ))}
        </nav>

        <h2 className="text-xs font-semibold text-outline px-3 mb-2">Projects</h2>
        <div className="flex flex-col gap-0.5">
          <button
            onClick={() => { setActiveProject(null); setIsOpen(false); }}
            aria-pressed={activeProjectId === null}
            className={`w-full ${row(activeProjectId === null)}`}
          >
            <span className={ICON}>all_inclusive</span>
            All projects
          </button>

          {shownProjects.map(p => {
            const hint = folderHint(p, projects);
            const end = nameEnd(p, projects);
            return (
            <div key={p.id} className="group relative flex items-center gap-0.5">
              <button
                onClick={() => { setActiveProject(p.id); setIsOpen(false); }}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ project: p, x: e.clientX, y: e.clientY }); }}
                aria-pressed={activeProjectId === p.id}
                title={p.repoPath ? `${p.name}\n${p.repoPath}` : p.name}
                aria-label={p.name}
                className={`flex-1 min-w-0 ${row(activeProjectId === p.id)}`}
              >
                <span className={ICON}>folder</span>
                <span className="flex min-w-0 whitespace-pre">
                  <span className="overflow-hidden text-ellipsis">{p.name.slice(0, p.name.length - end.length)}</span>
                  <span className="shrink-0">{end}</span>
                </span>
                {hint && <span className="ml-auto text-xs text-outline truncate max-w-[45%]">{hint}</span>}
              </button>
              <button
                type="button"
                aria-label={`Actions for ${p.name}`}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ project: p, x: r.right, y: r.bottom });
                }}
                className="absolute right-0 top-0 w-7 h-9 flex items-center justify-center rounded-lg text-outline hover:text-on-surface hover:bg-white/5 transition-colors duration-150 cursor-pointer opacity-0 group-hover:opacity-100 focus:opacity-100"
              >
                <span className="material-symbols-outlined text-[18px]">more_vert</span>
              </button>
            </div>
            );
          })}

          {projects.length > FOLD_OVER && (
            <button type="button" onClick={toggleShowAll} className={`w-full ${row(false)}`}>
              <span className={ICON}>{showAll ? "expand_less" : "expand_more"}</span>
              {showAll ? "Show fewer" : `Show all ${projects.length}`}
            </button>
          )}

          <div className="pt-2">
            {!isAdding ? (
              <>
                <button
                  onClick={() => setIsAdding(true)}
                  className={`w-full ${row(false)}`}
                >
                  <span className={ICON}>add</span>
                  Add project
                </button>
                <ImportFromFolder />
              </>
            ) : (
              <form onSubmit={handleSubmit} className="p-3 bg-white/5 rounded-lg border border-white/10 flex flex-col gap-3">
                <input
                  type="text"
                  placeholder="Project name"
                  value={addName}
                  onChange={(e) => setAddName(e.target.value)}
                  disabled={isSubmitting || !!needsGitInitFor}
                  required
                  className={`${FIELD} w-full shrink-0`}
                />
                <input
                  type="text"
                  placeholder="Project key (optional)"
                  value={addKey}
                  onChange={(e) => setAddKey(e.target.value)}
                  disabled={isSubmitting || !!needsGitInitFor}
                  className={`${FIELD} w-full shrink-0 font-code-sm`}
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="Folder"
                    value={addPath}
                    onChange={(e) => setAddPath(e.target.value)}
                    disabled={isSubmitting || !!needsGitInitFor}
                    className={`${FIELD} flex-1 min-w-0`}
                  />
                  {canBrowse && (
                    <button
                      type="button"
                      onClick={async () => {
                        setAddError("");
                        try {
                          const dir = await pickFolder();
                          if (dir) setAddPath(dir);
                        } catch (e) {
                          setAddError(e instanceof Error ? e.message : "Could not open folder picker");
                        }
                      }}
                      disabled={isSubmitting || !!needsGitInitFor}
                      className={`${BTN} shrink-0`}
                    >
                      Browse
                    </button>
                  )}
                </div>
                
                {addError && <div className="text-xs text-error font-code-sm">{addError}</div>}
                
                {needsGitInitFor ? (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={handleInitGit}
                      disabled={isSubmitting}
                      className={`${BTN} flex-1`}
                    >
                      Initialize git
                    </button>
                    <button
                      type="button"
                      onClick={resetForm}
                      disabled={isSubmitting}
                      className={BTN}
                    >
                      Skip
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={isSubmitting || !addName}
                      className={`${BTN} flex-1`}
                    >
                      Add
                    </button>
                    <button
                      type="button"
                      onClick={resetForm}
                      disabled={isSubmitting}
                      className="h-9 px-3 rounded-lg hover:bg-white/5 text-sm text-on-surface-variant cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </form>
            )}
          </div>
        </div>
      </div>
      <div className="shrink-0 border-t border-white/10 px-2 py-2">
        <ConfirmButton
          question="Restart the server? Running Forge runs are interrupted."
          confirmLabel="Restart"
          onConfirm={async () => {
            setRestartError("");
            try {
              await api.post("/system/shutdown", { restart: true });
            } catch (e) {
              // Gone before its answer arrived: that is the restart itself.
              if (!(e instanceof ApiError && e.unreachable)) setRestartError(e instanceof Error ? e.message : "Restart failed");
            }
          }}
          className={`w-full ${row(false)}`}
        >
          <span className={ICON}>restart_alt</span>
          Restart server
        </ConfirmButton>
        {restartError && <div className="px-3 pt-1 text-xs text-error">{restartError}</div>}
      </div>
      {menu && (
        <ProjectContextMenu
          project={menu.project}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
        />
      )}
    </aside>
  );
}
