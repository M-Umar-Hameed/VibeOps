import { useState, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN } from "../../lib/ui.js";
import { NotFoundError } from "../../api/errors.js";
import { parseUnifiedDiff, type DiffFile } from "../../lib/diff-parse.js";
import { SandboxDiffViewer } from "./SandboxDiffViewer.js";
import { SandboxViolationAlert } from "./SandboxViolationAlert.js";
import { SandboxActions } from "./SandboxActions.js";
import type { Ticket, SandboxStatus, Diff } from "./types.js";

type SandboxPaneProps = {
  selectedTicket: Ticket;
  sandbox: SandboxStatus | null;
  sandboxQError: string;
  runStatus: string;
  runActiveForTicket: boolean;
  isSubmitting: boolean;
  ticketRuns: any[];
  onRework: () => void;
  selectedActivityFile: string | null;
  onActivityFileConsumed: () => void;
  latestRunKey: string;
};

export function SandboxPane({
  selectedTicket,
  sandbox,
  sandboxQError,
  runStatus,
  runActiveForTicket,
  isSubmitting,
  ticketRuns,
  onRework,
  selectedActivityFile,
  onActivityFileConsumed,
  latestRunKey,
}: SandboxPaneProps) {
  const queryClient = useQueryClient();
  const [diff, setDiff] = useState<string | null>(null);
  const [cut, setCut] = useState(0);
  const [diffParsed, setDiffParsed] = useState<DiffFile[]>([]);
  const [sandboxError, setSandboxError] = useState("");
  // The repository is on another branch than the reviewed one: the name of that branch.
  const [otherBranch, setOtherBranch] = useState<string | null>(null);
  const [viewDiff, setViewDiff] = useState(selectedTicket.status === "review");
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [promoted, setPromoted] = useState(false);

  useEffect(() => {
    if (sandbox && !sandbox.exists) {
      setDiff(null); setDiffParsed([]); setViewDiff(false);
    }
  }, [sandbox]);

  useEffect(() => {
    setSandboxError(""); setOtherBranch(null); setViewDiff(false); setDiff(null); setDiffParsed([]); setConfirmApprove(false);
  }, [selectedTicket.id]);

  // What waits for a decision shows its change at once; after the clearing effect above.
  useEffect(() => {
    if (selectedTicket.status === "review") setViewDiff(true);
  }, [selectedTicket.id, selectedTicket.status]);

  // A new run, or the current one settling, changes what the branch holds; a
  // diff fetched before that is another run's code. Drop it so View diff
  // refetches (viewDiff stays as it was).
  useEffect(() => { setDiff(null); setDiffParsed([]); }, [latestRunKey]);

  useEffect(() => {
    if (selectedActivityFile) {
      setDiff(null); setDiffParsed([]); setViewDiff(true);
    }
  }, [selectedActivityFile]);

  useEffect(() => {
    if (viewDiff && selectedTicket && diff === null) {
      const path = runStatus === "running" ? `/forge/tickets/${selectedTicket.id}/diff?worktree=true` : `/forge/tickets/${selectedTicket.id}/diff`;
      api.get(path)
        .then(d => {
          const text = (d as Diff).diff;
          setDiff(text);
          setCut((d as Diff).cut ?? 0);
          if (text) setDiffParsed(parseUnifiedDiff(text).files);
        })
        .catch((e: any) => {
          if (e instanceof NotFoundError) setDiff("");
          else setSandboxError(e.message || "Failed to load diff");
        });
    }
  }, [viewDiff, selectedTicket, diff, runStatus]);

  const handlePromote = async (into?: string) => {
    if (!selectedTicket) return;
    setPromoting(true);
    setSandboxError("");
    setOtherBranch(null);
    try {
      await api.post(`/forge/tickets/${selectedTicket.id}/promote`, into ? { into } : undefined);
      // Closed list first: the ticket leaves the open list on the next refetch,
      // and the selection is only kept if some list still carries it.
      await queryClient.invalidateQueries({ queryKey: ["forge", "closed"] });
      await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
      await queryClient.invalidateQueries({ queryKey: ["forge", "sandbox", selectedTicket.id] });
      setPromoted(true);
    } catch (e: any) {
      setSandboxError(e.message || "Failed to promote");
      setOtherBranch(e.body?.current ?? null);
    } finally {
      setPromoting(false);
    }
  };

  const handleApprove = async () => {
    if (!selectedTicket) return;
    if (!confirmApprove) { setConfirmApprove(true); return; }
    setConfirmApprove(false);
    try {
      await api.post(`/forge/tickets/${selectedTicket.id}/approve`);
      await queryClient.invalidateQueries({ queryKey: ["forge", "sandbox", selectedTicket.id] });
    } catch (e: any) {
      setSandboxError(e.message || "Failed to approve");
    }
  };

  const handleDiscard = async () => {
    if (!selectedTicket) return;
    if (!confirmDiscard) { setConfirmDiscard(true); return; }
    setConfirmDiscard(false);
    try {
      await api.post(`/forge/tickets/${selectedTicket.id}/discard`);
      await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
      await queryClient.invalidateQueries({ queryKey: ["forge", "sandbox", selectedTicket.id] });
    } catch (e: any) {
      setSandboxError(e.message || "Failed to discard");
    }
  };

  const handleWaivePolicy = async () => {
    if (!selectedTicket || !sandbox?.protectedViolation) return;
    try {
      await api.post(`/forge/tickets/${selectedTicket.id}/waive-policy`, { paths: sandbox.protectedViolation });
      await queryClient.invalidateQueries({ queryKey: ["forge", "sandbox", selectedTicket.id] });
      await queryClient.invalidateQueries({ queryKey: ["tickets", selectedTicket.id, "comments"] });
    } catch (e: any) {
      setSandboxError(e.message || "Failed to waive policy");
    }
  };

  const handleOverrideGate = async () => {
    if (!selectedTicket) return;
    try {
      await api.post(`/forge/tickets/${selectedTicket.id}/override-gate`);
      await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
      await queryClient.invalidateQueries({ queryKey: ["tickets", selectedTicket.id, "comments"] });
    } catch (e: any) {
      setSandboxError(e.message || "Failed to override gate");
    }
  };

  const hasViolations = (sandbox?.protectedViolation?.length ?? 0) > 0;
  const gateOverridden = /^\s*GATE-OVERRIDE:/im.test(selectedTicket.body ?? "");

  return (
    <div className="border-t border-white/10 pt-4 flex flex-col gap-4">
      <h3 className="text-[15px] font-semibold text-on-surface">Sandbox</h3>
      {(sandboxQError || sandboxError) && <div className="text-error text-sm">{sandboxQError || sandboxError}</div>}
      {otherBranch && (
        <button type="button" onClick={() => handlePromote(otherBranch)} className={`self-start ${BTN}`}>Merge into {otherBranch} instead</button>
      )}
      {promoted && (
        <div className="text-sm text-green-400" data-testid="promote-done">Promoted. The sandbox was merged into the project repository and the ticket is closed.</div>
      )}
      
      {sandbox?.exists ? (
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            <span className="text-sm text-on-surface-variant"><span className="font-semibold text-on-surface">Branch:</span> {sandbox.branch}</span>
            <span className="text-sm text-on-surface-variant"><span className="font-semibold text-on-surface">Verdict:</span> {sandbox.lastVerdict || "none"}</span>
          </div>

          <SandboxActions
            viewDiff={viewDiff}
            onToggleViewDiff={() => setViewDiff(!viewDiff)}
            lastVerdict={sandbox.lastVerdict}
            runActiveForTicket={runActiveForTicket}
            hasViolations={hasViolations}
            confirmApprove={confirmApprove}
            confirmDiscard={confirmDiscard}
            promoting={promoting}
            isRejected={ticketRuns[0]?.status === "rejected"}
            isSubmitting={isSubmitting}
            onPromote={() => handlePromote()}
            onApprove={handleApprove}
            onDiscard={handleDiscard}
            onRework={onRework}
            gateOverridden={gateOverridden}
            onOverrideGate={handleOverrideGate}
          />

          {hasViolations && (
            <SandboxViolationAlert
              violations={sandbox.protectedViolation!}
              runActiveForTicket={runActiveForTicket}
              onWaivePolicy={handleWaivePolicy}
            />
          )}
          {!hasViolations && sandbox.lastVerdict !== "pass" && (
            <div className="text-xs text-on-surface-variant">
              {`Approve override counts as a passing review so Promote can merge.${!gateOverridden ? " Override gate turns blocking checks into warnings." : ""}`}
            </div>
          )}

          {viewDiff && diff === "" && (
            <div className="p-4 bg-background/80 text-on-surface-variant border border-white/10 rounded-lg text-sm text-center">
              No sandbox / no changes yet
            </div>
          )}

          {viewDiff && diff && diff !== "" && (
            <SandboxDiffViewer
              ticketId={selectedTicket.id}
              diffParsed={diffParsed}
              selectedActivityFile={selectedActivityFile}
              onActivityFileConsumed={onActivityFileConsumed}
              onError={setSandboxError}
            />
          )}
          {viewDiff && diff && cut > 0 && (
            <p className="text-xs text-on-surface-variant mt-2">
              The change is longer than this page shows: {cut.toLocaleString("en")} characters at the end are missing.
            </p>
          )}
        </div>
      ) : (
        <div className="text-sm text-outline">
          {selectedTicket.status === "closed" ? "Closed, no sandbox" : sandbox?.lastVerdict ? "The sandbox is gone. Run it again to get code" : "No sandbox yet. Run it to get code"}
        </div>
      )}
    </div>
  );
}
