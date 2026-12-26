import { useQuery } from "@tanstack/react-query";
import { actors } from "../api/actors.js";

export function Avatar({ actorId, size = "md" }: { actorId?: string | null, size?: "sm" | "md" | "lg" }) {
  const aq = useQuery({ queryKey: ["actors"], queryFn: actors.list });
  const actor = aq.data?.find((a) => a.id === actorId);
  const name = actor?.name || actorId || "Unknown";
  const initials = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

  // Initials only: no picture is loaded from outside.
  const sizeClasses = {
    sm: "w-6 h-6",
    md: "w-8 h-8",
    lg: "w-10 h-10"
  };

  return (
    <div className={`${sizeClasses[size]} rounded-full border border-white/10 overflow-hidden shrink-0 bg-surface-container-highest flex items-center justify-center`} title={name}>
      <span aria-hidden className="text-[11px] font-medium text-on-surface-variant">{actorId ? initials : "?"}</span>
    </div>
  );
}
