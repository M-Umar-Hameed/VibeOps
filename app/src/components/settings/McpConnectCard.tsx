import { BTN } from "../../lib/ui.js";
import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiFetch } from "../../api/client.js";

type McpConfig = {
  url: string;
  claudeCode: { command: string };
};

type InstallResult = { path: string; backedUp: boolean };
type InstallableClient = "cursor" | "gemini";

const getMcpConfig = () => apiFetch("/mcp/config", {}) as Promise<McpConfig>;
const installMcp = (client: InstallableClient) =>
  apiFetch("/mcp/install", { method: "POST", body: { client } }) as Promise<InstallResult>;

function InstallRow({ label, client }: { label: string; client: InstallableClient }) {
  const install = useMutation({ mutationFn: () => installMcp(client) });

  return (
    <div className="flex items-center justify-between gap-4 py-3 border-b border-white/5 last:border-0">
      <div>
        <div className="text-sm text-on-surface font-medium">{label}</div>
        {install.isSuccess && (
          <div className="text-xs text-on-surface-variant mt-1 break-all">
            Wrote {install.data.path}
            {install.data.backedUp ? " (backed up existing config)" : ""}
          </div>
        )}
        {install.isError && (
          <div className="text-xs text-error mt-1">
            {install.error instanceof Error ? install.error.message : "Install failed"}
          </div>
        )}
      </div>
      <button
        className={BTN}
        onClick={() => install.mutate()}
        disabled={install.isPending}
      >
        <span className="material-symbols-outlined text-base">{install.isSuccess ? "check" : "download"}</span>
        {install.isSuccess ? "Installed" : install.isPending ? "Installing..." : "Install"}
      </button>
    </div>
  );
}

export function McpConnectCard() {
  const configQ = useQuery({ queryKey: ["mcpConfig"], queryFn: getMcpConfig });
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  async function copyCommand() {
    if (!configQ.data) return;
    setCopyError(null);
    try {
      const { command } = await apiFetch("/mcp/command", {}) as { command: string };
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      setCopied(false);
      setCopyError(e instanceof Error ? e.message : "Could not copy command");
    }
  }

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <h3 className="text-[15px] font-semibold text-on-surface">Setup</h3>

      <div className="flex-1 flex flex-col gap-4">
        {configQ.isLoading && <div className="text-sm text-on-surface-variant">Loading</div>}
        {configQ.isError && (
          <div className="bg-error-container/20 border border-error p-4 rounded-lg text-error text-sm">
            {configQ.error instanceof Error ? configQ.error.message : "Failed to load MCP config"}
          </div>
        )}

        {configQ.data && (
          <>
            <p className="text-xs text-on-surface-variant">The agent gets a member key. It cannot approve or promote.</p>

            <div>
              <label className="text-xs text-on-surface-variant mb-1 block">MCP address</label>
              <div className="w-full bg-surface-container-lowest border border-white/10 rounded-lg px-3 py-2 text-sm text-on-surface font-code-sm break-all">
                {configQ.data.url}
              </div>
            </div>

            <div>
              <label className="text-xs text-on-surface-variant mb-1 block">Claude Code</label>
              <div className="flex gap-2 items-start">
                <code
                  role="group"
                  aria-label="Claude Code command"
                  className="flex-1 min-w-0 bg-surface-container-lowest border border-white/10 rounded-lg px-3 py-2 text-sm text-on-surface font-code-sm break-all"
                >
                  {configQ.data.claudeCode.command}
                </code>
                <button
                  className={BTN}
                  onClick={copyCommand}
                >
                  <span className="material-symbols-outlined text-base">{copied ? "check" : "content_copy"}</span>
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <p className="text-xs text-on-surface-variant mt-1">Copy puts your key into the command.</p>
              {copyError && <div className="text-xs text-error mt-1">{copyError}</div>}
            </div>

            <InstallRow label="Cursor" client="cursor" />
            <InstallRow label="Gemini" client="gemini" />
          </>
        )}
      </div>
    </div>
  );
}
