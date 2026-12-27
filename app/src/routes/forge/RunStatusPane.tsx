import { memo } from "react";
import { stageLabel, parseChecks, elapsedLabel, failureLine } from "../../lib/run-summary.js";
import { statusLabel } from "../../lib/status.js";
import { OutputPane } from "../../components/OutputPane.js";
import type { SandboxActivityData } from "./types.js";

type RunStatusPaneProps = {
  activeRunId: string | null;
  runChunks: string[];
  runOutput: string;
  runStage: string;
  runAgent?: string;
  runStatus: string;
  runError: string;
  outputUnavailable: boolean;
  showDetails: boolean;
  setShowDetails: React.Dispatch<React.SetStateAction<boolean>>;
  runStartedAt: number | null;
  nowMs: number;
  sandboxActivity: SandboxActivityData | null;
  rejectionReason?: string;
  failureReason?: string;
  onOpenActivityFile: (path: string) => void;
};

export const RunStatusPane = memo(function RunStatusPane({
  activeRunId,
  runChunks,
  runOutput,
  runStage,
  runAgent,
  runStatus,
  runError,
  outputUnavailable,
  showDetails,
  setShowDetails,
  runStartedAt,
  nowMs,
  sandboxActivity,
  rejectionReason,
  failureReason,
  onOpenActivityFile,
}: RunStatusPaneProps) {
  const showRunStatus = !!(activeRunId || runOutput || outputUnavailable);
  const showSandboxActivity = runStatus === "running" && !!sandboxActivity;

  if (!showRunStatus && !showSandboxActivity) return null;

  const checks = parseChecks(runOutput);
  const fail = failureLine(runStatus, runError);
  const fileCount = sandboxActivity?.files?.length ?? 0;
  const reviewChecksPending = runStatus === "running" && runStage === "review" && checks.length === 0;
  // The newest step of the agent: work is visible without opening the log.
  const lastStep = runStatus === "running" ? runOutput.slice(-4000).match(/^ {0,2}> .+$/gm)?.at(-1)?.trim().slice(2) : undefined;

  return (
    <>
      {showRunStatus && (
        <div className="border-t border-white/10 pt-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h3 className="text-[15px] font-semibold text-on-surface">Run status</h3>
            {activeRunId && <span className="w-2 h-2 rounded-full bg-on-surface animate-pulse" />}
          </div>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
              <div className="min-w-0 max-w-full truncate">
                <span className="text-on-surface-variant">{runStatus === "running" ? "Stage: " : "Last run: "}</span>
                <span className="text-on-surface font-medium" data-testid="run-stage-label">
                  {runStatus === "running" ? stageLabel(runStage) : `${statusLabel(runStage)}, ${statusLabel(runStatus).toLowerCase()}`}
                </span>
                {runAgent && <span className="text-on-surface font-medium" data-testid="run-stage-agent">{` - ${runAgent}`}</span>}
              </div>
              {runStatus === "running" && runStartedAt !== null && (
                <div>
                  <span className="text-on-surface-variant">Elapsed: </span>
                  <span className="text-on-surface font-medium" data-testid="run-elapsed">{elapsedLabel(runStartedAt, nowMs)}</span>
                </div>
              )}
              {sandboxActivity && (
                <div>
                  <span className="text-on-surface-variant">Files changed: </span>
                  <span className="text-on-surface font-medium" data-testid="run-file-count">{fileCount}</span>
                  {fileCount > 0 && (
                    <span className="ml-2 font-code-sm text-xs">
                      <span className="text-green-400">+{sandboxActivity.totalAdditions ?? 0}</span>{" "}
                      <span className="text-red-400">-{sandboxActivity.totalDeletions ?? 0}</span>
                    </span>
                  )}
                </div>
              )}
            </div>

            {lastStep && !showDetails && (
              <div className="font-code-sm text-xs text-outline truncate" data-testid="run-last-step" title={lastStep}>{lastStep}</div>
            )}

            {(checks.length > 0 || reviewChecksPending) && (
              <div className="flex flex-wrap items-center gap-2" data-testid="run-checks">
                <span className="text-on-surface-variant text-sm">Checks:</span>
                {reviewChecksPending ? (
                  <span className="text-on-surface-variant text-sm animate-pulse">running...</span>
                ) : checks.map((ck) => (
                  <span
                    key={ck.command}
                    className={`px-2 py-0.5 rounded text-xs font-code-label ${ck.code === 0 ? "bg-green-500/20 text-green-400" : "bg-red-500/20 text-red-400"}`}
                  >
                    {ck.command} {ck.code === 0 ? "pass" : "fail"}
                  </span>
                ))}
              </div>
            )}

            {runStatus === "rejected" && rejectionReason && (
              <div className="text-sm text-on-surface font-medium" data-testid="run-reason">
                <span className="font-semibold text-error">Rejected: </span>{rejectionReason}
              </div>
            )}
            {runStatus === "failed" && failureReason && (
              <div className="text-sm text-on-surface font-medium" data-testid="run-reason">
                <span className="font-semibold text-error">Failed: </span>{failureReason}
              </div>
            )}
            {fail && (
              <div className="text-sm text-error" data-testid="run-failure-line">{fail}</div>
            )}

            <button
              type="button"
              onClick={() => setShowDetails((s) => !s)}
              className="text-xs text-on-surface-variant hover:text-on-surface cursor-pointer"
            >
              {showDetails ? "Hide details" : "Show details"}
            </button>
            {showDetails && (
              outputUnavailable ? (
                <div className="p-4 text-on-surface-variant text-sm">Output of the previous run is not kept after a restart</div>
              ) : (
                <OutputPane chunks={runChunks} />
              )
            )}
          </div>
        </div>
      )}

      {showSandboxActivity && sandboxActivity && (
        <div className="border-t border-white/10 pt-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h3 className="text-[15px] font-semibold text-on-surface">Sandbox activity</h3>
            <div className="flex items-center gap-2">
              <span className="text-xs font-code-sm">
                <span className="text-green-400">+{sandboxActivity.totalAdditions ?? 0}</span>{" "}
                <span className="text-red-400">-{sandboxActivity.totalDeletions ?? 0}</span>
              </span>
            </div>
          </div>
          {(sandboxActivity.files ?? []).length === 0 ? (
            <div className="text-sm text-on-surface-variant ">
              {sandboxActivity.stage === "plan" ? "Planning, no file changes expected" : "No file changes yet"}
            </div>
          ) : (
            <div className="max-h-64 overflow-y-auto border border-white/10 rounded-lg bg-surface-container-lowest">
              {sandboxActivity.files.map(f => (
                <button
                  key={f.path}
                  onClick={() => onOpenActivityFile(f.path)}
                  className="w-full text-left p-2 text-xs font-mono border-b border-white/5 truncate flex items-center justify-between text-on-surface hover:bg-white/5"
                >
                  <span className="truncate" title={f.path}>{f.status} {f.path}</span>
                  <span className="flex-shrink-0 flex gap-1 ml-2">
                    {f.additions > 0 && <span className="text-green-400">+{f.additions}</span>}
                    {f.deletions > 0 && <span className="text-red-400">-{f.deletions}</span>}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
});
