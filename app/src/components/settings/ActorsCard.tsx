import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect, type FormEvent } from "react";
import { actors } from "../../api/actors.js";
import type { Actor } from "../../api/types.js";

export function ActorsCard() {
  const [list, setList] = useState<Actor[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  async function onRevoke(id: string) {
    if (confirmingId !== id) {
      setConfirmingId(id);
      return;
    }
    setRevokeError(null);
    try {
      await actors.revoke(id);
      setConfirmingId(null);
      load();
    } catch (err) {
      setRevokeError(err instanceof Error ? err.message : "Failed to revoke actor");
      setConfirmingId(null);
    }
  }

  function load() {
    actors
      .list()
      .then(setList)
      .catch((e) => setListError(e instanceof Error ? e.message : "Failed to load actors"));
  }

  useEffect(() => { load(); }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      const result = await actors.create({ name, kind: "agent", role: "member" });
      setNewKey(result.apiKey);
      setName("");
      load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "Failed to create agent key");
    }
    setCreating(false);
  }

  function copyKey() {
    if (!newKey) return;
    navigator.clipboard.writeText(newKey).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  }

  return (
    <div className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">Actors</h3>
        <p className="text-xs text-on-surface-variant mt-1">Every person and every agent has a key of its own. The key decides what they may do, and each change of a ticket is recorded under its name. Revoke a key to lock that agent out.</p>
      </div>

      <div className="flex-1 flex flex-col gap-4">
        {listError && (
          <div className="bg-error-container/20 border border-error p-4 rounded-lg text-error text-sm">
            {listError}
          </div>
        )}

        <div className="flex flex-col">
          {revokeError && (
            <div className="bg-error-container/20 border border-error p-3 rounded-lg text-error text-xs mb-2">
              {revokeError}
            </div>
          )}
          {list.map((a) => (
            <div key={a.id} className="flex items-center justify-between gap-4 py-3 border-b border-white/5 last:border-0">
              <span className="text-sm text-on-surface font-medium">{a.name}</span>
              <div className="flex items-center gap-2">
                <span className="text-xs text-on-surface-variant">{a.kind}</span>
                <span className="text-xs text-on-surface-variant">{a.role}</span>
                {a.revoked ? (
                  <span className="text-xs text-outline">revoked</span>
                ) : a.name !== "owner" ? (
                  <button
                    type="button"
                    onClick={() => onRevoke(a.id)}
                    className={BTN}
                  >
                    {confirmingId === a.id ? "Confirm revoke?" : "Revoke"}
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>

        <form onSubmit={onSubmit} className="sticky bottom-0 z-10 bg-surface-container flex flex-col gap-1 pt-4 border-t border-white/10">
          <label className="text-xs text-on-surface-variant block">New agent key</label>
          <div className="flex gap-2">
            <input
              type="text"
              required
              className={`${FIELD} flex-1 min-w-0`}
              aria-label="Agent name"
              placeholder="Agent name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="submit"
              className={BTN}
              disabled={creating}
            >
              {creating ? "Creating..." : "Create"}
            </button>
          </div>
          {createError && <div className="text-xs text-error">{createError}</div>}
        </form>

        {newKey && (
          <div className="flex flex-col gap-2">
            <div className="flex gap-2">
              <input
                type="text"
                readOnly
                aria-label="Generated agent key"
                value={newKey}
                className={`${FIELD} flex-1 min-w-0 font-code-sm`}
              />
              <button
                type="button"
                onClick={copyKey}
                className={BTN}
              >
                <span className="material-symbols-outlined text-base">{copied ? "check" : "content_copy"}</span>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <p className="text-xs text-on-surface">Store it now. It cannot be retrieved later.</p>
          </div>
        )}
      </div>
    </div>
  );
}
