import { useState, useEffect } from "react";
import { Outlet } from "@tanstack/react-router";
import { Sidebar } from "../components/layout/Sidebar";
import { TopBar } from "../components/layout/TopBar";
import { ShortcutsPopup } from "../components/layout/ShortcutsPopup";
import { Wizard } from "../components/Wizard";
import { api } from "../lib/api";
import { checkForUpdate } from "../lib/updater";
import { startEventStream } from "../lib/events";
import { ConnectionBanner } from "../components/layout/ConnectionBanner";
import { ActiveJobs } from "../components/JobProgress";
import { ChatQueue } from "../components/chat/ChatQueue";

export function Root() {
  const [showWizard, setShowWizard] = useState(false);

  useEffect(() => {
    api.get("/system/first-run").then((res: any) => {
      if (res.firstRun) setShowWizard(true);
    }).catch(() => {});
    checkForUpdate();
    startEventStream();
  }, []);

  return (
    <div className="flex h-screen w-full relative overflow-hidden">
      {showWizard && <Wizard onComplete={() => setShowWizard(false)} />}
      <Sidebar />

      <main className="ml-[240px] flex-1 flex flex-col h-screen overflow-hidden w-full transition-colors duration-300">
        <TopBar />
        <ConnectionBanner />
        <div className="relative flex-1 overflow-y-auto p-4 md:p-margin-desktop space-y-4 md:space-y-gutter terminal-scroll">
          <Outlet />
          <ChatQueue />
        </div>
      </main>
      <ShortcutsPopup />
      <ActiveJobs />
    </div>
  );
}
