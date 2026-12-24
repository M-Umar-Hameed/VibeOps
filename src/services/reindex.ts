import { convertOldRows } from "./knowledge.js";
import { sweepUnindexedNotes } from "./notes.js";
import { errorReason } from "./errors.js";

// Old vector spaces, and notes saved while the model was not ready. Each has a timer of its own: a conversion can take
// hours. A timer after each run, not an interval: runs must not overlap.
export function startReindexTimers(
  convert: () => Promise<unknown> = convertOldRows,
  sweep: () => Promise<unknown> = sweepUnindexedNotes,
): void {
  for (const job of [convert, sweep]) {
    const run = () => void job()
      .catch((e) => console.warn(`knowledge repair failed: ${errorReason(e)}`))
      .finally(() => setTimeout(run, 5 * 60_000).unref());
    setTimeout(run, 60_000).unref();
  }
}
