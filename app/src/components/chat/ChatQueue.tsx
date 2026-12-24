import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { SessionDetail } from "../../api/chat.js";
import { getDraft, patchDraft, postMessage, useDraft, useQueuedChats } from "./useTurn.js";

// Mounted once for the whole app, so a waiting message goes out whichever screen is open.
export function ChatQueue() {
  return <>{useQueuedChats().map((id) => <Sender key={id} id={id} />)}</>;
}

// Waiting messages go out one at a time, and only after an answer that worked.
function Sender({ id }: { id: string }) {
  const client = useQueryClient();
  const { sending, turn } = useDraft(id);

  useEffect(() => {
    if (sending) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const detail = (await api.get(`/chat/sessions/${id}`).catch(() => null)) as SessionDetail | null;
      const d = getDraft(id);
      if (!alive || d.sending || !d.queue.length) return;
      if (!detail?.messages || detail.running) { timer = setTimeout(look, 1000); return; }
      const status = [...detail.messages].reverse().find((m) => m.role === "assistant")?.meta?.status;
      if (status && status !== "ok") {
        patchDraft(id, { queue: [], text: [...d.queue.map((q) => q.body), d.text].filter(Boolean).join("\n\n") });
        return;
      }
      const [next, ...rest] = d.queue;
      patchDraft(id, { queue: rest });
      void postMessage(client, id, next, d.model ?? next.model ?? "");
    };
    void look();
    return () => { alive = false; clearTimeout(timer); };
  }, [id, sending, turn, client]);

  return null;
}
