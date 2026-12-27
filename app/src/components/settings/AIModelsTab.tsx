import { useEffect, useState, type InputHTMLAttributes } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../../lib/api.js";
import { FIELD } from "../../lib/ui.js";
import { ProviderCard } from "./ProviderCard.js";
import { AgentDoctorCard } from "./AgentDoctorCard.js";
import { AgentsConfigCard } from "./AgentsConfigCard.js";
import { AccountsCard } from "./AccountsCard.js";
import { ConnectionsCard } from "./ConnectionsCard.js";
import { LocalModelsCard } from "./LocalModelsCard.js";

type Strategy = "cost" | "max";
type CommProfile = "off" | "auto" | "caveman" | "humanizer";

// Saves on blur/Enter, not per keystroke: a PATCH per character raced its own
// refetches, so typing 2000000 under normal latency could store "0".
function DraftInput({ value, onCommit, ...rest }: { value: string; onCommit: (v: string) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "onBlur">) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => { setDraft(null); }, [value]);
  return (
    <input
      {...rest}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { if (draft !== null && draft !== value) onCommit(draft); else setDraft(null); }}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
    />
  );
}

function SaveError({ error }: { error: Error | null }) {
  return error ? <p className="text-error text-xs">{error.message}</p> : null;
}

const VOYAGE_MODELS = ["voyage-4-large", "voyage-4", "voyage-4-lite"];

function VoyageModelSelect() {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ["settings", "voyage.model"],
    queryFn: async () => (await api.get("/settings/voyage.model")).value as string,
  });
  const save = useMutation({
    mutationFn: async (value: string) => { await api.patch("/settings/voyage.model", { value }); },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "voyage.model"] }),
  });
  return (
    <div className="mt-2 flex items-center gap-2">
      <label htmlFor="voyageModel" className="text-xs text-on-surface-variant">Model</label>
      <select
        id="voyageModel"
        value={data && VOYAGE_MODELS.includes(data) ? data : VOYAGE_MODELS[0]}
        onChange={(e) => save.mutate(e.target.value)}
        className={FIELD}
      >
        {VOYAGE_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
      </select>
      <SaveError error={save.error} />
    </div>
  );
}

export function AIModelsTab() {

  const queryClient = useQueryClient();

  const { data: strategy } = useQuery({
    queryKey: ["settings", "ai.routing_strategy"],
    queryFn: async () => {
      const res = await api.get("/settings/ai.routing_strategy");
      return (res.value as Strategy) || "cost";
    },
  });

  const setStrategy = useMutation({
    mutationFn: (value: Strategy) => api.patch("/settings/ai.routing_strategy", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "ai.routing_strategy"] }),
  });

  const { data: commProfile } = useQuery({
    queryKey: ["settings", "agents.commProfile"],
    queryFn: async () => {
      const res = await api.get("/settings/agents.commProfile");
      return (res.value as CommProfile) || "off";
    },
  });

  const setCommProfile = useMutation({
    mutationFn: (value: CommProfile) => api.patch("/settings/agents.commProfile", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "agents.commProfile"] }),
  });

  const { data: selfImprove } = useQuery({
    queryKey: ["settings", "prompts.selfImprove"],
    queryFn: async () => {
      const res = await api.get("/settings/prompts.selfImprove");
      return (res.value as string) || "";
    },
  });

  const setSelfImprove = useMutation({
    mutationFn: (value: string) => api.patch("/settings/prompts.selfImprove", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "prompts.selfImprove"] }),
  });

  const { data: autoLessons } = useQuery({
    queryKey: ["settings", "forge.lessons.auto"],
    queryFn: async () => {
      const res = await api.get("/settings/forge.lessons.auto");
      return (res.value as string) || "";
    },
  });

  const setAutoLessons = useMutation({
    mutationFn: (value: string) => api.patch("/settings/forge.lessons.auto", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "forge.lessons.auto"] }),
  });

  const { data: perTicketTokens } = useQuery({
    queryKey: ["settings", "ai.budget.perTicketTokens"],
    queryFn: async () => {
      const res = await api.get("/settings/ai.budget.perTicketTokens");
      return (res.value as string) || "";
    },
  });

  const setPerTicketTokens = useMutation({
    mutationFn: (value: string) => api.patch("/settings/ai.budget.perTicketTokens", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "ai.budget.perTicketTokens"] }),
  });

  const { data: perDayTokens } = useQuery({
    queryKey: ["settings", "ai.budget.perDayTokens"],
    queryFn: async () => {
      const res = await api.get("/settings/ai.budget.perDayTokens");
      return (res.value as string) || "";
    },
  });

  const setPerDayTokens = useMutation({
    mutationFn: (value: string) => api.patch("/settings/ai.budget.perDayTokens", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "ai.budget.perDayTokens"] }),
  });

  const { data: maxActiveRuns } = useQuery({
    queryKey: ["settings", "forge.maxActiveRuns"],
    queryFn: async () => {
      const res = await api.get("/settings/forge.maxActiveRuns");
      return (res.value as string) || "";
    },
  });

  const setMaxActiveRuns = useMutation({
    mutationFn: (value: string) => api.patch("/settings/forge.maxActiveRuns", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "forge.maxActiveRuns"] }),
  });

  const { data: secondRounds } = useQuery({
    queryKey: ["settings", "forge.secondRounds"],
    queryFn: async () => {
      const res = await api.get("/settings/forge.secondRounds");
      return (res.value as string) || "";
    },
  });

  const setSecondRounds = useMutation({
    mutationFn: (value: string) => api.patch("/settings/forge.secondRounds", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "forge.secondRounds"] }),
  });

  const { data: councilContextBudget } = useQuery({
    queryKey: ["settings", "council.contextTokenBudget"],
    queryFn: async () => {
      const res = await api.get("/settings/council.contextTokenBudget");
      return (res.value as string) || "";
    },
  });

  const setCouncilContextBudget = useMutation({
    mutationFn: (value: string) => api.patch("/settings/council.contextTokenBudget", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "council.contextTokenBudget"] }),
  });

  const { data: searchProvider } = useQuery({
    queryKey: ["settings", "chat.search.provider"],
    queryFn: async () => {
      const res = await api.get("/settings/chat.search.provider");
      return (res.value as "none" | "brave" | "searxng") || "none";
    },
  });

  const setSearchProvider = useMutation({
    mutationFn: (value: string) => api.patch("/settings/chat.search.provider", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "chat.search.provider"] }),
  });

  const { data: braveKey } = useQuery({
    queryKey: ["settings", "chat.search.braveKey"],
    queryFn: async () => {
      const res = await api.get("/settings/chat.search.braveKey");
      return (res.value as string) || "";
    },
  });

  const setBraveKey = useMutation({
    mutationFn: (value: string) => api.patch("/settings/chat.search.braveKey", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "chat.search.braveKey"] }),
  });

  const { data: searxngUrl } = useQuery({
    queryKey: ["settings", "chat.search.searxngUrl"],
    queryFn: async () => {
      const res = await api.get("/settings/chat.search.searxngUrl");
      return (res.value as string) || "";
    },
  });

  const setSearxngUrl = useMutation({
    mutationFn: (value: string) => api.patch("/settings/chat.search.searxngUrl", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "chat.search.searxngUrl"] }),
  });

  const { data: readProgram } = useQuery({
    queryKey: ["settings", "chat.read.program"],
    queryFn: async () => {
      const res = await api.get("/settings/chat.read.program");
      return (res.value as string) || "";
    },
  });

  const setReadProgram = useMutation({
    mutationFn: (value: string) => api.patch("/settings/chat.read.program", { value }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings", "chat.read.program"] }),
  });

  return (
    <div>
      <div className="mb-8 border-b border-white/10 pb-6">
        <h2 className="text-[15px] font-semibold text-on-surface mb-2">AI models</h2>
        <p className="text-on-surface-variant text-sm max-w-2xl">
          Which agents and models VibeOps uses, and what they may cost
        </p>
        <p className="text-xs text-on-surface-variant mt-2">
          Token usage is on the <Link to="/usage" className="text-on-surface underline">Usage page</Link>
        </p>
      </div>

      <div className="space-y-8 max-w-6xl">
          <AgentDoctorCard />
          <AgentsConfigCard />
          <AccountsCard />
          <ConnectionsCard />
          <LocalModelsCard />

          <div className="card rounded-xl p-6 flex flex-col gap-4">
            <div>
              <h3 className="text-[15px] font-semibold text-on-surface">Routing</h3>
              <p className="text-xs text-on-surface-variant mt-1">Uses whichever provider is available and keeps cost down</p>
            </div>

            <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-4">
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="radio"
                  name="strategy"
                  className="mt-1"
                  checked={(strategy ?? "cost") === "cost"}
                  onChange={() => setStrategy.mutate("cost")}
                />
                <div>
                  <div className="text-sm font-medium text-on-surface">Cost-optimized fallback</div>
                  <div className="text-xs text-on-surface-variant mt-0.5">Uses local or cheaper models first, the strongest one when they are unavailable or the task is hard</div>
                </div>
              </label>
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="radio"
                  name="strategy"
                  className="mt-1"
                  checked={strategy === "max"}
                  onChange={() => setStrategy.mutate("max")}
                />
                <div>
                  <div className="text-sm font-medium text-on-surface">Maximum intelligence</div>
                  <div className="text-xs text-on-surface-variant mt-0.5">Always uses the most capable model you set up, such as Claude Opus 5 or GPT-5.6 Sol, whatever it costs</div>
                </div>
              </label>
            </div>
            <SaveError error={setStrategy.error} />
            <p className="text-xs text-outline mt-1">Enforced with verification for supported CLIs; stored preference elsewhere.</p>
          </div>

          {/* Budget Caps */}
          <div className="card rounded-xl p-6 flex flex-col gap-4">
            <div>
              <h3 className="text-[15px] font-semibold text-on-surface">Cost caps for routing</h3>
              <p className="text-xs text-on-surface-variant mt-1">
                Estimates from logged usage; a pipeline does not start past a cap unless you choose Run anyway. Empty means no cap.
              </p>
            </div>
            
            <div className="grid grid-cols-1 @xl:grid-cols-2 gap-4">
              <div className="flex flex-col gap-1">
                <label htmlFor="perTicketTokens" className="text-sm text-on-surface">Per-ticket token cap</label>
                <DraftInput
                  id="perTicketTokens"
                  type="number"
                  className={FIELD}
                  value={perTicketTokens ?? ""}
                  onCommit={(v) => setPerTicketTokens.mutate(v)}
                  placeholder="e.g. 500000"
                />
                <SaveError error={setPerTicketTokens.error} />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="perDayTokens" className="text-sm text-on-surface">Daily token cap</label>
                <DraftInput
                  id="perDayTokens"
                  type="number"
                  className={FIELD}
                  value={perDayTokens ?? ""}
                  onCommit={(v) => setPerDayTokens.mutate(v)}
                  placeholder="e.g. 2000000"
                />
                <SaveError error={setPerDayTokens.error} />
              </div>
            </div>
            <div className="flex flex-col gap-1 max-w-sm">
              <label htmlFor="maxActiveRuns" className="text-sm text-on-surface">Concurrent run cap</label>
              <DraftInput
                id="maxActiveRuns"
                type="number"
                data-testid="maxActiveRuns"
                className={FIELD}
                value={maxActiveRuns ?? ""}
                onCommit={(v) => setMaxActiveRuns.mutate(v)}
                placeholder="3"
              />
              <SaveError error={setMaxActiveRuns.error} />
              <p className="text-xs text-outline mt-1">Max simultaneous forge runs. Empty/invalid defaults to 3.</p>
            </div>
            <div className="flex flex-col gap-1 max-w-sm">
              <label htmlFor="secondRounds" className="text-sm text-on-surface">Rounds after a refusal</label>
              <DraftInput
                id="secondRounds"
                type="number"
                data-testid="secondRounds"
                className={FIELD}
                value={secondRounds ?? ""}
                onCommit={(v) => setSecondRounds.mutate(v)}
                placeholder="1"
              />
              <SaveError error={setSecondRounds.error} />
              <p className="text-xs text-outline mt-1">How often the Forge sends refused work back by itself before it asks you. Empty means 1, 0 switches it off.</p>
            </div>
            <div className="flex flex-col gap-1 max-w-sm">
              <label htmlFor="councilContextTokenBudget" className="text-sm text-on-surface">Council codebase context budget</label>
              <DraftInput
                id="councilContextTokenBudget"
                type="text"
                data-testid="councilContextTokenBudget"
                className={FIELD}
                value={councilContextBudget ?? ""}
                onCommit={(v) => setCouncilContextBudget.mutate(v)}
                placeholder="unlimited"
              />
              <SaveError error={setCouncilContextBudget.error} />
              <p className="text-xs text-outline mt-1">Token cap for the repository briefing injected into council personas. Empty or "unlimited" means no cap; 0 disables context injection.</p>
            </div>
          </div>

          <div className="card rounded-xl p-6 flex flex-col gap-4">
            <div>
              <h3 className="text-[15px] font-semibold text-on-surface">Communication profile</h3>
              <p className="text-xs text-on-surface-variant mt-1">Auto: agents write to each other in short sentences and to people in normal prose, and they make the smallest change that works. Off turns this off.</p>
            </div>
            
            <div>
              <select
                aria-label="Communication profile"
                className={`${FIELD} w-full sm:w-auto`}
                value={commProfile === "off" ? "off" : "auto"}
                onChange={(e) => setCommProfile.mutate(e.target.value as CommProfile)}
              >
                <option value="auto">Auto (role-based)</option>
                <option value="off">Off</option>
              </select>
              <SaveError error={setCommProfile.error} />
            </div>

            <div className="flex items-start gap-3">
              <input
                id="self-improve"
                type="checkbox"
                className="mt-1"
                checked={selfImprove === "true"}
                onChange={(e) => setSelfImprove.mutate(e.target.checked ? "true" : "")}
              />
              <label htmlFor="self-improve" className="text-sm text-on-surface cursor-pointer">
                Self-improving prompts
                <span className="block text-xs text-on-surface-variant">
                  After refused work a model proposes one lesson. You decide on the Forge page which ones the planner gets.
                </span>
              </label>
            </div>
            <SaveError error={setSelfImprove.error} />

            <div className="flex items-start gap-3">
              <input
                id="lessons-auto"
                type="checkbox"
                className="mt-1"
                checked={autoLessons !== "false"}
                onChange={(e) => setAutoLessons.mutate(e.target.checked ? "true" : "false")}
              />
              <label htmlFor="lessons-auto" className="text-sm text-on-surface cursor-pointer">
                Use a lesson by itself after two tickets
              </label>
            </div>
            <SaveError error={setAutoLessons.error} />
          </div>
          <div id="api-keys" className="space-y-4">
            <div className="pt-2">
              <h3 className="text-[15px] font-semibold text-on-surface">Optional provider API keys</h3>
              <p className="text-xs text-on-surface-variant mt-1 max-w-3xl">
                The normal way is signing in to each agent under Agent logins above. A key here is for the program of that provider when it is not signed in, and for the chat: Google, Moonshot and OpenAI models then stand in its list of models. No other program gets the key, and this page never shows it again.
              </p>
            </div>
            <ProviderCard 
              settingKey="anthropic.api_key"
              name="Anthropic"
              subtitle="Claude 5 & Opus 4.8"
              placeholder="sk-ant-..."
            />
            <ProviderCard 
              settingKey="openai.api_key"
              name="OpenAI / Codex"
              subtitle="GPT-5.6 Sol & Codex"
              placeholder="sk-..."
            />
            <ProviderCard 
              settingKey="google.api_key"
              name="Google"
              subtitle="Antigravity & Gemini 3.8"
              placeholder="AIza..."
            />
            <ProviderCard 
              settingKey="kimi.api_key"
              name="Moonshot AI / Kimi"
              subtitle="Kimi K3 & K2.7"
              placeholder="sk-..."
            />

            <div className="pt-2">
              <h3 className="text-[15px] font-semibold text-on-surface">Embeddings (used by VibeOps)</h3>
              <p className="text-xs text-on-surface-variant mt-1 max-w-3xl">
                Unlike the passthrough keys above, VibeOps itself uses this key, for semantic search over your tickets and knowledge. The key is optional. Without it, everything is embedded on this computer. With it, the text of notes, documents, indexed sessions and chats is sent to Voyage for better vectors. Search questions never leave this computer.
              </p>
            </div>
            <ProviderCard
              settingKey="voyage.api_key"
              name="Voyage AI"
              subtitle="Knowledge embeddings"
              placeholder="pa-..."
              note="Used only for search vectors of notes, documents, indexed sessions and chats. Optional. Without it, or when Voyage cannot be reached, this computer makes them."
              extra={<VoyageModelSelect />}
            />

            <div className="pt-2">
              <h3 className="text-[15px] font-semibold text-on-surface">Chat (used by VibeOps)</h3>
              <p className="text-xs text-on-surface-variant mt-1 max-w-3xl">
                The chat calls OpenRouter with this key. Its models then stand in the list of models under openrouter; the ones that end in :free cost nothing.
              </p>
            </div>
            <ProviderCard
              settingKey="openrouterApiKey"
              name="OpenRouter"
              subtitle="Any model, your key"
              placeholder="sk-or-..."
            />

            <div className="card rounded-xl p-6 flex flex-col gap-4">
              <div>
                <h3 className="text-[15px] font-semibold text-on-surface">Web search</h3>
                <p className="text-xs text-on-surface-variant mt-1">
                  Provider for the chat web search tool. When set to none, the tool is not offered to the model.
                </p>
              </div>
              <div className="flex flex-col gap-1 max-w-sm">
                <label htmlFor="chatSearchProvider" className="text-sm text-on-surface">Provider</label>
                <select
                  id="chatSearchProvider"
                  value={searchProvider ?? "none"}
                  onChange={(e) => setSearchProvider.mutate(e.target.value)}
                  className={FIELD}
                >
                  <option value="none">None</option>
                  <option value="brave">Brave Search</option>
                  <option value="searxng">SearXNG</option>
                </select>
                <SaveError error={setSearchProvider.error} />
              </div>
              {searchProvider === "brave" && (
                <div className="flex flex-col gap-1 max-w-sm">
                  <label htmlFor="chatSearchBraveKey" className="text-sm text-on-surface">Brave Search API key</label>
                  <DraftInput
                    id="chatSearchBraveKey"
                    type="password"
                    className={FIELD}
                    value={braveKey ?? ""}
                    onCommit={(v) => setBraveKey.mutate(v)}
                    placeholder="BSA..."
                  />
                  <SaveError error={setBraveKey.error} />
                </div>
              )}
              {searchProvider === "searxng" && (
                <div className="flex flex-col gap-1 max-w-sm">
                  <label htmlFor="chatSearchSearxngUrl" className="text-sm text-on-surface">SearXNG server address</label>
                  <DraftInput
                    id="chatSearchSearxngUrl"
                    type="url"
                    className={FIELD}
                    value={searxngUrl ?? ""}
                    onCommit={(v) => setSearxngUrl.mutate(v)}
                    placeholder="https://search.example"
                  />
                  <SaveError error={setSearxngUrl.error} />
                </div>
              )}
              <div className="flex flex-col gap-1 max-w-sm">
                <label htmlFor="chatReadProgram" className="text-sm text-on-surface">Program for pages that need JavaScript (optional)</label>
                <DraftInput
                  id="chatReadProgram"
                  type="text"
                  className={FIELD}
                  value={readProgram ?? ""}
                  onCommit={(v) => setReadProgram.mutate(v)}
                  placeholder="/path/to/obscura"
                />
                <p className="text-xs text-on-surface-variant">
                  Full path of an installed Obscura. Without it, such pages come back almost empty.
                </p>
                <SaveError error={setReadProgram.error} />
              </div>
            </div>
          </div>
      </div>
    </div>
  );
}
