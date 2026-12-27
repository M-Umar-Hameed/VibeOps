import { ticketTrack, type TrackState } from "../../components/StageTrack.js";
import type { Ticket } from "./types.js";

const RUN_STAGE: Record<string, number> = { plan: 0, work: 1, review: 2 };

type Input = {
  ticket: Ticket;
  runStage: string;
  runStatus: string;
  lastStage?: string;
  verdict?: string | null;
  resumable: boolean;
  sandboxExists?: boolean;
  folderMissing?: boolean;
};

// Where the present run stands and, when it waits, what the person has to do.
export function runTrack({ ticket, runStage, runStatus, lastStage, verdict, resumable, sandboxExists, folderMissing }: Input): { stage: number; state: TrackState; sentence: string } {
  const at = RUN_STAGE[runStage || lastStage || ""] ?? 0;
  if (runStatus === "running") return { stage: at, state: "running", sentence: "" };
  if (ticket.status === "review") {
    if (folderMissing) {
      return { stage: verdict === "pass" ? 3 : 2, state: "failed", sentence: "The folder of this project is gone, so nothing can be promoted. Set it under Settings, Projects." };
    }
    if (verdict === "pass" && sandboxExists === false) {
      return { stage: 2, state: "failed", sentence: "The review passed, but its sandbox is gone. Run it again." };
    }
    if (sandboxExists === false) {
      return { stage: 2, state: "waiting", sentence: "There is no change to read here. Open the ticket to close it, or run it to get one." };
    }
    return verdict === "pass"
      ? { stage: 3, state: "waiting", sentence: "The review passed. Read the diff and promote it." }
      : { stage: 2, state: "waiting", sentence: "Read the diff, then approve it or ask for rework." };
  }
  if (ticket.status !== "closed") {
    if (runStatus === "rejected") return { stage: 2, state: "failed", sentence: "The review rejected the change. Read the reason and run it again." };
    if (runStatus === "failed") return { stage: at, state: "failed", sentence: "The run failed. Read the reason, then run it again." };
    if (resumable) return { stage: at, state: "waiting", sentence: "The run stopped early. Resume it to go on." };
  }
  return { ...ticketTrack(ticket.status, ticket.activeRun), sentence: "" };
}
