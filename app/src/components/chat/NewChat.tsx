import { resolveModel, type ModelOption } from "../../api/chat.js";
import type { Project } from "../../api/types.js";

export const STARTERS = ["Which tickets wait for me", "What did we decide last week", "Explain the last failed run"];
export const PROJECT_STARTERS = ["What does this project do", "Run the tests and explain what fails", "What did we decide last week"];

export function NewChat({ projects, projectId, options, model, onStart, children }: {
  projects: Project[];
  projectId: string;
  options: ModelOption[];
  model: string;
  onStart: (text: string) => void;
  children: React.ReactNode;
}) {
  const project = projects.find((p) => p.id === projectId);
  const chosen = options.length ? resolveModel(options, model) : undefined;
  const folder = project?.repoPath;
  const who = chosen?.label;
  const canRead = !!chosen && (chosen.files === "read" || (!chosen.files && chosen.tools));
  const seer = who ?? "the agent";
  // An agent with write access never runs in the project folder.
  const line = chosen?.files === "write"
    ? `${who} runs in the agent work folder and can change files there. It does not see the files of a project.`
    : project && folder && canRead
      ? `${who} reads ${folder}${chosen.secrets ? ", also files with secrets such as .env" : ""}. It cannot change files.`
      : chosen && !chosen.tools
        ? `${who} has no tools.`
        : !project
          ? `No project: ${seer} sees tickets and knowledge, no files${who ? " of a project" : ""}.`
          : !folder
            ? `${project.name} has no folder: ${seer} sees tickets and knowledge, no files.`
            : chosen && `${who} sees tickets and knowledge. It cannot read files.`;
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="w-full max-w-[760px] mx-auto min-h-full flex flex-col justify-center gap-4 p-4">
        <h1 className="text-xl font-semibold text-center">{project ? `Chat about ${project.name}` : "Chat"}</h1>
        {children}
        {!project && <p className="text-xs text-on-surface-variant [overflow-wrap:anywhere]">{line}</p>}
        <ul className="border-t border-white/10">
          {(project ? PROJECT_STARTERS : STARTERS).map((s) => (
            <li key={s} className="border-b border-white/10">
              <button type="button" onClick={() => onStart(s)} className="w-full h-11 text-left px-1 text-on-surface-variant hover:text-on-surface">{s}</button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
