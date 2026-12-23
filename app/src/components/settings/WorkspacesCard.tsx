import { useState, useEffect, type FormEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { Project } from "../../api/types.js";
import { pickFolder, dialogAvailable } from "../../lib/native-dialog.js";
import { ImportFromFolder } from "../projects/ImportFromFolder.js";
import { saveProjectBriefFiles, briefFilesNotice } from "../../lib/notebooklm.js";
import { StaleVersionError } from "../../api/errors.js";
import { useJobs, isActive, JobProgress } from "../JobProgress.js";

const INDEX_FIRST = 'Export failed. Use "Index docs" first, then retry.';
function briefError(e: unknown): string {
  if (e instanceof StaleVersionError) return INDEX_FIRST;
  return `Export failed: ${e instanceof Error ? e.message : "unknown error"}`;
}

export function ProjectWorkspaceRow({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const [editValue, setEditValue] = useState("");
  const [error, setError] = useState("");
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
        setIndexResult(`indexed ${r.indexed}, skipped ${r.skipped}, removed ${r.removed}`);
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

  return (
    <div className="flex flex-col gap-2 pb-6 border-b border-white/5 last:border-0 last:pb-0">
      <div className="flex items-center gap-3">
        <span className="text-sm text-on-surface font-medium">{project.name}</span>
        <span className="text-xs px-2 py-1 rounded bg-white/5 text-on-surface-variant">{project.key}</span>
      </div>

      <form onSubmit={handleSave} className="flex gap-2">
        <input
          type="text"
          className="flex-1 min-w-0 bg-surface-container-lowest/50 border border-white/10 rounded px-3 py-2 text-sm text-on-surface focus:border-primary outline-none focus-visible:ring-1 focus-visible:ring-primary-fixed-dim transition-colors"
          aria-label="Workspace folder"
          placeholder="Choose a folder..."
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
        />
        {canBrowse && (
          <button
            type="button"
            onClick={async () => {
              const dir = await pickFolder();
              if (dir) setEditValue(dir);
            }}
            className="shrink-0 px-4 py-2 rounded bg-primary text-on-primary hover:opacity-90 text-sm font-medium transition-all"
          >
            Browse
          </button>
        )}
        <button
          type="submit"
          disabled={!isDirty || savePath.isPending}
          className="shrink-0 px-4 py-2 rounded bg-white/5 hover:bg-primary hover:text-on-primary text-on-surface text-sm font-medium transition-all disabled:opacity-50"
        >
          Save
        </button>
      </form>

      <div className="flex items-center gap-3 mt-1">
        {project.isGit ? (
          <span className="text-xs px-2 py-1 rounded bg-green-500/20 text-green-400 font-medium">git</span>
        ) : project.repoPath ? (
          <>
            <span className="text-xs px-2 py-1 rounded bg-amber-500/20 text-amber-400 font-medium">not git</span>
            <button
              type="button"
              onClick={handleInitGit}
              disabled={initGit.isPending}
              className="text-xs px-3 py-1 rounded bg-white/5 hover:bg-primary hover:text-on-primary text-on-surface font-medium transition-all disabled:opacity-50"
            >
              Initialize git
            </button>
          </>
        ) : (
          <span className="text-xs px-2 py-1 rounded bg-white/5 text-on-surface-variant font-medium">default workdir</span>
        )}
        {project.repoPath && (
          <>
            <button
              type="button"
              onClick={handleIndexRepo}
              disabled={indexRepo.isPending || !!indexing}
              title="Re-read this project's docs into knowledge search"
              className="flex items-center gap-1.5 text-xs px-3 py-1 rounded bg-white/5 hover:bg-primary hover:text-on-primary text-on-surface font-medium transition-all disabled:opacity-50"
            >
              {(indexRepo.isPending || !!indexing) && (
                <span className="material-symbols-outlined animate-spin text-sm">sync</span>
              )}
              Index docs
            </button>
            <button
              type="button"
              onClick={handleSendBrief}
              className="text-xs px-3 py-1 rounded bg-white/5 hover:bg-primary hover:text-on-primary text-on-surface font-medium transition-all"
            >
              Send to NotebookLM
            </button>
            <button
              type="button"
              onClick={handleExportBrief}
              className="text-xs px-3 py-1 rounded bg-white/5 hover:bg-primary hover:text-on-primary text-on-surface font-medium transition-all"
            >
              Export brief
            </button>
          </>
        )}
      </div>

      {project.repoPath && (
        <div className="text-xs text-on-surface-variant/70">
          Index docs: re-read this project's docs into knowledge search
        </div>
      )}

      {error && (
        <div className="text-xs text-error font-code-sm">{error}</div>
      )}
      {indexing ? (
        <JobProgress job={indexing} />
      ) : indexResult ? (
        <div className="text-xs text-on-surface-variant font-code-sm">{indexResult}</div>
      ) : job?.state === "done" && job.result ? (
        <div className="text-xs text-on-surface-variant font-code-sm">
          {`indexed ${(job.result as any).indexed}, skipped ${(job.result as any).skipped}, removed ${(job.result as any).removed}`}
        </div>
      ) : job?.state === "failed" ? (
        <JobProgress job={job} />
      ) : null}
      {briefNotice && (
        <div role="status" className="text-xs text-on-surface-variant font-code-sm">{briefNotice}</div>
      )}
    </div>
  );
}

export function WorkspacesCard() {
  const { data: projects = [], isLoading, error: fetchError } = useQuery<Project[]>({
    queryKey: ["projects"],
    queryFn: async () => await api.get("/projects"),
  });

  return (
    <div className="glass-card rounded-xl overflow-hidden border border-white/10 flex flex-col group hover:border-primary/30 transition-all duration-300">
      <div className="p-6 border-b border-white/5 bg-surface-container/30 flex items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 bg-primary/20 rounded-full flex items-center justify-center">
            <span className="material-symbols-outlined text-primary">folder</span>
          </div>
          <div>
            <h3 className="font-headline-sm text-on-surface font-bold">Workspaces</h3>
            <p className="text-xs text-on-surface-variant">Local repositories for projects</p>
          </div>
        </div>
        <div className="w-64">
          <ImportFromFolder />
        </div>
      </div>

      <div className="p-6 flex-1 flex flex-col gap-4">
        {fetchError && (
          <div className="bg-error-container/20 border border-error p-4 rounded text-error text-sm font-code-sm">
            {fetchError instanceof Error ? fetchError.message : "Failed to load projects"}
          </div>
        )}

        {isLoading ? (
          <div className="flex-1 flex items-center justify-center py-8">
            <span className="material-symbols-outlined animate-spin text-on-surface-variant/30">progress_activity</span>
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {projects.map((p) => (
              <ProjectWorkspaceRow key={p.id} project={p} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
