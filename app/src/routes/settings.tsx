import { useEffect, useState } from "react";
import { isAuthRejected } from "../lib/queryClient.js";
import { LocalNodeTab } from "../components/settings/LocalNodeTab.js";
import { IntegrationsTab } from "../components/settings/IntegrationsTab.js";
import { ProjectsTab } from "../components/settings/WorkspacesCard.js";
import { AIModelsTab } from "../components/settings/AIModelsTab.js";
import { MCPTab } from "../components/settings/MCPTab.js";
import { PluginsTab } from "../components/settings/PluginsTab.js";

type TabId = "node" | "projects" | "integrations" | "ai" | "mcp" | "plugins";

export function SettingsScreen() {
  const rawTab = new URLSearchParams(window.location.search).get("tab");
  const TAB_IDS: TabId[] = ["node", "projects", "integrations", "ai", "mcp", "plugins"];
  const initTab: TabId = TAB_IDS.includes(rawTab as TabId) ? (rawTab as TabId) : "ai";
  const [activeTab, setActiveTab] = useState<TabId>(initTab);
  const [rejected] = useState(isAuthRejected);

  // A link to a card names it in the address hash. The card can render after the
  // page, so the page is watched for it for a few seconds.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!id) return;
    const scroll = () => {
      const el = document.getElementById(id);
      el?.scrollIntoView();
      return !!el;
    };
    if (scroll()) return;
    const observer = new MutationObserver(() => { if (scroll()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = setTimeout(() => observer.disconnect(), 5000);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, []);

  const tabs: { id: TabId; label: string; icon: string }[] = [
    { id: "ai", label: "AI models", icon: "psychology" },
    { id: "projects", label: "Projects", icon: "folder" },
    { id: "integrations", label: "Integrations", icon: "hub" },
    { id: "mcp", label: "Connect an agent", icon: "lan" },
    { id: "plugins", label: "Plugins", icon: "extension" },
    { id: "node", label: "Local server", icon: "dns" },
  ];

  return (
    <div className="absolute inset-0 flex flex-col overflow-hidden">
      <div className="shrink-0 px-4 md:px-8 pt-6 pb-4">
        <h1 className="text-[20px] font-semibold text-on-surface">Settings</h1>
      </div>
      <div className="flex-1 flex flex-col xl:flex-row overflow-hidden">
        {/* Settings Sidebar */}
        <div className="w-full xl:w-56 flex-shrink-0 flex flex-wrap gap-2 xl:block xl:space-y-0.5 px-4 md:pl-8 md:pr-2 pb-4">
        {tabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            aria-pressed={activeTab === tab.id}
            className={`flex-shrink-0 xl:w-full flex items-center gap-2 xl:gap-3 h-9 px-2 xl:px-3 rounded-lg text-sm transition-colors duration-150 cursor-pointer ${
              activeTab === tab.id ? "bg-surface-container-highest text-on-surface" : "text-on-surface-variant hover:bg-white/5 hover:text-on-surface"
            }`}
          >
            <span className={`material-symbols-outlined text-[18px] w-5 text-center ${activeTab === tab.id ? "text-primary-fixed-dim" : ""}`}>{tab.icon}</span>
            <span className="whitespace-nowrap">{tab.label}</span>
          </button>
        ))}
      </div>

      {/* Main Content Area */}
      <div className="@container flex-1 overflow-y-auto px-6 md:px-8 pb-8 terminal-scroll">
        {activeTab === "node" && <LocalNodeTab rejected={rejected} />}
        {activeTab === "projects" && <ProjectsTab />}
        {activeTab === "integrations" && <IntegrationsTab />}
        {activeTab === "ai" && <AIModelsTab />}
        {activeTab === "mcp" && <MCPTab />}
        {activeTab === "plugins" && <PluginsTab />}
      </div>
    </div>
  </div>
  );
}
