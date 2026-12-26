import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect, type FormEvent } from "react";
import { api } from "../../lib/api.js";
import { pickFolder, dialogAvailable } from "../../lib/native-dialog.js";
import { useProject } from "../../context/project.js";

type ScanEntry = { name: string; path: string; isGit: boolean; alreadyProject: boolean };
type ScanResult =
  | ScanEntry[]
  | { selfIsGit: true; name: string; alreadyProject: boolean; entries: ScanEntry[]; truncated?: boolean }
  | { selfIsGit: false; entries: ScanEntry[]; truncated: true };

export function ImportFromFolder() {
  const { refreshProjects } = useProject();
  const [open, setOpen] = useState(false);
  const [canBrowse, setCanBrowse] = useState(false);
  const [folderPath, setFolderPath] = useState("");
  const [entries, setEntries] = useState<ScanEntry[] | null>(null);
  const [selfInfo, setSelfInfo] = useState<{ name: string; alreadyProject: boolean } | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [showSubfolders, setShowSubfolders] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { dialogAvailable().then(setCanBrowse); }, []);

  const scan = async (path: string) => {
    setError("");
    setBusy(true);
    try {
      const result = (await api.post("/projects/scan", { path })) as ScanResult;
      if (Array.isArray(result)) {
        setSelfInfo(null);
        setShowSubfolders(false);
        setTruncated(false);
        setEntries(result);
        setChecked(new Set(result.filter((e) => e.isGit && !e.alreadyProject).map((e) => e.path)));
      } else if (result.selfIsGit) {
        setSelfInfo({ name: result.name, alreadyProject: result.alreadyProject });
        setShowSubfolders(false);
        setTruncated(!!result.truncated);
        setEntries(result.entries);
        setChecked(result.alreadyProject ? new Set() : new Set([path]));
      } else {
        setSelfInfo(null);
        setShowSubfolders(false);
        setTruncated(!!result.truncated);
        setEntries(result.entries);
        setChecked(new Set(result.entries.filter((e) => e.isGit && !e.alreadyProject).map((e) => e.path)));
      }
    } catch (err: any) {
      setError(err.message || "Failed to scan folder");
      setEntries(null);
      setSelfInfo(null);
      setTruncated(false);
    } finally {
      setBusy(false);
    }
  };

  const handleBrowse = async () => {
    setError("");
    try {
      const dir = await pickFolder();
      if (dir) { setFolderPath(dir); await scan(dir); }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open folder picker");
    }
  };

  const handleScanSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (folderPath) await scan(folderPath);
  };

  const toggle = (path: string) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  };

  const eligiblePaths = (entries ?? []).filter((e) => e.isGit && !e.alreadyProject).map((e) => e.path);
  const allSelected = eligiblePaths.length > 0 && eligiblePaths.every((p) => checked.has(p));
  const toggleAll = () => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (allSelected) eligiblePaths.forEach((p) => next.delete(p));
      else eligiblePaths.forEach((p) => next.add(p));
      return next;
    });
  };

  const reset = () => {
    setOpen(false);
    setFolderPath("");
    setEntries(null);
    setSelfInfo(null);
    setTruncated(false);
    setShowSubfolders(false);
    setChecked(new Set());
    setError("");
  };

  const handleImport = async () => {
    if (!entries) return;
    setError("");
    setBusy(true);
    try {
      const items: { name: string; path: string }[] = [];
      if (selfInfo && checked.has(folderPath)) items.push({ name: selfInfo.name, path: folderPath });
      for (const e of entries) if (checked.has(e.path)) items.push({ name: e.name, path: e.path });
      await api.post("/projects/import", { items });
      await refreshProjects();
      reset();
    } catch (err: any) {
      setError(err.message || "Failed to import");
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-full flex items-center gap-3 h-9 px-3 rounded-lg text-sm text-on-surface-variant hover:bg-white/5 hover:text-on-surface transition-colors duration-150 cursor-pointer"
      >
        <span className="material-symbols-outlined text-[18px] w-5 text-center shrink-0">folder_open</span>
        Import from folder...
      </button>
    );
  }

  return (
    <div className="p-3 bg-white/5 rounded-lg border border-white/10 flex flex-col gap-3">
      <form onSubmit={handleScanSubmit} className="flex gap-2">
        <input
          type="text"
          placeholder="Folder path..."
          value={folderPath}
          onChange={(e) => setFolderPath(e.target.value)}
          disabled={busy}
          className={`${FIELD} flex-1 min-w-0`}
        />
        {canBrowse ? (
          <button type="button" onClick={handleBrowse} disabled={busy} className={`${BTN} shrink-0`}>
            Browse
          </button>
        ) : (
          <button type="submit" disabled={!folderPath || busy} className={`${BTN} shrink-0`}>
            Scan
          </button>
        )}
      </form>

      {error && <div className="text-xs text-error">{error}</div>}

      {(entries || selfInfo) && (
        <div className="flex flex-col gap-2">
          {selfInfo && (
            <label className="flex items-center gap-2 text-sm text-on-surface border border-white/10 rounded-lg px-2 py-1.5">
              <input
                type="checkbox"
                checked={checked.has(folderPath)}
                disabled={selfInfo.alreadyProject}
                onChange={() => toggle(folderPath)}
              />
              <span className="flex-1">This folder is a git repository. Import it as one project.</span>
              {selfInfo.alreadyProject && (
                <span className="text-xs text-on-surface-variant">already imported</span>
              )}
            </label>
          )}

          {selfInfo && entries && entries.length > 0 && (
            <button
              type="button"
              onClick={() => setShowSubfolders((v) => !v)}
              className="text-xs text-on-surface-variant hover:text-on-surface text-left cursor-pointer"
            >
              {showSubfolders ? "Hide subfolders" : "Show subfolders anyway"}
            </button>
          )}

          {(!selfInfo || showSubfolders) && entries && (
            <>
              {entries.length === 0 && (
                <div className="text-xs text-on-surface-variant">No subdirectories found.</div>
              )}
              {truncated && (
                <div className="text-xs text-on-surface-variant">Showing the first 200 folders</div>
              )}
              {eligiblePaths.length > 0 && (
                <label className="flex items-center gap-2 text-xs text-on-surface-variant">
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} />
                  Select all
                </label>
              )}
              {entries.map((e) => (
                <label
                  key={e.path}
                  className={`flex items-center gap-2 text-sm text-on-surface ${!e.isGit && !e.alreadyProject ? "opacity-50" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={checked.has(e.path)}
                    disabled={e.alreadyProject}
                    onChange={() => toggle(e.path)}
                  />
                  <span className="truncate flex-1">{e.name}</span>
                  <span className="text-xs text-on-surface-variant">
                    {e.alreadyProject ? "already imported" : e.isGit ? "git" : "not git"}
                  </span>
                </label>
              ))}
            </>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleImport}
              disabled={busy || checked.size === 0}
              className={`${BTN} flex-1`}
            >
              Import ({checked.size})
            </button>
            <button type="button" onClick={reset} disabled={busy} className={BTN}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
