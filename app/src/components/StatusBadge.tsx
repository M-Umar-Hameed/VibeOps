import { statusLabel } from "../lib/status.js";

export function StatusBadge({ status }: { status: string }) {
  return <span className="text-xs text-on-surface-variant whitespace-nowrap">{statusLabel(status)}</span>;
}

export function Priority({ priority }: { priority?: string }) {
  if (!priority || priority === "normal") return null;
  return <span className={`text-xs shrink-0 ${priority === "urgent" || priority === "critical" ? "text-error" : "text-outline"}`}>{statusLabel(priority)}</span>;
}
