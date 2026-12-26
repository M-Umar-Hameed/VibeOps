import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { causeLabel } from "../../lib/run-summary.js";
import { shownModel } from "../../api/chat.js";

export type WorkerResultRow = {
  lane: string;
  model: string | null;
  tickets: number;
  firstTry: number;
  passed: number;
  medianMinutes: number | null;
  mostRefused: string | null;
};

export function ForgeResults() {
  const { data: agentsData, isLoading: agentsLoading } = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.get("/system/agents"),
  });
  const days = agentsData?.sinceDays ?? 30;

  const { data, isLoading, error } = useQuery({
    queryKey: ["forge-results", days],
    queryFn: () => api.get(`/forge/results?days=${days}`),
    enabled: !agentsLoading,
  });

  if (error) {
    return <p className="text-error text-xs">Results unavailable: {(error as Error).message}</p>;
  }
  if (agentsLoading || isLoading) return null;
  const rows: WorkerResultRow[] = Array.isArray(data) ? data : [];
  if (rows.length === 0) return null;

  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between gap-4 pt-4 border-t border-white/10">
        <h3 className="text-[15px] font-semibold text-on-surface">Results of the Forge</h3>
        <span className="text-xs text-outline">last {days} days</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="border-b border-white/10 text-left text-xs text-outline">
              <th className="py-2 pr-4 font-normal">Worker</th>
              <th className="py-2 pr-4 font-normal">Tickets</th>
              <th className="py-2 pr-4 font-normal">Right at the first try</th>
              <th className="py-2 pr-4 font-normal">Time (minutes)</th>
              <th className="py-2 font-normal">Refused most often for</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {rows.map((row) => {
              const few = row.tickets < 5;
              const pct = Math.round((100 * row.firstTry) / row.tickets);
              const worker = row.model ? `${row.lane} / ${shownModel(row.model)}` : row.lane;
              return (
                <tr key={`${row.lane}:${row.model ?? ""}`} className={few ? "text-outline" : "text-on-surface"}>
                  <td className="py-2 pr-4">{worker}</td>
                  <td className="py-2 pr-4 font-code-sm tabular-nums whitespace-nowrap">
                    {row.tickets}
                    {few ? <span className="ml-2 font-sans text-xs">few tickets</span> : null}
                  </td>
                  <td className="py-2 pr-4 font-code-sm tabular-nums whitespace-nowrap">
                    {pct}% ({row.firstTry} of {row.tickets})
                  </td>
                  <td className="py-2 pr-4 font-code-sm tabular-nums">
                    {row.medianMinutes === null ? "-" : row.medianMinutes}
                  </td>
                  <td className="py-2">{row.mostRefused ? causeLabel(row.mostRefused) : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
