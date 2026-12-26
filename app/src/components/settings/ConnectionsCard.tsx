import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { BTN, FIELD } from "../../lib/ui.js";
import { useProject } from "../../context/project.js";

export type McpServerItem = {
  id: string;
  name: string;
  enabled: boolean;
  kind: "http" | "stdio";
  state: "connected" | "off" | "failed";
  reason?: string;
  tools: number;
  url?: string;
  command?: string;
  args?: string[];
  headerNames: string[];
  envNames: string[];
};

export type ImportCandidate = {
  source: "claude" | "project";
  name: string;
  kind: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
  headerNames: string[];
  envNames: string[];
};

type KVRow = { key: string; value: string };

const SERVERS_KEY = ["chat", "mcp-servers"];

function splitArgs(raw: string): string[] {
  return raw.trim() ? raw.trim().split(/\s+/) : [];
}

function rowsToRecord(rows: KVRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.key.trim();
    if (k && r.value) out[k] = r.value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function ConnectionsCard() {
  const queryClient = useQueryClient();
  const { projects, activeProjectId } = useProject();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: SERVERS_KEY });

  const { data, error } = useQuery({
    queryKey: SERVERS_KEY,
    queryFn: async () => {
      const res = await api.get("/chat/mcp-servers");
      return Array.isArray(res?.servers) ? (res.servers as McpServerItem[]) : [];
    },
  });

  const [kind, setKind] = useState<"http" | "stdio">("http");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState<KVRow[]>([{ key: "", value: "" }]);
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envRows, setEnvRows] = useState<KVRow[]>([{ key: "", value: "" }]);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [pickedProjectId, setPickedProjectId] = useState("");
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const importProjectId = activeProjectId ?? (pickedProjectId || null);

  const add = useMutation({
    mutationFn: () => {
      const body = kind === "http"
        ? { name: name.trim(), kind: "http", url: url.trim(), headers: rowsToRecord(headers) }
        : { name: name.trim(), kind: "stdio", command: command.trim(), args: splitArgs(argsText), env: rowsToRecord(envRows) };
      return api.post("/chat/mcp-servers", body);
    },
    onSuccess: () => {
      setName("");
      setUrl("");
      setHeaders([{ key: "", value: "" }]);
      setCommand("");
      setArgsText("");
      setEnvRows([{ key: "", value: "" }]);
      invalidate();
    },
  });

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => api.patch(`/chat/mcp-servers/${id}`, { enabled }),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/chat/mcp-servers/${id}`),
    onSuccess: () => {
      setConfirmDelete(null);
      invalidate();
    },
  });

  const loadImport = useMutation({
    mutationFn: (projectId: string | null) => {
      const path = projectId ? `/chat/mcp-servers/import?project=${encodeURIComponent(projectId)}` : "/chat/mcp-servers/import";
      return api.get(path) as Promise<{ candidates?: ImportCandidate[] }>;
    },
    onSuccess: (res) => {
      setCandidates(Array.isArray(res?.candidates) ? res.candidates : []);
      setSelected(new Set());
      setImportOpen(true);
    },
  });

  const importSelected = useMutation({
    mutationFn: () => {
      const items = candidates
        .filter((c) => selected.has(`${c.source}:${c.name}`))
        .map((c) => ({ source: c.source, name: c.name }));
      return api.post("/chat/mcp-servers/import", {
        items,
        ...(importProjectId ? { projectId: importProjectId } : {}),
      });
    },
    onSuccess: () => {
      setImportOpen(false);
      setCandidates([]);
      setSelected(new Set());
      invalidate();
    },
  });

  const servers = data ?? [];
  const fullCommand = [command.trim(), ...splitArgs(argsText)].filter(Boolean).join(" ");
  const canAdd = name.trim() && (kind === "http" ? url.trim() : command.trim()) && !add.isPending;

  const updateRow = (rows: KVRow[], setRows: (r: KVRow[]) => void, idx: number, patch: Partial<KVRow>) => {
    setRows(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-[15px] font-semibold text-on-surface">External tools</h3>
          <p className="text-xs text-on-surface-variant mt-1">
            External MCP servers available to chat. Header and environment values are stored as secrets and never shown again.
          </p>
        </div>
        <button
          type="button"
          className={BTN}
          onClick={() => loadImport.mutate(importProjectId)}
          disabled={loadImport.isPending}
        >
          {loadImport.isPending && <span className="material-symbols-outlined text-sm animate-spin">progress_activity</span>}
          Import from Claude Code
        </button>
      </div>

      {error && <div className="text-error text-xs">{(error as Error).message}</div>}
      {loadImport.error && <div className="text-error text-xs">{(loadImport.error as Error).message}</div>}

      <div className="space-y-2">
        {servers.length === 0 && !error && (
          <div className="text-sm text-on-surface-variant">No MCP servers connected</div>
        )}
        {servers.map((s) => {
          const dot = s.state === "connected" ? "bg-green-500" : s.state === "failed" ? "bg-red-500" : "bg-outline";
          const toolLabel = `${s.tools} ${s.tools === 1 ? "tool" : "tools"}`;
          return (
            <div key={s.id} className={`p-3 rounded-lg border border-white/10 space-y-1 ${s.enabled ? "" : "opacity-60"}`}>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-semibold text-on-surface">{s.name}</span>
                <span className="inline-flex items-center gap-1.5 text-xs text-on-surface-variant">
                  <span className={`w-2 h-2 rounded-full ${dot}`} />
                  {s.state}
                </span>
                <span className="text-xs text-on-surface-variant">{toolLabel}</span>
                <div className="ml-auto flex gap-1 flex-wrap">
                  <button
                    type="button"
                    aria-label={s.enabled ? `Turn off ${s.name}` : `Turn on ${s.name}`}
                    className={BTN}
                    disabled={toggle.isPending}
                    onClick={() => toggle.mutate({ id: s.id, enabled: !s.enabled })}
                  >
                    {s.enabled ? "Turn off" : "Turn on"}
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${s.name}`}
                    className={BTN}
                    onClick={() => setConfirmDelete(s.id)}
                  >
                    Delete
                  </button>
                </div>
              </div>
              <div className="font-code-sm text-xs text-on-surface-variant break-all">
                {s.kind === "http" ? s.url : [s.command, ...(s.args ?? [])].filter(Boolean).join(" ")}
              </div>
              {(s.headerNames.length > 0 || s.envNames.length > 0) && (
                <div className="text-xs text-on-surface-variant">
                  {s.headerNames.length > 0 ? `Headers: ${s.headerNames.join(", ")}` : `Env: ${s.envNames.join(", ")}`}
                </div>
              )}
              {s.state === "failed" && s.reason && (
                <div className="text-error text-xs break-all">{s.reason}</div>
              )}
              {confirmDelete === s.id && (
                <div className="flex items-center gap-2 flex-wrap text-xs pt-1">
                  <span className="text-on-surface">Remove {s.name}?</span>
                  <button
                    type="button"
                    aria-label={`Confirm delete ${s.name}`}
                    className={BTN}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(s.id)}
                  >
                    Confirm
                  </button>
                  <button type="button" className={BTN} onClick={() => setConfirmDelete(null)}>Cancel</button>
                </div>
              )}
            </div>
          );
        })}
        {toggle.error && <div className="text-error text-xs">{(toggle.error as Error).message}</div>}
        {remove.error && <div className="text-error text-xs">{(remove.error as Error).message}</div>}
      </div>

      {importOpen && (
        <div className="p-4 rounded-lg border border-white/10 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-on-surface">Import from Claude Code</h4>
            <button type="button" className={BTN} onClick={() => setImportOpen(false)}>Close</button>
          </div>
          {!activeProjectId && projects.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <label htmlFor="mcpImportProject" className="text-xs text-on-surface-variant">Project</label>
              <select
                id="mcpImportProject"
                aria-label="Import project"
                value={pickedProjectId}
                onChange={(e) => {
                  const next = e.target.value;
                  setPickedProjectId(next);
                  setSelected(new Set());
                  loadImport.mutate(next || null);
                }}
                className={FIELD}
              >
                <option value="">No project (~/.claude.json only)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
          )}
          {candidates.length === 0 ? (
            <div className="text-xs text-on-surface-variant">No external servers found in ~/.claude.json or .mcp.json</div>
          ) : (
            <div className="space-y-2">
              {candidates.map((c) => {
                const key = `${c.source}:${c.name}`;
                const checked = selected.has(key);
                const where = c.source === "claude" ? "~/.claude.json" : ".mcp.json";
                const target = c.kind === "http" ? c.url : [c.command, ...(c.args ?? [])].filter(Boolean).join(" ");
                return (
                  <label key={key} className="flex items-start gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      aria-label={`Select ${c.name} from ${where}`}
                      checked={checked}
                      onChange={() => {
                        const next = new Set(selected);
                        if (checked) next.delete(key);
                        else next.add(key);
                        setSelected(next);
                      }}
                    />
                    <span className="min-w-0">
                      <span className="text-on-surface font-medium">{c.name}</span>{" "}
                      <span className="text-on-surface-variant">({where})</span>
                      {target && <span className="block font-code-sm text-on-surface-variant break-all">{target}</span>}
                      {c.headerNames.length > 0 && <span className="block text-on-surface-variant">Headers: {c.headerNames.join(", ")}</span>}
                      {c.envNames.length > 0 && <span className="block text-on-surface-variant">Env: {c.envNames.join(", ")}</span>}
                    </span>
                  </label>
                );
              })}
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  className={BTN}
                  disabled={selected.size === 0 || importSelected.isPending}
                  onClick={() => importSelected.mutate()}
                >
                  Add selected
                </button>
                {importSelected.error && <span className="text-error text-xs">{(importSelected.error as Error).message}</span>}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="pt-2 border-t border-white/10 space-y-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-on-surface-variant">Add connection</span>
          <div className="flex gap-0.5 bg-surface-container-lowest p-0.5 rounded-lg border border-white/10">
            {([["http", "HTTP"], ["stdio", "Command"]] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={kind === id}
                onClick={() => setKind(id)}
                className={`h-7 px-2.5 rounded-md text-xs cursor-pointer ${kind === id ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:text-on-surface"}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex gap-2 flex-wrap items-center">
          <input
            aria-label="Server name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name (e.g. docs)"
            className={FIELD}
          />
          {kind === "http" ? (
            <input
              aria-label="Server URL"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/mcp"
              className={`${FIELD} flex-1 min-w-60 font-code-sm`}
            />
          ) : (
            <>
              <input
                aria-label="Server command"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="Command"
                className={`${FIELD} min-w-40 font-code-sm`}
              />
              <input
                aria-label="Server arguments"
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder="Arguments (space-separated)"
                className={`${FIELD} flex-1 min-w-48 font-code-sm`}
              />
            </>
          )}
        </div>

        {kind === "http" ? (
          <div className="space-y-1.5">
            {headers.map((h, i) => (
              <div key={i} className="flex gap-2 flex-wrap items-center">
                <input
                  aria-label={`Header name ${i + 1}`}
                  value={h.key}
                  onChange={(e) => updateRow(headers, setHeaders, i, { key: e.target.value })}
                  placeholder="Header name"
                  className={FIELD}
                />
                <input
                  aria-label={`Header value ${i + 1}`}
                  type="password"
                  value={h.value}
                  onChange={(e) => updateRow(headers, setHeaders, i, { value: e.target.value })}
                  placeholder="Header value"
                  className={`${FIELD} flex-1 min-w-48`}
                />
              </div>
            ))}
            <button type="button" className={BTN} onClick={() => setHeaders([...headers, { key: "", value: "" }])}>
              Add header
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {envRows.map((ev, i) => (
              <div key={i} className="flex gap-2 flex-wrap items-center">
                <input
                  aria-label={`Env name ${i + 1}`}
                  value={ev.key}
                  onChange={(e) => updateRow(envRows, setEnvRows, i, { key: e.target.value })}
                  placeholder="Env name"
                  className={FIELD}
                />
                <input
                  aria-label={`Env value ${i + 1}`}
                  type="password"
                  value={ev.value}
                  onChange={(e) => updateRow(envRows, setEnvRows, i, { value: e.target.value })}
                  placeholder="Env value"
                  className={`${FIELD} flex-1 min-w-48`}
                />
              </div>
            ))}
            <button type="button" className={BTN} onClick={() => setEnvRows([...envRows, { key: "", value: "" }])}>
              Add env
            </button>
            {fullCommand && (
              <div className="text-xs text-on-surface-variant">
                Command: <code className="font-code-sm text-on-surface break-all">{fullCommand}</code>
              </div>
            )}
          </div>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            className={BTN}
            disabled={!canAdd}
            title={!canAdd ? "Enter a name and address or command" : undefined}
            onClick={() => add.mutate()}
          >
            Add server
          </button>
          {add.error && <span className="text-error text-xs">{(add.error as Error).message}</span>}
        </div>
      </div>
    </div>
  );
}
