import { BTN } from "../../lib/ui.js";
import { AGENT_DOT, AGENT_WORDS, agentState } from "../../lib/agentState.js";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

type DoctorStatus = {
  name: string; binary: string;
  probe: { ok: boolean; error?: string };
  auth: { known: boolean; connected: boolean | null };
  mcp?: { registered: boolean; addCommand: string };
  needs?: "key" | "nothing";
  lastChecked: string;
};

const CONNECT_COPY: Record<string, { label: string; command?: string; note: string }> = {
  claude: {
    label: "Claude Code",
    command: "claude login",
    note: "Signs in with your claude.ai account/subscription. Run this once in a terminal on this machine.",
  },
  codex: {
    label: "Codex",
    command: "codex login",
    note: "Signs in with your ChatGPT/OpenAI account. Run this once in a terminal on this machine.",
  },
  agy: {
    label: "Antigravity",
    note: "Sign in through the Antigravity CLI or app. There is no single command, see the Antigravity docs. VibeOps only invokes agy once it's authenticated.",
  },
};

const GENERIC_CONNECT = {
  note: "Authenticate this CLI in your terminal the way its provider expects. VibeOps only runs the program. It never sees or stores the credentials.",
};

const KEY_CONNECT = { note: "Uses the key you save under Optional provider API keys on this page." };

function authLabel(s: DoctorStatus): string {
  if (s.needs === "nothing") return "No sign-in needed";
  if (s.needs === "key") return s.auth.connected ? "Key saved" : "No key saved";
  if (!s.auth.known) return "Sign-in unknown";
  return s.auth.connected ? AGENT_WORDS.ready : AGENT_WORDS.signin;
}

export function AgentDoctorCard() {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [removedNote, setRemovedNote] = useState("");

  const { data, isFetching, isLoading, error } = useQuery({
    queryKey: ["forge", "doctor"],
    queryFn: () => api.get("/forge/doctor") as Promise<DoctorStatus[]>,
  });

  // Re-detect before re-probing: a CLI installed after setup is not in
  // relay.json yet, so probing the file alone would keep reporting nothing.
  // The bootstrap only ever adds names, so a lane the user configured by hand
  // is left as they wrote it.
  const runChecks = async () => {
    setActionError("");
    setRemovedNote("");
    setBusy(true);
    try {
      const boot = await api.post("/relay/bootstrap") as { removed?: string[] };
      if (boot?.removed?.length) setRemovedNote(`Removed from relay.json (program not found on this machine): ${boot.removed.join(", ")}`);
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
      const fresh = await api.get("/forge/doctor?fresh=true") as DoctorStatus[];
      queryClient.setQueryData(["forge", "doctor"], fresh);
    } catch (e: any) {
      setActionError(e.message || "Check failed");
    } finally {
      setBusy(false);
    }
  };

  const statuses = Array.isArray(data) ? data : [];
  const failure = actionError || (error ? (error as Error).message : "");

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-[15px] font-semibold text-on-surface">Agent logins</h3>
          <p className="text-xs text-on-surface-variant mt-1">
            VibeOps stores no passwords. You sign in to an agent program once on this computer, and usage and billing stay on your own subscription. API keys and local models need no sign-in.
          </p>
          <p className="text-xs text-on-surface-variant mt-1">Keys for programs that call VibeOps are under Local server, Actors.</p>
        </div>
        <button
          type="button"
          onClick={runChecks}
          disabled={isFetching || busy}
          className={`${BTN} shrink-0`}
        >
          Run checks
        </button>
      </div>

      {failure && (
        <div className="border border-error/50 bg-error-container/20 rounded-lg px-4 py-3 text-error text-sm break-words">
          {failure}
        </div>
      )}

      {removedNote && (
        <div className="text-on-surface-variant text-xs">{removedNote}</div>
      )}

      <div className="space-y-2">
        {statuses.length === 0 ? (
          <div className="text-on-surface-variant text-sm">
            {isLoading
              ? "Checking this machine for agent CLIs..."
              : failure
                ? "Agent list unavailable."
                : "No agent program found on this computer. Install one (Claude Code, Codex, Antigravity) and press Run checks, or use a model on this computer or an API key: both are further down on this page."}
          </div>
        ) : (
          statuses.map(s => {
            const copy: { command?: string; note: string } = s.needs === "key" ? KEY_CONNECT : CONNECT_COPY[s.binary] ?? GENERIC_CONNECT;
            return (
              <div key={s.name} className="flex flex-col border border-white/5 rounded-lg px-4 py-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${AGENT_DOT[agentState(s)]}`} />
                    <span className="text-sm font-medium text-on-surface">{s.name}</span>
                    {s.binary !== s.name && <span className="text-xs text-on-surface-variant font-code-sm">{s.binary}</span>}
                  </div>
                  <div className="text-right text-xs text-on-surface-variant">
                    <div>{authLabel(s)}</div>
                    {!s.probe.ok && <div className="text-error">{s.probe.error}</div>}
                    {s.mcp?.registered === false && <div className="text-error">MCP not registered</div>}
                  </div>
                </div>
                {(s.needs !== "nothing" || s.mcp?.registered === false) && <details className="mt-2 text-xs">
                  <summary className="cursor-pointer text-on-surface-variant hover:text-on-surface">How to connect</summary>
                  <div className="mt-1 text-on-surface-variant">
                    {s.needs !== "nothing" && copy.command && <code className="block bg-background rounded px-2 py-1 mb-1">{copy.command}</code>}
                    {s.needs !== "nothing" && <p>{copy.note}</p>}
                    {s.mcp?.registered === false && (
                      <>
                        <p className="mt-1">No vibeops MCP server is registered for this CLI, so the lane has no tools. VibeOps wires this automatically at startup; if it did not, register it by hand:</p>
                        <code className="block bg-background rounded px-2 py-1 mt-1">{s.mcp.addCommand}</code>
                      </>
                    )}
                  </div>
                </details>}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
