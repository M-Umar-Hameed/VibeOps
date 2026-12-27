import { BTN } from "../../lib/ui.js";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../../lib/api.js";
import { shownModel } from "../../api/chat.js";
import { fetchAccounts, ACCOUNTS_KEY } from "./AccountsCard.js";

type AgentTokens = {
  inputTokens: number; outputTokens: number; totalTokens: number; sessions: number;
  freshTokens?: number; cacheReadTokens?: number; today?: number;
};
type AgentInfo = {
  agent: string;
  connected: boolean;
  account: string | null;
  plan?: string | null;
  authMode: string;
  note?: string;
  tokens: AgentTokens | null;
  accounts?: { label: string; tokens: AgentTokens }[];
};

const AGENT_LABEL: Record<string, string> = { claude: "Claude Code", antigravity: "Antigravity", codex: "Codex" };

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
    refetchInterval: (q) => ((q.state.data as { counting?: boolean } | undefined)?.counting ? 2000 : false),
  });
  const counting = !!agentsData?.counting;
  const agents: AgentInfo[] = agentsData?.agents ?? [];
  const failed: string[] = agentsData?.failed ?? [];
  const sinceDays = agentsData?.sinceDays ?? 7;

  const { data: accountsData } = useQuery({ queryKey: ACCOUNTS_KEY, queryFn: fetchAccounts });
  const accountLanes = (accountsData?.lanes ?? []).filter((l) => l.accounts.length > 0);

  const usageLogs = realUsageData?.usage ?? [];
  const observedTotal = agents.reduce((s, a) => s + (a.tokens?.totalTokens ?? 0), 0);

  const agentSessions: { agentName: string; status: string; count: number }[] = realUsageData?.agents ?? [];
  const sessionCounts = agentSessions.reduce(
    (acc, a) => {
      const n = Number(a.count) || 0;
      acc.total += n;
      if (a.status === "running") acc.running += n;
      else if (a.status === "passed") acc.passed += n;
      else if (a.status === "failed") acc.failed += n;
      return acc;
    },
    { total: 0, running: 0, passed: 0, failed: 0 },
  );

  if (isLoading) {
    return <div className="text-on-surface-variant text-sm">Loading usage</div>;
  }

  const loadError = (!realUsageData && usageError) || (!agentsData && agentsError);
  if (loadError) {
    return (
      <div className="card rounded-xl p-6 flex items-center justify-between gap-4 max-w-4xl">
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
    <div className="space-y-6 max-w-4xl">
      
      {!counting && observedTotal === 0 && !agents.some((a) => a.connected) ? (
        <p className="text-sm text-outline">No session logs of coding agents found on this computer</p>
      ) : (
        <div className="flex items-baseline gap-3">
          <span className="text-xs text-outline">Tokens observed ({sinceDays}d)</span>
          <span className="text-[20px] font-semibold text-on-surface tabular-nums">{counting ? "Counting" : formatTokens(observedTotal)}</span>
        </div>
      )}

      {sessionCounts.total > 0 && (
        <>
          <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Agent sessions</h3>
          <p className="text-sm text-on-surface-variant tabular-nums">
            {sessionCounts.total} in 7 days, {sessionCounts.running} running now, {sessionCounts.passed} passed, {sessionCounts.failed} failed
          </p>
        </>
      )}

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Coding agents</h3>

      {/* Coding agents: real accounts + observed tokens from /system/agents */}
      <div className="divide-y divide-white/5">
        {agentsLoading ? (
          <div className="text-on-surface-variant text-sm">Loading agents</div>
        ) : agents.length === 0 ? (
          <div className="py-3 text-sm text-on-surface-variant">
            No coding agents detected
          </div>
        ) : (
          agents.map((agent) => {
            const accountLine = !agent.connected ? "Not connected" : agent.account || agent.note || "Signed in";
            const noLogs = !agent.connected && agent.tokens?.totalTokens === 0;
            return (
              <div key={agent.agent} className="py-3 flex items-center justify-between gap-4">
                <div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-[15px] font-semibold text-on-surface">{AGENT_LABEL[agent.agent] ?? agent.agent}</h4>
                      {agent.plan && (
                        <span className="text-xs bg-white/10 text-on-surface-variant px-1.5 py-0.5 rounded">
                          {agent.plan}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-on-surface-variant">{accountLine}</p>
                    {agent.accounts?.map((a) => (
                      <p key={a.label} className="text-xs text-outline">{a.label}: {formatTokens(a.tokens.totalTokens)}{a.tokens.today ? `, today ${formatTokens(a.tokens.today)}` : ""}</p>
                    ))}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-sm font-semibold text-on-surface font-code-sm">
                    {noLogs ? "No logs" : agent.tokens ? formatTokens(agent.tokens.totalTokens) : counting ? "Counting" : "None"}
                  </div>
                  {!noLogs && (agent.tokens && agent.tokens.freshTokens !== undefined && agent.tokens.cacheReadTokens !== undefined ? (
                    <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">
                      {formatTokens(agent.tokens.freshTokens)} fresh / {formatTokens(agent.tokens.cacheReadTokens)} cache
                    </div>
                  ) : agent.tokens ? (
                    <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">
                      {formatTokens(agent.tokens.inputTokens)} in / {formatTokens(agent.tokens.outputTokens)} out
                    </div>
                  ) : (
                    <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">last {sinceDays}d</div>
                  ))}
                  {!!agent.tokens?.today && <div className="text-xs text-on-surface-variant/70 font-code-sm mt-0.5">today {formatTokens(agent.tokens.today)}</div>}
                </div>
              </div>
            );
          })
        )}
      </div>

      {failed.map((agent) => (
        <p key={agent} className="text-error text-xs">Could not read the logs of {agent}</p>
      ))}

      <p className="text-xs text-outline mt-3">
        Usage observed by VibeOps from local session logs, across all projects. Provider quotas and reset times are not visible here
      </p>

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Subscription accounts</h3>
      {accountLanes.length === 0 ? (
        <div className="text-sm text-on-surface-variant">No accounts</div>
      ) : (
        <div className="divide-y divide-white/5">
          {accountLanes.flatMap((lane) => lane.accounts.map((a) => (
            <div key={`${lane.agent}-${a.id}`} className="py-2 flex justify-between items-center text-sm">
              <span className="text-on-surface">{lane.agent} / {a.label || a.id}</span>
              <span className="font-code-sm text-on-surface-variant">{a.runs} runs, {a.state.limitHits ?? 0} limit hits</span>
            </div>
          )))}
        </div>
      )}

      <h3 className="text-[15px] font-semibold text-on-surface pt-4 border-t border-white/10">Logged use</h3>

      {realUsageData?.perTicket && realUsageData.perTicket.length > 0 && (
        <div className="mb-6">
          <h4 className="text-on-surface-variant text-xs mb-2">By ticket (Top 10 by tokens)</h4>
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
              <span className="text-on-surface">{row.provider} / {shownModel(row.model)}</span>
              <span className="font-code-sm text-on-surface-variant">{formatTokens(Number(row.tokens) || 0)} tokens{Number(row.estimatedTokens) > 0 ? " (estimated)" : ""}</span>
            </div>
          ))
        )}
      </div>

    </div>
  );
}
