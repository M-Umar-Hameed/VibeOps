import { useEffect, useState } from "react";
import { useStreamDown } from "../../lib/events";
import { useNetworkDown } from "../../lib/queryClient";

export function ConnectionBanner() {
  const streamDown = useStreamDown();
  const networkDown = useNetworkDown();
  const [streamLost, setStreamLost] = useState(false);

  useEffect(() => {
    if (!streamDown) { setStreamLost(false); return; }
    const t = setTimeout(() => setStreamLost(true), 3000);
    return () => clearTimeout(t);
  }, [streamDown]);

  if (!streamLost && !networkDown) return null;
  return (
    <div role="alert" className="px-4 py-2 text-xs text-error bg-surface-container border-b border-white/5">
      Cannot reach the VibeOps server. Retrying...
    </div>
  );
}
