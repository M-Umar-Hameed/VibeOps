import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect, type FormEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { Project } from "../../api/types.js";
import { indexSummary } from "../../lib/index-summary.js";
import { pickFolder, dialogAvailable } from "../../lib/native-dialog.js";
import { saveProjectBriefFiles, briefFilesNotice } from "../../lib/notebooklm.js";
import { StaleVersionError } from "../../api/errors.js";
import { useProject } from "../../context/project.js";
import { useJobs, isActive, JobProgress } from "../JobProgress.js";

const INDEX_FIRST = 'Export failed. Use "Index docs" first, then retry.';
function briefError(e: unknown): string {
  if (e instanceof StaleVersionError) return INDEX_FIRST;
  return `Export failed: ${e instanceof Error ? e.message : "unknown error"}`;
}

export function ProjectWorkspaceRow({ project, hideName = false }: { project: Project; hideName?: boolean }) {
  const queryClient = useQueryClient();
  const [editValue, setEditValue] = useState("");
  const [error, setError] = useState("");
  const [scriptPromoteError, setScriptPromoteError] = useState("");
  const [indexResult, setIndexResult] = useState("");
  const [briefNotice, setBriefNotice] = useState("");
  const [canBrowse, setCanBrowse] = useState(false);

  const indexJobs = useJobs({ kind: "index-repo" });
  const job = indexJobs.find((j) => j.key === `index-repo:${project.id}`);
  const indexing = job && isActive(job) ? job : null;

  useEffect(() => {
    dialogAvailable().then(setCanBrowse);
  }, []);

  useEffect(() => {
    setEditValue(project.repoPath || "");
  }, [project.repoPath]);

  const settingsQ = useQuery<Record<string, string>>({
    queryKey: ["projects", project.id, "settings"],
    queryFn: async () => await api.get(`/projects/${project.id}/settings`),
  });
  const scriptPromote = settingsQ.data?.["forge.scriptPromote"] === "true";

  const toggleScriptPromote = useMutation({
    mutationFn: async (enabled: boolean) => {
      await api.patch(`/settings/forge.scriptPromote.${project.id}`, { value: enabled ? "true" : "" });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["projects", project.id, "settings"] });
    },
  });

  const savePath = useMutation({
    mutationFn: async ({ id, repoPath }: { id: string; repoPath: string }) => {
      await api.patch(`/projects/${id}`, { repoPath });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
  });

  const initGit = useMutation({
    mutationFn: async (id: string) => {
      await api.post(`/projects/${id}/git-init`);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
  });

  const indexRepo = useMutation({
    mutationFn: async (id: string) => {
      return await api.post(`/projects/${id}/index-repo`);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["jobs"] });
      queryClient.invalidateQueries({ queryKey: ["knowledge", "sources"] });
    },
  });

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    savePath.mutate(
      { id: project.id, repoPath: editValue },
      {
        onError: (err: any) => {
          setError(err instanceof Error ? err.message : "Failed to save path");
        },
      }
    );
  };

  const handleInitGit = () => {
    setError("");
    initGit.mutate(project.id, {
      onError: (err: any) => {
        setError(err instanceof Error ? err.message : "Failed to initialize git");
      },
    });
  };

  const handleIndexRepo = () => {
    setError("");
    setIndexResult("");
    indexRepo.mutate(project.id, {
      onSuccess: (r: any) => {
        setIndexResult(indexSummary(r));
      },
      onError: (err: any) => {
        setError(err instanceof Error ? err.message : "Failed to index repo");
      },
    });
  };

  const handleExportBrief = async () => {
    setBriefNotice("");
    try {
      setBriefNotice(briefFilesNotice(await saveProjectBriefFiles(project.id)));
    } catch (e) {
      setBriefNotice(briefError(e));
    }
  };

  const handleSendBrief = async () => {
    setBriefNotice("");
    try {
      const r = await saveProjectBriefFiles(project.id);
      window.open("https://notebooklm.google.com/", "_blank", "noopener,noreferrer");
      setBriefNotice(briefFilesNotice(r));
    } catch (e) {
      setBriefNotice(briefError(e));
    }
  };

  const originalValue = project.repoPath ?? "";
  const isDirty = editValue !== originalValue;
  const folderActions = !!project.repoPath && !project.folderMissing;

  return (
    <div className="flex flex-col gap-2 pb-6 border-b border-white/5 last:border-0 last:pb-0">
      {!hideName && (
        <div className="flex items-center gap-3">
          <span className="text-sm text-on-surface font-medium">{project.name}</span>
          <span className="text-xs text-on-surface-variant">{project.key}</span>
        </div>
      )}

      <form onSubmit={handleSave} className="flex gap-2">
        <input
          type="text"
          className={`${FIELD} flex-1 min-w-0`}
          aria-label="Workspace folder"
          placeholder="Choose a folder..."
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
        />
        {canBrowse && (
          <button
            type="button"
            onClick={async () => {
              setError("");
              try {
                const dir = await pickFolder();
                if (dir) setEditValue(dir);
              } catch (e) {
                setError(e instanceof Error ? e.message : "Could not open folder picker");
              }
            }}
            className={`${BTN} shrink-0`}
          >
            Browse
          </button>
        )}
        <button
          type="submit"
          disabled={!isDirty || savePath.isPending}
          className={`${BTN} shrink-0`}
        >
          Save
        </button>
      </form>

      <div className="flex flex-wrap items-center gap-2 mt-1">
        {project.folderMissing ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-error"><span className="w-2 h-2 rounded-full bg-error" />This folder is gone. Choose another one above, or delete the project.</span>
        ) : project.isGit ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-on-surface-variant"><span className="w-2 h-2 rounded-full bg-green-500" />Git repository</span>
        ) : project.repoPath ? (
          <>
            <span className="inline-flex items-center gap-1.5 text-xs text-on-surface-variant"><span className="w-2 h-2 rounded-full bg-outline" />Not a git repository</span>
            <button
              type="button"
              onClick={handleInitGit}
              disabled={initGit.isPending}
              className={BTN}
            >
              Initialize git
            </button>
          </>
        ) : (
          <span className="text-xs text-on-surface-variant">Default folder</span>
        )}
        {folderActions && (
          <>
            <button
              type="button"
              onClick={handleIndexRepo}
              disabled={indexRepo.isPending || !!indexing}
              title="Re-read this project's docs into knowledge search"
              className={BTN}
            >
              {(indexRepo.isPending || !!indexing) && (
                <span className="material-symbols-outlined animate-spin text-sm">sync</span>
              )}
              Index docs
            </button>
            <button
              type="button"
              onClick={handleSendBrief}
              className={BTN}
            >
              Send to NotebookLM
            </button>
            <button
              type="button"
              onClick={handleExportBrief}
              className={BTN}
            >
              Export brief
            </button>
          </>
        )}
      </div>

      {folderActions && (
        <div className="text-xs text-outline">
          Index docs: re-read this project's docs into knowledge search
        </div>
      )}

      <div className="flex flex-col gap-1 mt-1">
        {settingsQ.isError ? (
          <div className="text-xs text-error">
            Scripts may promote: {settingsQ.error instanceof Error ? settingsQ.error.message : "Failed to load setting"}
          </div>
        ) : settingsQ.data ? (
          <>
            <label className="inline-flex items-center gap-2 text-xs text-on-surface cursor-pointer w-fit">
              <input
                type="checkbox"
                role="switch"
                aria-checked={scriptPromote}
                checked={scriptPromote}
                disabled={toggleScriptPromote.isPending}
                onChange={(e) => {
                  setScriptPromoteError("");
                  toggleScriptPromote.mutate(e.target.checked, {
                    onError: (err: any) => {
                      setScriptPromoteError(err instanceof Error ? err.message : "Failed to save setting");
                    },
                  });
                }}
                className="accent-primary-fixed-dim disabled:opacity-50 disabled:cursor-not-allowed"
              />
              Scripts may promote
            </label>
            <div className="text-xs text-outline">
              {scriptPromote
                ? "On: a script with your key can merge a reviewed ticket into this project without a click."
                : "Off: only a click in the app merges a reviewed ticket into this project."}
            </div>
          </>
        ) : null}
        {scriptPromoteError && (
          <div className="text-xs text-error">{scriptPromoteError}</div>
        )}
      </div>

      {error && (
        <div className="text-xs text-error">{error}</div>
      )}
      {indexing ? (
        <JobProgress job={indexing} />
      ) : indexResult ? (
        <div className="text-xs text-on-surface-variant">{indexResult}</div>
      ) : job?.state === "done" && job.result ? (
        <div className="text-xs text-on-surface-variant">
          {indexSummary(job.result as any)}
        </div>
      ) : job?.state === "failed" ? (
        <JobProgress job={job} />
      ) : null}
      {briefNotice && (
        <div role="status" className="text-xs text-on-surface-variant">{briefNotice}</div>
      )}
    </div>
  );
}

function ProjectRow({ project, chosen }: { project: Project; chosen: boolean }) {
  const [open, setOpen] = useState(chosen);
  // A row that was open once stays in the page, so a path not saved yet and an error outlive its closing.
  const [seen, setSeen] = useState(chosen);
  useEffect(() => { if (chosen) setOpen(true); }, [chosen]);
  const folder = project.repoPath || "Default folder";
  return (
    <details
      open={open}
      onToggle={(e) => { setOpen(e.currentTarget.open); setSeen(true); }}
      className="border-b border-white/5 last:border-0"
    >
      <summary className="flex items-center gap-3 py-3 cursor-pointer list-none rounded-lg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim">
        <span className={`material-symbols-outlined text-[18px] text-on-surface-variant transition-transform duration-150 ${open ? "rotate-180" : ""}`}>expand_more</span>
        <div className="flex-1 min-w-0">
          <div className="text-sm text-on-surface font-medium truncate" title={project.name}>{project.name}</div>
          <div className="text-xs text-on-surface-variant truncate" title={folder}>{folder}</div>
        </div>
        {project.folderMissing ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-error shrink-0"><span className="w-2 h-2 rounded-full bg-error" />This folder is gone</span>
        ) : project.isGit ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-on-surface-variant shrink-0"><span className="w-2 h-2 rounded-full bg-green-500" />Git repository</span>
        ) : project.repoPath ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-on-surface-variant shrink-0"><span className="w-2 h-2 rounded-full bg-outline" />Not a git repository</span>
        ) : null}
      </summary>
      {(open || seen) && (
        <div className="pb-4">
          <ProjectWorkspaceRow project={project} hideName />
        </div>
      )}
    </details>
  );
}

export function ProjectsTab() {
  const { activeProjectId } = useProject();
  const [filter, setFilter] = useState("");
  const { data: projects = [], isLoading, error: fetchError } = useQuery<Project[]>({
    queryKey: ["projects"],
    queryFn: async () => await api.get("/projects"),
  });

  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? projects.filter((p) => [p.name, p.key, p.repoPath ?? ""].some((s) => s.toLowerCase().includes(needle)))
    : projects;

  return (
    <div>
      <div className="mb-8 border-b border-white/10 pb-6">
        <h2 className="text-[15px] font-semibold text-on-surface mb-2">Projects</h2>
        <p className="text-on-surface-variant text-sm max-w-2xl">
          The folder of each project, and what may happen in it
        </p>
      </div>

      <div className="card rounded-xl p-6 flex flex-col gap-4 max-w-5xl">
        {fetchError && (
          <div className="bg-error-container/20 border border-error p-4 rounded-lg text-error text-sm">
            {fetchError instanceof Error ? fetchError.message : "Failed to load projects"}
          </div>
        )}

        {projects.length > 10 && (
          <input
            type="text"
            className={FIELD}
            aria-label="Filter by name or folder"
            placeholder="Filter by name or folder"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        )}

        {isLoading ? (
          <div className="flex items-center justify-center py-8">
            <span className="material-symbols-outlined animate-spin text-on-surface-variant/30">progress_activity</span>
          </div>
        ) : shown.length === 0 && !fetchError ? (
          <div className="text-sm text-on-surface-variant">{projects.length ? "No project matches" : "No projects yet"}</div>
        ) : (
          <div className="flex flex-col">
            {shown.map((p) => (
              <ProjectRow key={p.id} project={p} chosen={p.id === activeProjectId} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
