import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { continueChat, recentSessions, resolveModel, type ModelOption } from "../../api/chat.js";
import type { Project } from "../../api/types.js";

export const STARTERS = ["Which tickets wait for me", "What did we decide last week", "Explain the last failed run"];
export const PROJECT_STARTERS = ["What does this project do", "Run the tests and explain what fails", "What did we decide last week"];
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

export function NewChat({ projects, projectId, options, model, onStart, onContinued, children }: {
  projects: Project[];
  projectId: string;
  options: ModelOption[];
  model: string;
  onStart: (text: string) => void;
  onContinued: (id: string) => void;
  children: React.ReactNode;
}) {
  const qc = useQueryClient();
  const project = projects.find((p) => p.id === projectId);
  const chosen = options.length ? resolveModel(options, model) : undefined;
  const recentQ = useQuery({
    queryKey: ["sessions", "recent", projectId],
    queryFn: () => recentSessions(projectId),
    enabled: !!projectId,
    retry: false,
  });
  const newest = recentQ.data?.sessions?.[0];
  const offer = newest && newest.stopped && Date.now() - Date.parse(newest.endedAt) < THREE_DAYS_MS ? newest : null;
  const goMut = useMutation({
    mutationFn: (ref: string) => continueChat(ref, { projectId, model: chosen?.value }),
    onSuccess: (made) => {
      void qc.invalidateQueries({ queryKey: ["chat", "sessions"] });
      onContinued(made.id);
    },
  });
  const who = chosen?.label;
  const seer = who ?? "the agent";
  // An agent with write access never runs in the project folder.
  const line = chosen?.files === "write"
    ? `${who} runs in the agent work folder and can change files there. It does not see the files of a project.`
    : chosen && !chosen.tools
      ? `${who} has no tools.`
      : `No project: ${seer} sees tickets and knowledge, no files${who ? " of a project" : ""}.`;
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="w-full max-w-[760px] mx-auto min-h-full flex flex-col justify-center gap-4 p-4">
        <h1 className="text-xl font-semibold text-center">{project ? `Chat about ${project.name}` : "Chat"}</h1>
        {children}
        {offer && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-on-surface-variant">
            <button
              type="button"
              disabled={goMut.isPending}
              title={goMut.isPending ? "Starting the chat" : undefined}
              onClick={() => goMut.mutate(offer.ref)}
              className="text-left hover:text-on-surface transition-colors duration-150 cursor-pointer [overflow-wrap:anywhere] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {`Go on with "${offer.title}" (${offer.program}, ${offer.why ?? offer.stopped})`}
            </button>
            {goMut.isError && <span role="alert" className="text-error text-xs">{(goMut.error as Error).message}</span>}
          </div>
        )}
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
