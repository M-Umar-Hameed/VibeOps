import type { ReactNode } from "react";
import { go } from "./Markdown.js";

export function AgentSetupLink({ children = "Set one up" }: { children?: ReactNode }) {
  return (
    <a
      href="/settings?tab=ai"
      onClick={(e) => {
        e.preventDefault();
        go("/settings?tab=ai");
      }}
      className="text-primary hover:underline"
    >
      {children}
    </a>
  );
}
