import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { actors } from "../api/actors.js";
import { git } from "../api/git.js";

export function Avatar({ actorId, size = "md" }: { actorId?: string | null, size?: "sm" | "md" | "lg" }) {
  const aq = useQuery({ queryKey: ["actors"], queryFn: actors.list });
  const gq = useQuery({ queryKey: ["git-identity"], queryFn: git.identity, staleTime: Infinity });
  const [imgError, setImgError] = useState(false);
  const actor = aq.data?.find((a) => a.id === actorId);
  const name = actor?.name || actorId || "Unknown";
  const initials = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

  // Only the owner's own picture comes from the web. Names of agents are not sent anywhere.
  const identityName = gq.data?.name ?? null;
  const photo = actor?.kind === "human" && identityName && !imgError
    ? `https://github.com/${encodeURIComponent(identityName)}.png`
    : null;

  const sizeClasses = {
    sm: "w-6 h-6",
    md: "w-8 h-8",
    lg: "w-10 h-10"
  };

  return (
    <div className={`${sizeClasses[size]} rounded-full border border-white/10 overflow-hidden shrink-0 bg-surface-container-highest flex items-center justify-center`} title={name}>
      {photo ? (
        <img
          src={photo}
          alt={name}
          className="w-full h-full object-cover"
          onError={() => setImgError(true)}
        />
      ) : (
        <span aria-hidden className="text-[11px] font-medium text-on-surface-variant">{actorId ? initials : "?"}</span>
      )}
    </div>
  );
}
