import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { tickets } from "../api/tickets.js";
import { StaleVersionError } from "../api/errors.js";
import { BTN, FIELD } from "../lib/ui.js";
import { Markdown } from "./Markdown.js";

const SHOWN_LINES = 20;
const ALERT = "border border-error/40 bg-error-container/40 px-4 py-3 rounded-lg text-error text-sm";

type Ticket = { id: string; title: string; status: string; body: string | null; version: number };

export function SpecEditor({ ticket, onSave }: { ticket: Ticket; onSave?: (t: Ticket) => void }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(ticket.body || "");
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [baseVersion, setBaseVersion] = useState(ticket.version);

  const isReadOnly = ticket.status === "in_progress" || ticket.status === "review";

  const save = useMutation({
    mutationFn: () => tickets.update(ticket.id, baseVersion, { body }),
    onSuccess: (updatedTicket) => {
      setConflict(false);
      setError("");
      setEditing(false);
      qc.invalidateQueries({ queryKey: ["ticket", ticket.id] });
      qc.invalidateQueries({ queryKey: ["history", ticket.id] });
      if (onSave) onSave(updatedTicket as any);
    },
    onError: (e) => {
      if (e instanceof StaleVersionError) {
        setConflict(true);
        qc.invalidateQueries({ queryKey: ["ticket", ticket.id] });
        // Keep the draft but rebase it, or every later Save repeats the same 409.
        tickets.get(ticket.id).then((fresh) => setBaseVersion(fresh.version), () => {});
      } else {
        setError(e instanceof Error ? e.message : "Failed to save spec");
      }
    },
  });

  const displayBody = ticket.body || "";

  if (editing) {
    return (
      <div className="space-y-3">
        {conflict && <div className={ALERT}>This ticket changed elsewhere and was reloaded. Redo your edit and save again</div>}
        {error && <div className={ALERT}>{error}</div>}
        <textarea
          aria-label="Spec text"
          className={`${FIELD} h-auto w-full py-3 min-h-[200px] resize-y`}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <div className="flex gap-2 justify-end">
          <button onClick={() => { setEditing(false); setBody(ticket.body || ""); setConflict(false); setError(""); }} className="h-9 px-3 rounded-lg text-sm text-on-surface-variant hover:bg-white/5 cursor-pointer">Cancel</button>
          <button onClick={() => save.mutate()} disabled={save.isPending} className={BTN}>Save</button>
        </div>
      </div>
    );
  }

  const lines = displayBody.split("\n");
  const isLong = lines.length > SHOWN_LINES;
  const showText = (!expanded && isLong) ? lines.slice(0, SHOWN_LINES).join("\n") + "\n..." : displayBody;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-4 max-w-[70ch]">
        <h3 className="text-[15px] font-semibold text-on-surface">Spec</h3>
        {!isReadOnly ? (
          <button onClick={() => { setEditing(true); setBody(ticket.body || ""); setBaseVersion(ticket.version); }} className={BTN}>Edit spec</button>
        ) : (
          <span className="text-xs text-outline" title="Read-only because a run has already used the spec">{ticket.status === "review" ? "Read-only while it waits for your decision" : "Read-only while in the pipeline"}</span>
        )}
      </div>
      {displayBody ? (
        <div className="text-sm text-on-surface leading-relaxed break-words max-w-[70ch]"><Markdown text={showText} /></div>
      ) : (
        <span className="text-sm text-outline">No spec yet</span>
      )}
      {isLong && (
        <button onClick={() => setExpanded(!expanded)} className="block text-xs text-on-surface-variant hover:text-on-surface underline cursor-pointer">
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}
