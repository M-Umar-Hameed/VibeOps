import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN } from "../../lib/ui.js";
import { elapsedLabel } from "../../lib/run-summary.js";
import type { ChatProgram } from "../../api/chat.js";
import { openOutside } from "../Markdown.js";

function hostPort(address: string): string {
  return address.replace(/^https?:\/\//i, "");
}

function ProgramRow({ sessionId, program, now }: { sessionId: string; program: ChatProgram; now: number }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const enc = encodeURIComponent(program.name);

  const outputQ = useQuery<{ output: string }>({
    queryKey: ["chat", "copy", "programs", sessionId, program.name, "output"],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/programs/${enc}/output`) as Promise<{ output: string }>,
    enabled: open,
    refetchIntervalInBackground: false,
    refetchInterval: () => (open && document.visibilityState === "visible" ? 5000 : false),
  });

  const stop = async () => {
    setBusy(true);
    setError("");
    try {
      await api.post(`/chat/sessions/${sessionId}/programs/${enc}/stop`);
      await queryClient.invalidateQueries({ queryKey: ["chat", "copy", "programs", sessionId] });
    } catch (e: any) {
      setError(e?.message || "Failed to stop program");
    } finally {
      setBusy(false);
    }
  };

  const label = [
    program.command,
    elapsedLabel(program.startedAt, now),
    program.address ? hostPort(program.address) : "",
  ].filter(Boolean).join(", ");

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-on-surface-variant flex-1 min-w-0 truncate">{label}</p>
        {program.address && (
          <button type="button" className={BTN} onClick={() => void openOutside(program.address!)}>
            Open
          </button>
        )}
        <button type="button" className={BTN} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          Output
        </button>
        <button type="button" className={BTN} disabled={busy} onClick={() => void stop()}>
          Stop
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-error">{error}</p>}
      {open && (
        outputQ.isError ? (
          <p role="alert" className="text-xs text-error">{(outputQ.error as Error).message}</p>
        ) : outputQ.isPending ? (
          <p className="text-xs text-outline">Loading output...</p>
        ) : (
          <pre className="max-h-60 overflow-auto rounded-lg border border-white/10 bg-surface-container-lowest p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
            {outputQ.data?.output || "(no output yet)"}
          </pre>
        )
      )}
    </div>
  );
}

export function ProgramLine({ sessionId }: { sessionId: string }) {
  const { data } = useQuery<{ programs: ChatProgram[] }>({
    queryKey: ["chat", "copy", "programs", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/programs`) as Promise<{ programs: ChatProgram[] }>,
    refetchIntervalInBackground: false,
    refetchInterval: () => (document.visibilityState === "visible" ? 5000 : false),
  });

  const running = (data?.programs ?? []).filter((p) => p.state === "running");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running.length) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running.length]);

  if (!running.length) return null;

  return (
    <div className="space-y-1.5">
      {running.map((p) => (
        <ProgramRow key={`${sessionId}:${p.name}:${p.startedAt}`} sessionId={sessionId} program={p} now={now} />
      ))}
    </div>
  );
}
