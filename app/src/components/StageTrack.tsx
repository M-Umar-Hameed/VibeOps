import type { ReactNode } from "react";

export const STAGES = ["Plan", "Work", "Review", "Promote"];
export type TrackState = "waiting" | "running" | "failed" | "done" | "idle";

const RUN_STAGE: Record<string, number> = { plan: 0, work: 1, review: 2 };

// stage is the number of passed stops; the stop at that index is the present one.
export function ticketTrack(status: string, activeRun?: { stage: string }): { stage: number; state: TrackState } {
  if (activeRun && activeRun.stage in RUN_STAGE) return { stage: RUN_STAGE[activeRun.stage], state: "running" };
  if (status === "planned") return { stage: 1, state: "idle" };
  if (status === "in_progress") return { stage: 1, state: "running" };
  if (status === "review") return { stage: 2, state: "waiting" };
  if (status === "closed") return { stage: 4, state: "done" };
  return { stage: 0, state: "idle" };
}

function trackLabel(stage: number, state: TrackState): string {
  if (stage >= STAGES.length) return "All stages passed";
  const name = STAGES[stage];
  if (state === "waiting") return `${name}, waiting for you`;
  if (state === "running") return `${name}, running`;
  if (state === "failed") return `${name}, failed`;
  return stage === 0 ? "Nothing passed yet" : `${STAGES[stage - 1]} passed`;
}

function dotClass(i: number, stage: number, state: TrackState): string {
  if (i < stage) return "bg-on-surface-variant";
  if (i === stage) {
    if (state === "waiting") return "bg-primary-fixed-dim";
    if (state === "running") return "bg-on-surface animate-pulse";
    if (state === "failed") return "bg-error";
  }
  return "bg-outline-variant";
}

const lineClass = (i: number, stage: number) => (i <= stage && i < STAGES.length ? "bg-on-surface-variant" : "bg-outline-variant");

export function StageTrack({ stage, state, size = "row", notes, onSelect, selected }: {
  stage: number;
  state: TrackState;
  size?: "row" | "large";
  notes?: ReactNode[];
  onSelect?: (i: number) => void;
  selected?: number;
}) {
  if (size === "row") {
    return (
      <span role="img" aria-label={trackLabel(stage, state)} className="inline-flex items-center shrink-0">
        {STAGES.map((name, i) => (
          <span key={name} className="inline-flex items-center">
            {i > 0 && <span className={`w-1.5 h-px ${lineClass(i, stage)}`} />}
            <span className={`w-1.5 h-1.5 rounded-full ${dotClass(i, stage, state)}`} />
          </span>
        ))}
      </span>
    );
  }
  return (
    <ol aria-label={trackLabel(stage, state)} className="grid grid-cols-4 w-full">
      {STAGES.map((name, i) => {
        const body = (
          <>
            <span className="flex items-center h-3 w-full">
              <span className={`w-3 h-3 rounded-full shrink-0 ${dotClass(i, stage, state)}`} />
              {i < STAGES.length - 1 && <span className={`flex-1 h-px mx-2 ${lineClass(i + 1, stage)}`} />}
            </span>
            <span className={`block mt-2 text-sm font-semibold ${i <= stage && !(i === stage && state === "idle") ? "text-on-surface" : "text-on-surface-variant"}`}>{name}</span>
            <span className="block min-h-4 text-xs text-outline pr-3 tabular-nums break-words">{notes?.[i]}</span>
          </>
        );
        return (
          <li key={name} className="min-w-0">
            {onSelect ? (
              <button
                type="button"
                aria-pressed={selected === i}
                onClick={() => onSelect(i)}
                className={`block w-full text-left rounded-lg p-2 -ml-2 cursor-pointer transition-colors duration-150 hover:bg-white/5 ${selected === i ? "bg-surface-container-high" : ""}`}
              >
                {body}
              </button>
            ) : (
              <div className="py-2">{body}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}
