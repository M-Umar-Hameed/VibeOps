import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { ChatProgram } from "../../api/chat.js";
import { DEFAULT_BASE_URL, getSettings } from "../../settings.js";

export function usePrograms(sessionId: string | null): ChatProgram[] {
  const { data } = useQuery<{ programs: ChatProgram[] }>({
    queryKey: ["chat", "copy", "programs", sessionId],
    queryFn: () => api.get(`/chat/sessions/${sessionId}/programs`) as Promise<{ programs: ChatProgram[] }>,
    enabled: !!sessionId,
    refetchIntervalInBackground: false,
    refetchInterval: () => (document.visibilityState === "visible" ? 5000 : false),
  });
  return (data?.programs ?? []).filter((p) => p.state === "running");
}

export function useOwnOrigins(): string[] | null {
  const q = useQuery({
    queryKey: ["settings", "own-origins"],
    queryFn: getSettings,
    staleTime: Infinity,
  });
  if (!q.data && !q.isError) return null;
  const origins = [q.data?.baseUrl ?? DEFAULT_BASE_URL];
  if (typeof window !== "undefined" && window.location?.origin) origins.push(window.location.origin);
  return origins;
}
