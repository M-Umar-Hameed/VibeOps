import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import type { Output, SessionDetail } from "../../api/chat.js";
import { getDraft, patchDraft, postMessage, useDraftView, useQueuedChats, useTurnEnded } from "./useTurn.js";

const POLL_MS = 15_000;

// Mounted once for the whole app, so a waiting message goes out whichever screen is open.
export function ChatQueue() {
  return <>{useQueuedChats().map((id) => <Sender key={id} id={id} />)}</>;
}

// Waiting messages go out one at a time, and only after an answer that worked.
function Sender({ id }: { id: string }) {
  const client = useQueryClient();
  const { sending, turn } = useDraftView(id);
  const ended = useTurnEnded(id);
  const wasTurn = useRef<string | undefined>(undefined);
  const wasEnded = useRef(ended);

  useEffect(() => {
    const justEnded = (!!wasTurn.current && !turn) || ended !== wasEnded.current;
    wasTurn.current = turn;
    wasEnded.current = ended;
    if (sending) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const full = async () => {
      const detail = (await api.get(`/chat/sessions/${id}`).catch(() => null)) as SessionDetail | null;
      const d = getDraft(id);
      if (!alive || d.sending || !d.queue.length) return;
      if (!detail?.messages || detail.running) { timer = setTimeout(cheap, POLL_MS); return; }
      const status = [...detail.messages].reverse().find((m) => m.role === "assistant")?.meta?.status;
      if (status && status !== "ok") {
        patchDraft(id, { queue: [], text: [...d.queue.map((q) => q.body), d.text].filter(Boolean).join("\n\n") });
        return;
      }
      const [next, ...rest] = d.queue;
      patchDraft(id, { queue: rest });
      void postMessage(client, id, next, d.model ?? next.model ?? "");
    };
    const cheap = async () => {
      const url = turn
        ? `/chat/sessions/${id}/output?turn=${encodeURIComponent(turn)}&after=${Number.MAX_SAFE_INTEGER}`
        : `/chat/sessions/${id}/output`;
      const out = (await api.get(url).catch(() => null)) as Output | null;
      const d = getDraft(id);
      if (!alive || d.sending || !d.queue.length) return;
      if (out?.status === "running") { timer = setTimeout(cheap, POLL_MS); return; }
      await full();
    };
    void (justEnded ? full() : cheap());
    return () => { alive = false; clearTimeout(timer); };
  }, [id, sending, turn, ended, client]);

  return null;
}
