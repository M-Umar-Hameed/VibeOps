import { ConfirmButton } from "../../components/ConfirmButton.js";
import { BTN, BTN_MAIN } from "../../lib/ui.js";
type SandboxActionsProps = {
  viewDiff: boolean;
  onToggleViewDiff: () => void;
  lastVerdict?: string;
  runActiveForTicket: boolean;
  hasViolations: boolean;
  confirmApprove: boolean;
  confirmDiscard: boolean;
  promoting: boolean;
  isRejected: boolean;
  isSubmitting: boolean;
  onPromote: () => void;
  onApprove: () => void;
  onDiscard: () => void;
  onRework: () => void;
  gateOverridden: boolean;
  onOverrideGate: () => void;
};

export function SandboxActions({
  viewDiff,
  onToggleViewDiff,
  lastVerdict,
  runActiveForTicket,
  hasViolations,
  confirmApprove,
  confirmDiscard,
  promoting,
  isRejected,
  isSubmitting,
  onPromote,
  onApprove,
  onDiscard,
  onRework,
  gateOverridden,
  onOverrideGate,
}: SandboxActionsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={onToggleViewDiff}
        className={BTN}
      >
        {viewDiff ? "Hide diff" : "View diff"}
      </button>
      <button
        type="button"
        onClick={onPromote}
        disabled={lastVerdict !== "pass" || runActiveForTicket || hasViolations || promoting}
        title={
          promoting
            ? "Merging the sandbox into the project repository"
            : runActiveForTicket
              ? "Pipeline run in progress for this ticket"
              : lastVerdict !== "pass"
                ? "Needs a passing review. Inspect the diff, then use Approve override"
                : undefined
        }
        className={lastVerdict === "pass" ? BTN_MAIN : BTN}
      >
        Promote
      </button>
      {!hasViolations && lastVerdict !== "pass" && (
        <button
          type="button"
          onClick={onApprove}
          disabled={runActiveForTicket}
          title={runActiveForTicket ? "Pipeline run in progress for this ticket" : undefined}
          className={BTN}
        >
          {confirmApprove ? "Confirm approve?" : "Approve override"}
        </button>
      )}
      {!gateOverridden && lastVerdict !== "pass" && (
        <ConfirmButton
          question="Treat every gate block as a warning in all later runs of this ticket?"
          confirmLabel="Override"
          onConfirm={onOverrideGate}
          disabled={runActiveForTicket}
          className={BTN}
        >
          Override gate
        </ConfirmButton>
      )}
      <button
        type="button"
        onClick={onDiscard}
        disabled={runActiveForTicket || promoting}
        title={promoting ? "Merging the sandbox into the project repository" : runActiveForTicket ? "Pipeline run in progress for this ticket" : "Deletes the sandbox branch and its commits"}
        className={`${BTN} text-error`}
      >
        {confirmDiscard ? "Confirm discard?" : "Discard"}
      </button>
      {isRejected && (
        <button
          type="button"
          onClick={onRework}
          disabled={runActiveForTicket || isSubmitting}
          title={runActiveForTicket ? "Pipeline run in progress for this ticket" : "Rework the existing sandbox against the review findings"}
          className={BTN}
        >
          Continue
        </button>
      )}
    </div>
  );
}
