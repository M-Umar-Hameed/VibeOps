import { useQueryClient } from "@tanstack/react-query";
import type { Project } from "../../api/types.js";
import { api } from "../../lib/api.js";
import { useProject } from "../../context/project.js";
import { indexSummary } from "../../lib/index-summary.js";
import { openRepoFolder } from "../../lib/native-dialog.js";
import { ContextMenu, type MenuItemSpec } from "../ContextMenu.js";

// Another working copy of the same repository gets the notes of a deleted one (deleteProject).
export function deleteQuestion(project: Project, projects: Project[]): string {
  const heir = projects.filter((p) => p.id !== project.id && !!p.repoKey && p.repoKey === project.repoKey)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  return `Delete "${project.name}"? Removes the project and all its tickets, comments, ${heir ? "" : "notes, "}and indexed knowledge from VibeOps. ${heir ? `Its notes, rules and decisions go to "${heir.name}", a copy of the same repository. ` : ""}Files on disk are not touched.`;
}

// Thin adapter over the shared ContextMenu: this file only knows which project
// actions exist; menu chrome, positioning, portal, confirm and notice handling
// all live in one place.
export function ProjectContextMenu({ project, x, y, onClose }: {
  project: Project; x: number; y: number; onClose: () => void;
}) {
  const { projects, setActiveProject, refreshProjects } = useProject();
  const queryClient = useQueryClient();

  const items: MenuItemSpec[] = [
    {
      key: "set-active", label: "Set as active",
      onSelect: () => { setActiveProject(project.id); },
    },
    {
      key: "index", label: "Index docs",
      hint: "Re-read this project's docs into knowledge search",
      disabled: !project.repoPath, disabledReason: !project.repoPath ? "no repo folder configured" : undefined,
      onSelect: async () => {
        const r: any = await api.post(`/projects/${project.id}/index-repo`);
        queryClient.invalidateQueries({ queryKey: ["knowledge", "sources"] });
        return indexSummary(r);
      },
    },
    {
      key: "open-folder", label: "Open repo folder",
      disabled: !project.repoPath, disabledReason: !project.repoPath ? "no repo folder configured" : undefined,
      onSelect: async () => { if (project.repoPath) await openRepoFolder(project.repoPath); },
    },
    {
      key: "clear", label: "Clear knowledge", danger: true,
      confirm: {
        title: "Clear knowledge",
        message: `Clear knowledge for "${project.name}"? Removes all indexed chunks so the project can be re-indexed. Tickets and notes are kept.`,
        confirmLabel: "Clear",
      },
      onSelect: async () => {
        const r: any = await api.del(`/projects/${project.id}/knowledge`);
        queryClient.invalidateQueries({ queryKey: ["knowledge", "sources"] });
        return `removed ${r.removed} chunk(s)`;
      },
    },
    {
      key: "delete", label: "Delete project", danger: true,
      confirm: {
        title: "Delete project",
        message: deleteQuestion(project, projects),
        confirmLabel: "Delete",
      },
      onSelect: async () => {
        await api.del(`/projects/${project.id}`);
        await refreshProjects();
        queryClient.invalidateQueries({ queryKey: ["projects"] });
      },
    },
  ];

  return <ContextMenu items={items} x={x} y={y} label={`Actions for ${project.name}`} onClose={onClose} />;
}
