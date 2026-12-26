import { useEffect, useState } from "react";
import { useStreamDown, useCleaning } from "../../lib/events";
import { useNetworkDown, useAuthRejected, useDatabaseDown } from "../../lib/queryClient";
import { useHiddenMark } from "../../lib/visibility";

export function ConnectionBanner() {
  useHiddenMark();
  const streamDown = useStreamDown();
  const networkDown = useNetworkDown();
  const rejected = useAuthRejected();
  const databaseDown = useDatabaseDown();
  const cleaning = useCleaning();
  const [streamLost, setStreamLost] = useState(false);

  useEffect(() => {
    if (!streamDown) { setStreamLost(false); return; }
    const t = setTimeout(() => setStreamLost(true), 3000);
    return () => clearTimeout(t);
  }, [streamDown]);

  const refusal = rejected ? "VibeOps refuses the key of this window. Enter the right one under Settings, Local server" : databaseDown;
  if (!refusal && cleaning && !networkDown) {
    return (
      <div role="status" className="px-4 py-2 text-xs text-on-surface-variant bg-surface-container border-b border-white/5">
        VibeOps is tidying its database and answers again in a moment
      </div>
    );
  }
  if (!refusal && !streamLost && !networkDown) return null;
  return (
    <div role="alert" className="px-4 py-2 text-xs text-error bg-surface-container border-b border-white/5">
      {refusal ?? "Cannot reach the VibeOps server. Retrying..."}
    </div>
  );
}
