import { useEffect, useState } from "react";
import { BTN, FIELD } from "../../lib/ui.js";
import { hostPort, previewUrl } from "../../lib/preview-address.js";
import { openOutside } from "../Markdown.js";
import { useOwnOrigins, usePrograms } from "./usePrograms.js";

export function PreviewView({
  sessionId,
  name,
  onName,
  resizing,
}: {
  sessionId: string;
  name: string | null;
  onName: (name: string) => void;
  resizing: boolean;
}) {
  const programs = usePrograms(sessionId);
  const own = useOwnOrigins();
  const [reloadCount, setReloadCount] = useState(0);

  const previewable = own
    ? programs.flatMap((program) => {
        if (!program.address) return [];
        const url = previewUrl(program.address, own);
        return url ? [{ program, url }] : [];
      })
    : [];

  const selected = name !== null
    ? previewable.find((item) => item.program.name === name)
    : previewable[0];

  useEffect(() => {
    if (name === null && selected) onName(selected.program.name);
  }, [name, selected, onName]);

  if (!own) return <div className="flex-1 min-h-0" />;

  if (!selected) {
    return (
      <div className="flex-1 min-h-0 p-4">
        <p className="text-sm text-on-surface-variant">The program has ended.</p>
      </div>
    );
  }

  const label = hostPort(selected.url);

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-white/10">
        {previewable.length > 1 ? (
          <select
            aria-label="Program"
            value={selected.program.name}
            onChange={(e) => onName(e.target.value)}
            className={`${FIELD} flex-1 min-w-0 font-mono text-xs`}
          >
            {previewable.map((item) => (
              <option key={item.program.name} value={item.program.name}>
                {hostPort(item.url)}
              </option>
            ))}
          </select>
        ) : (
          <span className="flex-1 min-w-0 truncate font-mono text-xs text-on-surface-variant">
            {label}
          </span>
        )}
        <button type="button" onClick={() => setReloadCount((n) => n + 1)} className={BTN}>
          Reload
        </button>
        <button type="button" onClick={() => void openOutside(selected.url)} className={BTN}>
          Open in browser
        </button>
      </div>
      <iframe
        key={`${selected.program.name}:${selected.program.startedAt}:${reloadCount}`}
        src={selected.url}
        title={`Preview of ${label}`}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
        className="flex-1 min-h-0 w-full bg-white border-0"
        style={resizing ? { pointerEvents: "none" } : undefined}
      />
    </div>
  );
}
