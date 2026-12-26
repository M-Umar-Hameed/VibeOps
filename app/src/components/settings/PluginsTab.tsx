import { BTN, FIELD } from "../../lib/ui.js";
import { useState, useEffect, type FormEvent } from "react";
import { api } from "../../lib/api.js";

type MarketplaceSkill = { name: string; description: string; dir: string; installed: boolean };
type Marketplace = { url: string; skills: MarketplaceSkill[] };
type InstalledSkill = { name: string; dir: string; url: string; installedAt: string; present: boolean };
type RegistrySkill = { name: string; source: string; url: string; installs: number; installed: boolean };

export function PluginsTab() {
  const [installed, setInstalled] = useState<InstalledSkill[]>([]);
  const [localSkills, setLocalSkills] = useState<{ name: string; managed: boolean }[]>([]);
  const [marketplaces, setMarketplaces] = useState<Marketplace[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [newUrl, setNewUrl] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ key: string; message: string } | null>(null);

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<RegistrySkill[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  async function loadAll() {
    try {
      const [inst, mkts] = await Promise.all([
        api.get("/skills/installed") as Promise<InstalledSkill[]>,
        api.get("/skills/marketplaces") as Promise<Marketplace[]>
      ]);
      setInstalled(inst);
      setMarketplaces(mkts);
      setListError(null);
    } catch (e) {
      setListError(e instanceof Error ? e.message : "Failed to load skills");
    } finally {
      setLoading(false);
    }
    // Optional extra (older sidecars lack the route): its failure must never
    // blank the whole tab.
    try {
      setLocalSkills(await api.get("/skills/local") as { name: string; managed: boolean }[]);
    } catch { /* detected-skills strip simply stays hidden */ }
  }

  useEffect(() => {
    loadAll();
  }, []);

  async function handleAddMarketplace(e: FormEvent) {
    e.preventDefault();
    setBusy("add-marketplace");
    setAddError(null);
    try {
      await api.post("/skills/marketplaces", { url: newUrl.trim() });
      setNewUrl("");
      await loadAll();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : "Failed to add marketplace");
    } finally {
      setBusy(null);
    }
  }

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    setBusy("search-registry");
    setSearchError(null);
    try {
      const res = await api.get(`/skills/registry/search?q=${encodeURIComponent(q)}&limit=25`) as { skills: RegistrySkill[] };
      setResults(res.skills);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : "Search failed");
      setResults(null);
    } finally {
      setBusy(null);
    }
  }

  async function handleRegistryInstall(skill: RegistrySkill) {
    const key = `registry-install:${skill.source}:${skill.name}`;
    setBusy(key);
    setRowError(null);
    try {
      await api.post("/skills/registry/install", { source: skill.source, name: skill.name });
      setResults((prev) => prev ? prev.map((r) => r === skill ? { ...r, installed: true } : r) : prev);
      await loadAll();
    } catch (err) {
      setRowError({ key, message: err instanceof Error ? err.message : "Install failed" });
    } finally {
      setBusy(null);
    }
  }

  async function handleAction(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setRowError(null);
    try {
      await fn();
      await loadAll();
    } catch (err) {
      setRowError({ key, message: err instanceof Error ? err.message : "Action failed" });
    } finally {
      setBusy(null);
    }
  }

  if (loading) {
    return (
      <div>
        <div className="text-sm text-on-surface-variant p-4">Loading plugins</div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl">
      <div className="mb-8 border-b border-white/10 pb-6">
        <h2 className="text-[15px] font-semibold text-on-surface mb-2">Plugins</h2>
        <p className="text-on-surface-variant text-sm max-w-2xl">
          Skills your agents can use, and the places to get them from
        </p>
      </div>

      {listError && (
        <div className="bg-error-container/20 border border-error p-4 rounded-lg text-error text-sm mb-6">
          {listError}
        </div>
      )}

      <div className="card rounded-xl flex flex-col mb-6">
        <div className="px-6 pt-6">
          <h3 className="text-[15px] font-semibold text-on-surface">Installed skills</h3>
        </div>
        <div className="px-6 pt-4 pb-6 flex flex-col">
          {localSkills.length > 0 && (
            <div className="mb-4 pb-4 border-b border-white/5">
              <div className="text-xs text-on-surface-variant mb-2">
                Found in <code className="font-code-sm">~/.claude/skills</code>, which your agents load today
              </div>
              <div className="flex flex-wrap gap-2">
                {localSkills.map((s) => (
                  <span key={s.name} className={`px-2 py-1 rounded-lg text-xs border border-white/10 ${s.managed ? "text-on-surface" : "text-on-surface-variant"}`}>
                    {s.name}{s.managed ? "" : " (unmanaged)"}
                  </span>
                ))}
              </div>
            </div>
          )}
          {installed.length === 0 ? (
            <p className="text-sm text-on-surface-variant">No skills installed.</p>
          ) : (
            installed.map((skill) => {
              const actionKey = `uninstall:${skill.name}`;
              return (
                <div key={skill.name} className="flex items-center justify-between gap-4 py-3 border-b border-white/5 last:border-0">
                  <div className="flex flex-col gap-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-on-surface">{skill.name}</span>
                      {!skill.present && (
                        <span className="text-xs text-on-surface-variant">missing on disk</span>
                      )}
                    </div>
                    <div className="text-xs text-on-surface-variant font-code-sm truncate max-w-[16rem]">
                      {skill.dir}, {skill.url}
                    </div>
                    <div className="text-xs text-on-surface-variant/70">
                      Installed {new Date(skill.installedAt).toLocaleDateString()}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1 flex-shrink-0">
                    <button
                      onClick={() => handleAction(actionKey, () => api.post("/skills/uninstall", { name: skill.name }))}
                      disabled={busy !== null}
                      className={BTN}
                    >
                      {busy === actionKey ? "Removing..." : "Uninstall"}
                    </button>
                    {rowError?.key === actionKey && <div className="text-xs text-error">{rowError.message}</div>}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="card rounded-xl flex flex-col mb-6">
        <div className="p-6">
          <form onSubmit={handleAddMarketplace} className="flex flex-col gap-3">
            <label className="text-xs text-on-surface-variant block">Add marketplace</label>
            <div className="flex gap-2">
              <input
                type="text"
                required
                className={`${FIELD} flex-1 min-w-0`}
                aria-label="Marketplace address" placeholder="https://github.com/owner/repo"
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
              />
              <button
                type="submit"
                className={`${BTN} flex-shrink-0`}
                disabled={busy !== null || !newUrl.trim()}
              >
                {busy === "add-marketplace" ? "Adding..." : "Add"}
              </button>
            </div>
            {addError && <div className="text-xs text-error">{addError}</div>}
          </form>
        </div>
      </div>

      <div className="card rounded-xl flex flex-col mb-6">
        <div className="px-6 pt-6">
          <h3 className="text-[15px] font-semibold text-on-surface">Search the skills.sh registry</h3>
          <p className="text-on-surface-variant text-xs mt-1">Ranked by installs. Installing clones the source repository and adds the skill to <code className="font-code-sm">~/.claude/skills</code>.</p>
        </div>
        <div className="px-6 pt-4 pb-6 flex flex-col">
          <form onSubmit={handleSearch} className="flex gap-2 mb-4">
            <input
              type="text"
              className={`${FIELD} flex-1 min-w-0`}
              aria-label="Search skills" placeholder="Search skills (e.g. testing, deploy, react)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="submit"
              className={`${BTN} flex-shrink-0`}
              disabled={busy !== null || !query.trim()}
            >
              {busy === "search-registry" ? "Searching..." : "Search"}
            </button>
          </form>
          {searchError && <div className="text-xs text-error mb-2">{searchError}</div>}
          {results !== null && results.length === 0 && (
            <p className="text-sm text-on-surface-variant">No skills found.</p>
          )}
          {results !== null && results.length === 25 && (
            <p className="text-xs text-on-surface-variant mb-2">Showing the first 25</p>
          )}
          {results !== null && results.map((skill) => {
            const key = `registry-install:${skill.source}:${skill.name}`;
            return (
              <div key={`${skill.source}/${skill.name}`} className="flex items-center justify-between gap-4 py-3 border-b border-white/5 last:border-0">
                <div className="flex flex-col gap-1 min-w-0 flex-1">
                  <span className="text-sm font-medium text-on-surface">{skill.name}</span>
                  <span className="text-xs text-on-surface-variant font-code-sm truncate">
                    {skill.source}, {skill.installs.toLocaleString()} installs
                  </span>
                </div>
                <div className="flex flex-col items-end gap-1 flex-shrink-0">
                  {skill.installed ? (
                    <span className="text-xs text-on-surface-variant">Installed</span>
                  ) : (
                    <button
                      onClick={() => handleRegistryInstall(skill)}
                      disabled={busy !== null}
                      className={BTN}
                    >
                      {busy === key ? "Installing..." : "Install"}
                    </button>
                  )}
                  {rowError?.key === key && <div className="text-xs text-error">{rowError.message}</div>}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col gap-6">
        {marketplaces.map((mkt) => {
          const refreshKey = `refresh:${mkt.url}`;
          const removeKey = `remove:${mkt.url}`;

          return (
            <div key={mkt.url} className="card rounded-xl flex flex-col">
              <div className="px-6 pt-6 flex items-center justify-between gap-4">
                <h3 className="text-[15px] font-semibold text-on-surface truncate" title={mkt.url}>{mkt.url}</h3>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <button
                    onClick={() => handleAction(refreshKey, () => api.post("/skills/marketplaces", { url: mkt.url }))}
                    disabled={busy !== null}
                    className={BTN}
                  >
                    {busy === refreshKey ? "Refreshing..." : "Refresh"}
                  </button>
                  <button
                    onClick={() => handleAction(removeKey, () => api.del("/skills/marketplaces", { url: mkt.url }))}
                    disabled={busy !== null}
                    className={BTN}
                  >
                    {busy === removeKey ? "Removing..." : "Remove"}
                  </button>
                </div>
              </div>
              
              {rowError?.key === refreshKey && <div className="px-6 pt-4 text-xs text-error">{rowError.message}</div>}
              {rowError?.key === removeKey && <div className="px-6 pt-4 text-xs text-error">{rowError.message}</div>}

              <div className="px-6 pt-4 pb-6 flex flex-col">
                {mkt.skills.length === 0 ? (
                  <p className="text-sm text-on-surface-variant">No skills found.</p>
                ) : (
                  mkt.skills.map((skill) => {
                    const installKey = `install:${mkt.url}:${skill.dir}`;
                    const uninstallKey = `uninstall:${skill.name}`;
                    const actionKey = skill.installed ? uninstallKey : installKey;

                    return (
                      <div key={skill.name} className="flex items-center justify-between gap-4 py-3 border-b border-white/5 last:border-0">
                        <div className="flex flex-col gap-1 min-w-0 flex-1">
                          <span className="text-sm font-medium text-on-surface">{skill.name}</span>
                          <span className="text-xs text-on-surface-variant line-clamp-2" title={skill.description}>
                            {skill.description}
                          </span>
                        </div>
                        <div className="flex flex-col items-end gap-1 flex-shrink-0">
                          {skill.installed ? (
                            <div className="flex items-center gap-3">
                              <span className="text-xs text-on-surface-variant">Installed</span>
                              <button
                                onClick={() => handleAction(actionKey, () => api.post("/skills/uninstall", { name: skill.name }))}
                                disabled={busy !== null}
                                className={BTN}
                              >
                                {busy === actionKey ? "Removing..." : "Uninstall"}
                              </button>
                            </div>
                          ) : (
                            <button
                              onClick={() => handleAction(actionKey, () => api.post("/skills/install", { url: mkt.url, dir: skill.dir }))}
                              disabled={busy !== null}
                              className={BTN}
                            >
                              {busy === actionKey ? "Installing..." : "Install"}
                            </button>
                          )}
                          {rowError?.key === actionKey && <div className="text-xs text-error">{rowError.message}</div>}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
