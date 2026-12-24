import { BTN } from "../../lib/ui.js";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../../lib/api.js";
import { fetchAccounts, ACCOUNTS_KEY } from "./AccountsCard.js";

type AgentTokens = {
  inputTokens: number; outputTokens: number; totalTokens: number; sessions: number;
  freshTokens?: number; cacheReadTokens?: number;
};
type AgentInfo = {
  agent: string;
  connected: boolean;
  account: string | null;
  plan?: string | null;
  authMode: string;
  note?: string;
  tokens: AgentTokens | null;
};

const AGENT_META: Record<string, { label: string; icon: React.ReactNode }> = {
  claude: { label: "Claude Code", icon: <span className="text-sm font-semibold text-on-surface-variant">C</span> },
  antigravity: { label: "Antigravity", icon: <span className="material-symbols-outlined text-[18px] text-on-surface-variant">memory</span> },
  codex: { label: "Codex", icon: <span className="material-symbols-outlined text-[18px] text-on-surface-variant">psychology</span> },
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function AIUsageTab() {
  const { data: realUsageData, isLoading, error: usageError, refetch: refetchUsage } = useQuery({
    queryKey: ["ai-usage"],
    // api.get returns the parsed JSON body directly (no axios-style .data).
    queryFn: () => api.get("/system/ai-usage"),
  });

  const { data: agentsData, isLoading: agentsLoading, error: agentsError, refetch: refetchAgents } = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.get("/system/agents"),
  });
  const agents: AgentInfo[] = agentsData?.agents ?? [];
  const sinceDays = agentsData?.sinceDays ?? 7;

  const { data: accountsData } = useQuery({ queryKey: ACCOUNTS_KEY, queryFn: fetchAccounts });
  const accountLanes = (accountsData?.lanes ?? []).filter((l) => l.accounts.length > 0);

  const usageLogs = realUsageData?.usage ?? [];
  const observedTotal = agents.reduce((s, a) => s + (a.tokens?.totalTokens ?? 0), 0);

  const agentSessions = realUsageData?.agents ?? [];
  const agentData = agentSessions.length
    ? {
        activeSessions: agentSessions.find((a: any) => a.status === 'active')?.count || 0,
        totalSessions7d: agentSessions.reduce((acc: number, a: any) => acc + Number(a.count), 0),
        autonomouslyResolved: agentSessions.find((a: any) => a.status === 'resolved')?.count || 0,
        humanHandoffs: agentSessions.find((a: any) => a.status === 'handoff')?.count || 0,
      }
    : null;

  if (isLoading) {
    return <div className="text-on-surface-variant font-code-sm">Loading use</div>;
  }

  const loadError = (!realUsageData && usageError) || (!agentsData && agentsError);
  if (loadError) {
    return (
      <div className="card rounded-xl p-6 border border-white/5 flex items-center justify-between gap-4 max-w-4xl">
        <p className="text-error text-xs">Usage unavailable: {loadError.message}</p>
        <button
          type="button"
          onClick={() => { refetchUsage(); refetchAgents(); }}
          className={BTN}
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl animate-in fade-in duration-300">
      
      <div className="flex items-baseline gap-3">
        <span className="text-xs text-outline">Tokens observed ({sinceDays}d)</span>
        <span className="text-[20px] font-semibold text-on-surface tabular-nums">{formatTokens(observedTotal)}</span>
      </div>

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Agent sessions</h3>
      {agentData ? (
        <p className="text-sm text-on-surface-variant tabular-nums">
          {agentData.totalSessions7d} in 7 days, {agentData.activeSessions} active now, {agentData.autonomouslyResolved} resolved, {agentData.humanHandoffs} handed to you
        </p>
      ) : (
        <p className="text-sm text-outline">No agent sessions recorded yet</p>
      )}

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Coding agents</h3>

      {/* Coding Agents — real accounts + observed tokens from /system/agents */}
      <div className="divide-y divide-white/5">
        {agentsLoading ? (
          <div className="text-on-surface-variant font-code-sm">Loading agents</div>
        ) : agents.length === 0 ? (
          <div className="card rounded-xl p-6 border border-white/5 text-on-surface-variant font-code-sm text-center">
            No coding agents detected
          </div>
        ) : (
          agents.map((agent) => {
            const meta = AGENT_META[agent.agent] ?? {
              label: agent.agent,
              icon: <span className="material-symbols-outlined text-xl text-on-surface-variant">smart_toy</span>,
            };
            const accountLine = !agent.connected ? "Not connected" : agent.account || agent.note || "Signed in";
            return (
              <div key={agent.agent} className="py-3 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-surface-container-highest flex items-center justify-center border border-white/5">
                    {meta.icon}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-[15px] font-semibold text-on-surface text-on-surface">{meta.label}</h4>
                      {agent.plan && (
                        <span className="text-xs bg-white/10 text-on-surface-variant px-1.5 py-0.5 rounded">
                          {agent.plan}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-on-surface-variant">{accountLine}</p>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-sm font-semibold text-on-surface font-code-sm">
                    {agent.tokens ? formatTokens(agent.tokens.totalTokens) : "—"}
                  </div>
                  {agent.tokens && agent.tokens.freshTokens !== undefined && agent.tokens.cacheReadTokens !== undefined ? (
                    <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">
                      {formatTokens(agent.tokens.freshTokens)} fresh / {formatTokens(agent.tokens.cacheReadTokens)} cache
                    </div>
                  ) : agent.tokens ? (
                    <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">
                      {formatTokens(agent.tokens.inputTokens)} in / {formatTokens(agent.tokens.outputTokens)} out
                    </div>
                  ) : (
                    <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">last {sinceDays}d</div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <p className="text-xs text-on-surface-variant/60 mt-3 ml-1">
        Usage observed by VibeOps from local session logs, across all projects. Provider quotas and reset times are not visible here
      </p>

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Subscription accounts</h3>
      {accountLanes.length === 0 ? (
        <div className="text-sm text-on-surface-variant ml-1">No accounts</div>
      ) : (
        <div className="divide-y divide-white/5">
          {accountLanes.flatMap((lane) => lane.accounts.map((a) => (
            <div key={`${lane.agent}-${a.id}`} className="py-2 flex justify-between items-center text-sm">
              <span className="text-on-surface">{lane.agent} • {a.label || a.id}</span>
              <span className="font-code-sm text-on-surface-variant">{a.runs} runs · {a.state.limitHits ?? 0} limit hits</span>
            </div>
          )))}
        </div>
      )}

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Logged use</h3>

      {realUsageData?.perTicket && realUsageData.perTicket.length > 0 && (
        <div className="mb-6">
          <h4 className="font-code-sm text-on-surface-variant/70 text-xs mb-2 ml-1">By ticket</h4>
          <div className="divide-y divide-white/5">
            {realUsageData.perTicket.map((row: any) => (
              <div key={row.ticketId} className="py-2 flex justify-between items-center text-sm">
                <div className="flex flex-col truncate pr-4">
                  <span className="text-on-surface truncate">{row.title}</span>
                  <span className="text-xs text-on-surface-variant/60">{row.calls} calls</span>
                </div>
                <span className="font-code-sm text-on-surface-variant shrink-0">{formatTokens(Number(row.tokens) || 0)} tokens</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="divide-y divide-white/5">
        {usageLogs.length === 0 ? (
          <p className="text-sm text-outline">Nothing logged yet. <Link to="/forge" className="text-on-surface underline">Run a ticket in Forge</Link></p>
        ) : (
          usageLogs.map((row: any, i: number) => (
            <div key={`${row.provider}-${row.model}-${i}`} className="py-2 flex justify-between items-center text-sm">
              <span className="text-on-surface">{row.provider} • {row.model}</span>
              <span className="font-code-sm text-on-surface-variant">{formatTokens(Number(row.tokens) || 0)} tokens</span>
            </div>
          ))
        )}
      </div>

    </div>
  );
}
