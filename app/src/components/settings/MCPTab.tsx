import { McpConnectCard } from "./McpConnectCard.js";

export function MCPTab() {
  return (
    <div className="max-w-4xl">
      <div className="mb-8 border-b border-white/10 pb-6">
        <h2 className="text-[15px] font-semibold text-on-surface mb-2">Connect an agent</h2>
        <p className="text-on-surface-variant text-sm max-w-2xl">
          Agents connect to VibeOps over MCP. Claude Code, Cursor and Gemini need the address below.
        </p>
      </div>

      <McpConnectCard />
    </div>
  );
}
