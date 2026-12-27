import { Link } from "@tanstack/react-router";
import { StageTrack, type TrackState } from "../../components/StageTrack.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { statusLabel } from "../../lib/status.js";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { Ticket } from "./types.js";

type TicketHeaderProps = {
  selectedTicket: Ticket;
  runActiveForTicket: boolean;
  onTicketUpdated: (t: Ticket) => void;
  track: { stage: number; state: TrackState; sentence: string };
  agents?: Partial<Record<"plan" | "work" | "review", string>>;
  durations?: Partial<Record<"plan" | "work" | "checks" | "review", number>>;
};

function note(agent?: string, ms?: number) {
  return [agent, ms ? `${Math.max(1, Math.round(ms / 60_000))}m` : ""].filter(Boolean).join(", ");
}

export function TicketHeader({ selectedTicket, runActiveForTicket, onTicketUpdated, track, agents, durations }: TicketHeaderProps) {
  const queryClient = useQueryClient();
  const [statusSaving, setStatusSaving] = useState(false);
  const [statusError, setStatusError] = useState("");

  const handleStatusChange = async (newStatus: string) => {
    setStatusSaving(true);
    setStatusError("");
    try {
      const updated = await api.patch(`/tickets/${selectedTicket.id}`, {
        expectedVersion: selectedTicket.version,
        status: newStatus,
      });
      onTicketUpdated(updated as Ticket);
      await queryClient.invalidateQueries({ queryKey: ["forge", "tickets"] });
    } catch (e: any) {
      setStatusError(e.message || "Failed to update status");
    } finally {
      setStatusSaving(false);
    }
  };

  return (
    <div className="space-y-3">
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h2 className="text-[20px] leading-7 font-semibold text-on-surface break-words">{selectedTicket.title}</h2>
        <div className="text-code-sm text-outline font-code-sm break-all">Ticket ID: {selectedTicket.id}</div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {statusError && <span className="text-error text-xs">{statusError}</span>}
        <Link to="/tickets/$id" params={{ id: selectedTicket.id }} className={BTN}>Open ticket</Link>
        {selectedTicket.status === "review" ? (
          <span className="text-sm text-on-surface-variant">Status: {statusLabel(selectedTicket.status)}</span>
        ) : (
          <select
            aria-label="Ticket status"
            className={`${FIELD} cursor-pointer`}
            value={selectedTicket.status}
            disabled={runActiveForTicket || statusSaving}
            title={runActiveForTicket ? "Pipeline run in progress for this ticket" : undefined}
            onChange={(e) => handleStatusChange(e.target.value)}
          >
            <option className="bg-surface text-on-surface" value="open">Open</option>
            {selectedTicket.status === "planned" && (
              <option className="bg-surface text-on-surface" value="planned">Planned</option>
            )}
            <option className="bg-surface text-on-surface" value="in_progress">In progress</option>
            <option className="bg-surface text-on-surface" value="closed">Closed</option>
          </select>
        )}
      </div>
    </div>
      <StageTrack
        size="large"
        stage={track.stage}
        state={track.state}
        notes={[note(agents?.plan, durations?.plan), note(agents?.work, durations?.work), note(agents?.review, durations?.review), ""]}
      />
      {track.sentence && <p role="status" className="text-sm text-primary-fixed-dim">{track.sentence}</p>}
    </div>
  );
}
