import { AIUsageTab } from "../components/settings/AIUsageTab.js";
import { ForgeResults } from "../components/settings/ForgeResults.js";

export function UsageScreen() {
  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden">
      <div className="shrink-0 px-4 md:px-8 pt-6 pb-4">
        <h1 className="text-[20px] font-semibold text-on-surface">Usage</h1>
        <p className="text-xs text-outline mt-1">Token use read from local session logs</p>
      </div>
      <div className="@container flex-1 overflow-y-auto px-4 md:px-8 pb-8 terminal-scroll">
        <div className="space-y-6 max-w-4xl">
          <AIUsageTab />
          <ForgeResults />
        </div>
      </div>
    </div>
  );
}
