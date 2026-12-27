import { BTN, BTN_MAIN, FIELD } from "../../lib/ui.js";
import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { getSettings, saveSettings, detectLocalNode, DEFAULT_BASE_URL } from "../../settings.js";
import { projects } from "../../api/projects.js";
import { apiFetch } from "../../api/client.js";
import { AuthError } from "../../api/errors.js";
import { queryClient, refetchFailed } from "../../lib/queryClient.js";
import { formatAge } from "../../routes/knowledge.js";
import { getNotifyEnabled, setNotifyEnabled } from "../../lib/notify.js";
import { BrowserGrantsCard } from "./BrowserGrantsCard.js";
import { ActorsCard } from "./ActorsCard.js";
import { StorageSection } from "./StorageSection.js";

type BackupStatus = {
  lastLocalExport: { at: string; path: string } | null;
  lastExportError?: { at: string; error: string } | null;
};

// formatAge counts whole days; an export is usually younger.
function exportAge(at: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return formatAge(at);
}

function LastExport() {
  const { data, error } = useQuery(
    { queryKey: ["settings", "backup"], queryFn: () => apiFetch("/system/backup", {}) as Promise<BackupStatus> },
    queryClient,
  );
  const last = data?.lastLocalExport;
  const failed = data?.lastExportError;
  const newerFailure = failed && (!last || Date.parse(failed.at) > Date.parse(last.at)) ? failed : null;
  return (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span className="text-on-surface-variant">Last export</span>
      {error ? <span className="text-xs text-error">{error.message}</span>
        : !data ? <span className="text-outline">Checking</span>
        : newerFailure ? <span className="text-xs text-error" title={last?.path}>{`Failed ${exportAge(newerFailure.at)}: ${newerFailure.error}`}</span>
        : <span className="text-on-surface" title={last?.path}>{last ? exportAge(last.at) : "None yet"}</span>}
    </div>
  );
}

export function LocalNodeTab({ rejected }: { rejected: boolean }) {
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL);
  const [apiKey, setApiKey] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [commandCopied, setCommandCopied] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [notifyOn, setNotifyOn] = useState(() => getNotifyEnabled());

  useEffect(() => {
    getSettings().then((s) => {
      setBaseUrl(s.baseUrl);
      setApiKey(s.apiKey);
      // Probe on load so the uplink readout shows truth instead of WAITING
      // until someone thinks to press Test connection.
      projects.list().then(() => setStatus("ok")).catch((e) => setStatus(e instanceof AuthError ? "refused" : "bad"));
    });
  }, []);

  async function test(s = { baseUrl, apiKey }) {
    setTesting(true);
    setStatus(null);
    await saveSettings(s);
    refetchFailed();
    try {
      await projects.list();
      setStatus("ok");
    }
    catch (e) {
      setStatus(e instanceof AuthError ? "refused" : "bad");
    }
    setTesting(false);
  }
  
  async function copyExtensionKey() {
    setKeyError(null);
    try {
      const { apiKey: memberKey } = await apiFetch("/mcp/extension-key", {});
      await navigator.clipboard.writeText(memberKey);
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 2000);
    } catch (e) {
      setKeyError(e instanceof Error ? e.message : "Could not copy the key");
    }
  }

  async function copyCreateCommand() {
    setCommandError(null);
    try {
      await navigator.clipboard.writeText("npm run key");
      setCommandCopied(true);
      setTimeout(() => setCommandCopied(false), 1500);
    } catch (e) {
      setCommandError(e instanceof Error ? e.message : "Could not copy the command");
    }
  }

  async function save() {
    setSaving(true);
    try {
      await saveSettings({ baseUrl, apiKey });
      refetchFailed();
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } finally {
      setSaving(false);
    }
  }

  async function detect() {
    const found = await detectLocalNode();
    if (found) {
      setBaseUrl(found.baseUrl);
      setApiKey(found.apiKey);
      await saveSettings(found);
      await test(found);
    } else {
      setStatus("bad");
    }
  }

  return (
    <div className="max-w-4xl">
      <div className="mb-8 border-b border-white/10 pb-6">
        <h2 className="text-[15px] font-semibold text-on-surface mb-2">Local server</h2>
        <p className="text-on-surface-variant text-sm">Connection of this window to the VibeOps server</p>
      </div>

      {(rejected || status === "refused") && (
        <div className="bg-error-container/20 border border-error/50 p-4 rounded-lg text-error text-sm mb-4">
          The server refused this key. Check it and save again.
        </div>
      )}

      <div className="space-y-4">
        <div className="card p-6 rounded-xl flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <label htmlFor="local-node-token" className="text-xs text-on-surface-variant">API key</label>
            <input
              id="local-node-token"
              type="password"
              className={`${FIELD} w-full font-code-sm`}
              placeholder="Paste your API key here"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="local-node-url" className="text-xs text-on-surface-variant">Server address</label>
            <input
              id="local-node-url"
              type="text"
              className={`${FIELD} w-full font-code-sm`}
              placeholder={DEFAULT_BASE_URL}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={BTN_MAIN} onClick={save} disabled={saving}>
              {saving ? "Saving..." : saved ? "Saved" : "Save"}
            </button>
            <button type="button" className={BTN} onClick={() => test()} disabled={testing}>
              {testing && <span className="material-symbols-outlined text-[18px] animate-spin">progress_activity</span>}
              Test connection
            </button>
            <button type="button" className={BTN} onClick={detect} disabled={testing}>
              Find the local server
            </button>
          </div>

          {status && status !== "ok" && (
            <div className="border-t border-white/10 pt-4 flex flex-col gap-2">
              <h4 className="text-sm font-semibold text-on-surface">Need a key?</h4>
              <p className="text-xs text-on-surface-variant">On the computer of the server, create a new key in a terminal:</p>
              <div className="flex items-center gap-2">
                <code className="h-9 flex items-center px-3 rounded-lg bg-surface-container-lowest border border-white/10 text-xs font-code-sm text-on-surface">npm run key</code>
                <button type="button" className={BTN} onClick={copyCreateCommand}>{commandCopied ? "Copied" : "Copy"}</button>
              </div>
              {commandError && <div className="text-xs text-error">{commandError}</div>}
            </div>
          )}

          <div className="border-t border-white/10 pt-4 flex items-center justify-between text-sm">
            <span className="text-on-surface-variant">Connection</span>
            <span className="inline-flex items-center gap-2 text-on-surface">
              <span className={`w-2 h-2 rounded-full ${status === "ok" ? "bg-green-500" : status ? "bg-red-500" : "bg-outline"}`} />
              {status === "ok" ? "Connected" : status === "refused" ? "Key refused" : status === "bad" ? "Not connected" : "Checking"}
            </span>
          </div>
          <LastExport />
          <label className="border-t border-white/10 pt-4 flex items-center justify-between gap-4 text-sm text-on-surface cursor-pointer">
            <span>Notifications when VibeOps is in the background</span>
            <input
              type="checkbox"
              checked={notifyOn}
              onChange={(e) => {
                setNotifyOn(e.target.checked);
                setNotifyEnabled(e.target.checked);
              }}
            />
          </label>
        </div>

        <div className="card p-6 rounded-xl">
          <h4 className="text-[15px] font-semibold text-on-surface mb-1">Browser extension</h4>
          <p className="text-xs text-on-surface-variant leading-relaxed mb-4">
            The browser agent extension connects to this server with a member key, not the key above.
            Load it in Chrome (<code className="font-code-sm">chrome://extensions</code>, Developer mode, Load unpacked), click its
            toolbar button and paste the key.
          </p>
          <button
            className={BTN}
            onClick={copyExtensionKey}
          >
            <span className="material-symbols-outlined text-base">{keyCopied ? "check" : "content_copy"}</span>
            {keyCopied ? "Copied" : "Copy key for the extension"}
          </button>
          {keyError && <div className="text-xs text-error mt-2">{keyError}</div>}
        </div>

        <BrowserGrantsCard />

        <StorageSection />

        <ActorsCard />
      </div>
    </div>
  );
}
