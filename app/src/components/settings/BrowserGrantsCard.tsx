import { BTN, FIELD } from "../../lib/ui.js";
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";

type Grant = { origin: string; mode: "read" | "act" };

export function BrowserGrantsCard() {
  const qc = useQueryClient();
  const [origin, setOrigin] = useState("");
  const [formError, setFormError] = useState("");

  const { data } = useQuery({
    queryKey: ["settings", "browserGrants"],
    queryFn: async () => await api.get("/settings/browserGrants"),
  });

  let grants: Grant[] = [];
  try { const g = JSON.parse(data?.value ?? "[]"); if (Array.isArray(g)) grants = g; } catch { grants = []; }

  const save = useMutation({
    mutationFn: async (next: Grant[]) => { await api.patch("/settings/browserGrants", { value: JSON.stringify(next) }); },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings", "browserGrants"] }),
  });

  const add = () => {
    const raw = origin.trim();
    if (!raw) return;
    let normalized: string;
    try {
      const parsed = new URL(raw).origin;
      if (!parsed || parsed === "null") throw new Error("invalid");
      normalized = parsed.toLowerCase();
    } catch {
      setFormError("Enter a full address like https://github.com");
      return;
    }
    setFormError("");
    save.mutate(
      [...grants.filter((g) => g.origin.toLowerCase() !== normalized), { origin: normalized, mode: "act" }],
      { onSuccess: () => setOrigin("") },
    );
  };
  const remove = (o: string) => save.mutate(grants.filter((g) => g.origin !== o));

  return (
    <div className="card p-6 rounded-xl">
      <h4 className="text-[15px] font-semibold text-on-surface mb-1">Sites the browser agent may act on</h4>
      <p className="text-xs text-on-surface-variant leading-relaxed mb-4">
        On these sites the agent may click, type and select. It can read every page without this.
      </p>
      <div className="flex gap-2 mb-4">
        <input
          type="text"
          className={`${FIELD} flex-1 min-w-0 font-code-sm`}
          aria-label="Origin"
          placeholder="https://github.com"
          value={origin}
          onChange={(e) => { setOrigin(e.target.value); setFormError(""); }}
        />
        <button
          onClick={add}
          disabled={save.isPending}
          className={BTN}
        >
          Allow
        </button>
      </div>
      {(formError || save.error) && (
        <p className="text-error text-xs mb-3">{formError || (save.error as Error).message}</p>
      )}
      {grants.length === 0 ? (
        <p className="text-xs text-outline">No sites yet</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {grants.map((g) => (
            <li key={g.origin} className="flex items-center justify-between text-sm text-on-surface border border-white/10 rounded-lg h-11 px-3">
              <span className="font-code-sm truncate">{g.origin}{g.mode === "read" ? ", read only" : ""}</span>
              <button onClick={() => remove(g.origin)} className="text-on-surface-variant text-xs hover:text-on-surface cursor-pointer">Remove</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
