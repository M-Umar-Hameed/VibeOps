import { BTN, FIELD } from "../../lib/ui.js";
import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { useStreamDown } from "../../lib/events.js";
import { useDocumentVisible } from "../../lib/visibility.js";

type AgentModel = { name: string; tier: string; quality: number };
type AgentConfig = {
  name: string;
  roles: string[];
  models: AgentModel[];
  type?: "cli" | "sdk" | "http";
  local?: boolean;
  baseUrl?: string;
  loop?: "own" | "program";
};

type CheckStep = { name: string; ok: boolean; detail: string; ms: number };
type LocalCheckResult = { ok: boolean; at: string; steps: CheckStep[] };
type EngineState = {
  lane: string | null;
  status: "off" | "loading" | "ready" | "busy";
  since: number;
  reason: string | null;
  inFlight: number;
  blocked: string | null;
  gpuMiB: number | null;
  builtIn?: boolean;
};
type EngineLaneSetting = { modelPath: string; idleMinutes: number; program?: string };

function laneNameFromPath(p: string): string {
  const base = p.split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 32);
}

function parseEngineLane(raw: unknown): EngineLaneSetting | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.modelPath !== "string") return null;
    const idleMinutes = typeof parsed.idleMinutes === "number" ? parsed.idleMinutes : 15;
    const program = typeof parsed.program === "string" && parsed.program.trim() ? parsed.program : undefined;
    return { modelPath: parsed.modelPath, idleMinutes, ...(program ? { program } : {}) };
  } catch {
    return null;
  }
}

function formatEngineStatus(engine: EngineState | undefined, laneName: string, now: number): string {
  if (!engine || engine.lane !== laneName || engine.status === "off") {
    const reason = engine && engine.lane === laneName ? engine.reason : null;
    if (!reason) return "Off";
    if (reason === "stopped by the user") return "Off: stopped by hand. Press Start to use it again";
    return `Off: ${reason.replace(/^(crashed[^:]*): ([\s\S]*)$/, "$1 ($2)")}`;
  }
  if (engine.status === "loading") {
    const secs = Math.max(0, Math.floor((now - engine.since) / 1000));
    const m = Math.floor(secs / 60);
    const s = String(secs % 60).padStart(2, "0");
    return `Loading ${m}:${s}`;
  }
  const label = engine.status === "busy" ? "Busy" : "Ready";
  if (engine.gpuMiB != null) {
    return `${label} (GPU ${(engine.gpuMiB / 1024).toFixed(1)} GB)`;
  }
  return label;
}

type FoundModel = { id: string; context?: number; lane?: string };
type FoundServer = { program: string; baseUrl: string; models: FoundModel[] };

const STEP_LABELS: Record<string, string> = {
  server: "server",
  speed: "speed",
  context: "context",
  tools: "tool call",
  task: "edit task",
};

function parseCheckResult(raw: unknown): LocalCheckResult | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps)) return null;
    return parsed as LocalCheckResult;
  } catch {
    return null;
  }
}

function StatusPill({ ok }: { ok: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-on-surface-variant">
      <span className={`w-2 h-2 rounded-full ${ok ? "bg-green-500" : "bg-red-500"}`} />
      {ok ? "Pass" : "Fail"}
    </span>
  );
}

export function LocalModelsCard() {
  const queryClient = useQueryClient();
  const streamDown = useStreamDown();
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [contextTokens, setContextTokens] = useState("");
  const [modelPath, setModelPath] = useState("");
  const [engineName, setEngineName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [idleMinutes, setIdleMinutes] = useState("15");
  const [program, setProgram] = useState("");

  const { data: agents, error } = useQuery({
    queryKey: ["forge", "agents"],
    queryFn: async () => {
      const res = await api.get("/forge/agents");
      return (Array.isArray(res) ? res : []) as AgentConfig[];
    },
  });

  const { data: found, refetch: lookAgain } = useQuery({
    // The welcome dialog asks the same: what stands in the cache is the plain answer, in one shape for both.
    queryKey: ["local", "found"],
    queryFn: () => api.get("/relay/agents/local/found") as Promise<{ servers?: FoundServer[] }>,
  });

  const { data: engine } = useQuery({
    queryKey: ["local-engine"],
    queryFn: () => api.get("/local-engine") as Promise<EngineState>,
    refetchInterval: streamDown ? 5000 : false,
  });

  const checkMutation = useMutation({
    mutationFn: (laneName: string) =>
      api.post("/relay/agents/local/" + encodeURIComponent(laneName) + "/check"),
    onSettled: (_data, _err, laneName) => {
      queryClient.invalidateQueries({ queryKey: ["forge", "localCheck", laneName] });
    },
  });

  const createMutation = useMutation({
    mutationFn: (payload: { name: string; baseUrl: string; model: string; contextTokens?: number }) =>
      api.post("/relay/agents/local", payload),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
      queryClient.invalidateQueries({ queryKey: ["local", "found"] });
      setName("");
      setBaseUrl("");
      setModel("");
      setContextTokens("");
      checkMutation.mutate(vars.name);
    },
  });

  const createEngineMutation = useMutation({
    mutationFn: (payload: { path: string; name: string; idleMinutes: number; program?: string }) =>
      api.post("/local-engine/lanes", payload),
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
      setModelPath("");
      setEngineName("");
      setNameTouched(false);
      setIdleMinutes("15");
      setProgram("");
      checkMutation.mutate(vars.name);
    },
  });

  const trimmedPath = modelPath.trim();
  const trimmedEngineName = engineName.trim();
  const trimmedProgram = program.trim();
  const hasBuiltIn = engine?.builtIn ?? true;
  const needsProgram = !hasBuiltIn && !trimmedProgram;
  const canSubmitEngine =
    Boolean(trimmedPath && trimmedEngineName) && !needsProgram && !createEngineMutation.isPending;
  const engineDisabledTitle = createEngineMutation.isPending
    ? "Adding model file"
    : !trimmedPath || !trimmedEngineName
      ? "Enter model file path and lane name"
      : needsProgram
        ? "Enter the path of llama-server"
        : undefined;

  const handleEngineSubmit = () => {
    if (!canSubmitEngine) return;
    createEngineMutation.mutate({
      path: trimmedPath,
      name: trimmedEngineName,
      idleMinutes: Number(idleMinutes),
      ...(trimmedProgram ? { program: trimmedProgram } : {}),
    });
  };

  const trimmedName = name.trim();
  const trimmedUrl = baseUrl.trim();
  const trimmedModel = model.trim();
  const trimmedCtx = contextTokens.trim();
  const canSubmit = Boolean(trimmedName && trimmedUrl && trimmedModel) && !createMutation.isPending;

  const submitDisabledTitle = createMutation.isPending
    ? "Adding lane"
    : !trimmedName || !trimmedUrl || !trimmedModel
      ? "Enter lane name, server URL, and model name"
      : undefined;

  const handleSubmit = () => {
    if (!canSubmit) return;
    createMutation.mutate({
      name: trimmedName,
      baseUrl: trimmedUrl,
      model: trimmedModel,
      ...(trimmedCtx ? { contextTokens: Number(trimmedCtx) } : {}),
    });
  };

  const addFound = (server: FoundServer, foundModel: FoundModel) => {
    const taken = new Set((agents ?? []).map((a) => a.name));
    // The lane name rule has no dots, so they become hyphens.
    const base = ("local-" + foundModel.id.replace(/[^A-Za-z0-9-]/g, "-")).slice(0, 32);
    let laneName = base;
    for (let n = 2; taken.has(laneName); n++) {
      const suffix = "-" + n;
      laneName = base.slice(0, 32 - suffix.length) + suffix;
    }
    createMutation.mutate({ name: laneName, baseUrl: server.baseUrl, model: foundModel.id });
  };

  const localLanes = (agents ?? []).filter((a) => a.local === true);
  const checking = checkMutation.isPending ? checkMutation.variables : null;
  const servers = Array.isArray(found?.servers) ? found.servers : [];

  return (
    <div id="local-models" className="card rounded-xl p-6 flex flex-col gap-4">
      <div>
        <h3 className="text-[15px] font-semibold text-on-surface">Local models</h3>
        <p className="text-xs text-on-surface-variant mt-1">
          Models on this computer, for the chat and for every stage of the Forge
        </p>
      </div>

      {error && <div className="text-error text-xs">{(error as Error).message}</div>}

      {localLanes.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold text-on-surface-variant">Your models</h4>
          {localLanes.map((lane) => (
            <LaneRow
              key={lane.name}
              lane={lane}
              engine={engine}
              checking={checking}
              onCheck={() => checkMutation.mutate(lane.name)}
              checkError={
                !checkMutation.isPending && checkMutation.variables === lane.name && checkMutation.error
                  ? (checkMutation.error as Error).message
                  : null
              }
            />
          ))}
        </div>
      )}

      <div className="space-y-3 border-t border-white/10 pt-4">
        {servers.length > 0 ? (
          <>
            <h4 className="text-xs font-semibold text-on-surface-variant">Found on this computer</h4>
            {servers.map((server) => (
              <div key={server.baseUrl} className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm text-on-surface">{server.program}</span>
                  <span className="font-code-sm text-xs text-on-surface-variant">{server.baseUrl}</span>
                </div>
                {server.models.length === 0 && (
                  <div className="text-xs text-on-surface-variant">{server.program} runs here and has no model yet. Load one there, then press "Look again".</div>
                )}
                {server.models.map((foundModel) => (
                  <div key={foundModel.id} className="flex items-center gap-3 flex-wrap pl-3">
                    <span className="font-code-sm text-sm text-on-surface">{foundModel.id}</span>
                    {foundModel.lane ? (
                      <span className="text-xs text-on-surface-variant">in use as {foundModel.lane}</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => addFound(server, foundModel)}
                        disabled={createMutation.isPending}
                        title={createMutation.isPending ? "Adding lane" : undefined}
                        className={BTN}
                      >
                        Add
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </>
        ) : (
          <div className="text-sm text-on-surface-variant">
            {found ? "No Ollama or LM Studio runs right now. Start it and look again." : "Looking for Ollama and LM Studio"}
          </div>
        )}
        <div>
          <button type="button" onClick={() => lookAgain()} className="text-xs underline underline-offset-2 hover:text-on-surface">
            Look again
          </button>
        </div>
      </div>

      <div role="group" aria-label="Add server" className="space-y-3 border-t border-white/10 pt-4">
        <h4 className="text-xs font-semibold text-on-surface-variant">Another server</h4>
        <div className="grid grid-cols-1 @2xl:grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-url" className="text-xs font-semibold text-on-surface-variant">
              Server URL
            </label>
            <input
              id="local-lane-url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:8080/v1"
              className={`${FIELD} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-model" className="text-xs font-semibold text-on-surface-variant">
              Model name
            </label>
            <input
              id="local-lane-model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="qwen2.5-coder"
              className={`${FIELD} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-name" className="text-xs font-semibold text-on-surface-variant">
              Name in VibeOps
            </label>
            <input
              id="local-lane-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="local-qwen"
              className={`${FIELD} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="local-lane-ctx" className="text-xs font-semibold text-on-surface-variant">
              Context size (optional)
            </label>
            <input
              id="local-lane-ctx"
              type="number"
              min={1}
              value={contextTokens}
              onChange={(e) => setContextTokens(e.target.value)}
              placeholder="65536"
              className={`${FIELD} font-code-sm`}
            />
          </div>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            title={submitDisabledTitle}
            className={BTN}
          >
            Add and check
          </button>
          {createMutation.error && (
            <span className="text-error text-xs">{(createMutation.error as Error).message}</span>
          )}
        </div>
      </div>

      <div role="group" aria-label="Add model file" className="space-y-3 border-t border-white/10 pt-4">
        <h4 className="text-xs font-semibold text-on-surface-variant">A model file that VibeOps starts</h4>
        <div className="grid grid-cols-1 @2xl:grid-cols-3 gap-3">
          <div className="flex flex-col gap-1 @2xl:col-span-2">
            <label htmlFor="engine-lane-path" className="text-xs font-semibold text-on-surface-variant">
              Model file (.gguf path)
            </label>
            <input
              id="engine-lane-path"
              value={modelPath}
              onChange={(e) => {
                const v = e.target.value;
                setModelPath(v);
                if (!nameTouched) setEngineName(laneNameFromPath(v));
              }}
              placeholder="F:\models\model.gguf"
              className={`${FIELD} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="engine-lane-name" className="text-xs font-semibold text-on-surface-variant">
              Name in VibeOps
            </label>
            <input
              id="engine-lane-name"
              value={engineName}
              onChange={(e) => {
                setNameTouched(true);
                setEngineName(e.target.value);
              }}
              placeholder="qwen4-35b"
              className={`${FIELD} font-code-sm`}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="engine-lane-idle" className="text-xs font-semibold text-on-surface-variant">
              Unload after idle (minutes)
            </label>
            <input
              id="engine-lane-idle"
              type="number"
              min={1}
              max={1440}
              value={idleMinutes}
              onChange={(e) => setIdleMinutes(e.target.value)}
              className={`${FIELD} font-code-sm`}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="engine-lane-program" className="text-xs font-semibold text-on-surface-variant">
            Engine program (llama-server path)
          </label>
          <input
            id="engine-lane-program"
            value={program}
            onChange={(e) => setProgram(e.target.value)}
            placeholder="F:\llama.cpp\llama-server.exe"
            className={`${FIELD} font-code-sm`}
          />
          <p className="text-xs text-on-surface-variant">
            {hasBuiltIn ? (
              "Leave this empty to use the built-in engine for old NVIDIA cards."
            ) : (
              <>
                This installation has no built-in engine. Get llama.cpp for your graphics card, unpack it and enter
                the path of llama-server.{" "}
                <a
                  href="https://github.com/ggml-org/llama.cpp/releases"
                  target="_blank"
                  rel="noreferrer"
                  className="text-on-surface underline"
                >
                  llama.cpp downloads
                </a>
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <button
            type="button"
            onClick={handleEngineSubmit}
            disabled={!canSubmitEngine}
            title={engineDisabledTitle}
            className={BTN}
          >
            Add model file
          </button>
          {createEngineMutation.error && (
            <span className="text-error text-xs">{(createEngineMutation.error as Error).message}</span>
          )}
        </div>
      </div>
    </div>
  );
}

function LaneRow({
  lane,
  engine,
  checking,
  onCheck,
  checkError,
}: {
  lane: AgentConfig;
  engine: EngineState | undefined;
  checking: string | null;
  onCheck: () => void;
  checkError: string | null;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [confirmStop, setConfirmStop] = useState<number | null>(null);
  const [resumeTickets, setResumeTickets] = useState<string[]>([]);
  const [now, setNow] = useState(() => Date.now());

  const checkQuery = useQuery({
    queryKey: ["forge", "localCheck", lane.name],
    queryFn: () => api.get("/settings/forge.localCheck." + lane.name),
  });

  const engineLaneQuery = useQuery({
    queryKey: ["local-engine", "lane", lane.name],
    queryFn: () => api.get("/settings/local-engine." + lane.name),
  });

  const engineLane = parseEngineLane(engineLaneQuery.data?.value);
  const isCurrent = engine?.lane === lane.name;
  const isLoading = isCurrent && engine?.status === "loading";

  const visible = useDocumentVisible();
  useEffect(() => {
    if (!isLoading || !visible) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isLoading, visible]);

  const startMutation = useMutation({
    mutationFn: () =>
      api.post("/local-engine/" + encodeURIComponent(lane.name) + "/start") as Promise<{
        resumeTickets?: string[];
      }>,
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["local-engine"] });
      if (Array.isArray(res?.resumeTickets) && res.resumeTickets.length > 0) {
        setResumeTickets(res.resumeTickets);
      }
    },
  });

  const stopMutation = useMutation({
    mutationFn: (force?: boolean) =>
      api.post(
        "/local-engine/" + encodeURIComponent(lane.name) + "/stop",
        force ? { force: true } : {},
      ),
    onSuccess: () => {
      setConfirmStop(null);
      queryClient.invalidateQueries({ queryKey: ["local-engine"] });
    },
    onError: (err: unknown) => {
      const activeRuns = (err as { body?: { activeRuns?: unknown } })?.body?.activeRuns;
      if (Array.isArray(activeRuns)) {
        setConfirmStop(activeRuns.length);
      }
    },
  });

  const resumeMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        await api.post("/forge/tickets/" + encodeURIComponent(id) + "/resume");
      }
    },
    onSuccess: () => {
      setResumeTickets([]);
    },
  });

  const removeMutation = useMutation({
    mutationFn: () => api.del("/relay/agents/local/" + encodeURIComponent(lane.name)),
    onSuccess: () => {
      setConfirming(false);
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
    },
  });

  const loopMutation = useMutation({
    mutationFn: () => api.patch("/relay/agents/" + encodeURIComponent(lane.name), { loop: "own" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["forge", "agents"] });
      onCheck();
    },
  });

  const isChecking = checking === lane.name;
  const checkDisabled = checking !== null;
  const checkTitle = isChecking
    ? "Check is running"
    : checking !== null
      ? "Another check is running"
      : undefined;

  const checkResult = parseCheckResult(checkQuery.data?.value);
  const modelName = lane.models[0]?.name ?? "";
  const stopPlainError =
    stopMutation.error && !Array.isArray((stopMutation.error as { body?: { activeRuns?: unknown } })?.body?.activeRuns)
      ? (stopMutation.error as Error).message
      : null;

  return (
    <div className="p-3 rounded-lg border border-white/5 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-code-sm text-sm font-semibold text-on-surface">{lane.name}</span>
        {modelName && <span className="text-xs text-on-surface-variant">{modelName}</span>}
        {lane.baseUrl && (
          <span className="font-code-sm text-xs text-on-surface-variant">{lane.baseUrl}</span>
        )}
        {engineLane?.program && (
          <span className="font-code-sm text-xs text-on-surface-variant">{engineLane.program}</span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {engineLane && (
            <>
              <button
                type="button"
                aria-label={"Start " + lane.name}
                onClick={() => startMutation.mutate()}
                disabled={startMutation.isPending}
                title={startMutation.isPending ? "Starting model" : undefined}
                className={BTN}
              >
                {startMutation.isPending && (
                  <span className="material-symbols-outlined text-sm animate-spin">
                    progress_activity
                  </span>
                )}
                Start
              </button>
              <button
                type="button"
                aria-label={"Stop " + lane.name}
                onClick={() => stopMutation.mutate(false)}
                disabled={stopMutation.isPending}
                title={stopMutation.isPending ? "Stopping model" : undefined}
                className={BTN}
              >
                Stop
              </button>
            </>
          )}
          <button
            type="button"
            aria-label={"Check again " + lane.name}
            onClick={onCheck}
            disabled={checkDisabled}
            title={checkTitle}
            className={BTN}
          >
            {isChecking && (
              <span className="material-symbols-outlined text-sm animate-spin">
                progress_activity
              </span>
            )}
            Check again
          </button>
          {!confirming ? (
            <button
              type="button"
              aria-label={"Remove " + lane.name}
              onClick={() => setConfirming(true)}
              className={BTN}
            >
              Remove
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => removeMutation.mutate()}
                disabled={removeMutation.isPending}
                title={removeMutation.isPending ? "Removing lane" : undefined}
                className={BTN}
              >
                Confirm remove
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                disabled={removeMutation.isPending}
                title={removeMutation.isPending ? "Removing lane" : undefined}
                className={BTN}
              >
                Cancel
              </button>
            </>
          )}
        </div>
      </div>

      {lane.loop === "program" && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap text-xs text-on-surface-variant">
            <span>Works through the Claude program.</span>
            <button
              type="button"
              aria-label={"Use VibeOps' own loop for " + lane.name}
              onClick={() => loopMutation.mutate()}
              disabled={loopMutation.isPending}
              className={BTN}
            >
              {"Use VibeOps' own loop"}
            </button>
          </div>
          {loopMutation.error && <div className="text-error text-xs">{(loopMutation.error as Error).message}</div>}
        </div>
      )}

      {engineLane && (
        <div className="flex items-center gap-2 flex-wrap text-xs text-on-surface-variant">
          <span className="text-on-surface">{formatEngineStatus(engine, lane.name, now)}</span>
          <span>unloads after {engineLane.idleMinutes} min idle</span>
        </div>
      )}

      {confirmStop !== null && (
        <div className="flex items-center gap-2 flex-wrap text-xs text-on-surface">
          <span>{confirmStop} runs use this model. Stop them?</span>
          <button
            type="button"
            onClick={() => stopMutation.mutate(true)}
            disabled={stopMutation.isPending}
            title={stopMutation.isPending ? "Stopping runs and model" : undefined}
            className={BTN}
          >
            Stop runs and model
          </button>
          <button
            type="button"
            onClick={() => setConfirmStop(null)}
            disabled={stopMutation.isPending}
            title={stopMutation.isPending ? "Stopping runs and model" : undefined}
            className={BTN}
          >
            Cancel
          </button>
        </div>
      )}

      {resumeTickets.length > 0 && (
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => resumeMutation.mutate(resumeTickets)}
            disabled={resumeMutation.isPending}
            title={resumeMutation.isPending ? "Resuming runs" : undefined}
            className={BTN}
          >
            Resume {resumeTickets.length} runs that stopped with the model
          </button>
          {resumeMutation.error && (
            <span className="text-error text-xs">{(resumeMutation.error as Error).message}</span>
          )}
        </div>
      )}

      {startMutation.error && (
        <div className="text-error text-xs">{(startMutation.error as Error).message}</div>
      )}
      {stopPlainError && <div className="text-error text-xs">{stopPlainError}</div>}

      {isChecking && (
        <div className="text-xs text-on-surface-variant">
          Checking server, speed, tool call and an edit task. The speed and edit steps can take several minutes.
        </div>
      )}

      {checkError && <div className="text-error text-xs">{checkError}</div>}
      {removeMutation.error && (
        <div className="text-error text-xs">{(removeMutation.error as Error).message}</div>
      )}

      {checkResult ? (
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-on-surface-variant">
            <span>Last check</span>
            <StatusPill ok={checkResult.ok} />
            <span className="font-code-sm">{new Date(checkResult.at).toLocaleString()}</span>
          </div>
          {checkResult.steps.map((step) => (
            <div key={step.name} className="flex items-center gap-2 text-xs text-on-surface-variant">
              <span>{STEP_LABELS[step.name] ?? step.name}</span>
              <StatusPill ok={step.ok} />
              <span className="text-on-surface">{step.detail}</span>
              <span className="font-code-sm">{step.ms} ms</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="text-xs text-on-surface-variant ">Not checked yet</div>
      )}
    </div>
  );
}
