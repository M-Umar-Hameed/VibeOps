import { useState, useEffect } from "react";
import { Outlet } from "@tanstack/react-router";
import { Sidebar } from "../components/layout/Sidebar";
import { TopBar } from "../components/layout/TopBar";
import { ShortcutsPopup } from "../components/layout/ShortcutsPopup";
import { Wizard, GitMissingLine } from "../components/Wizard";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { AuthError } from "../api/errors";
import { checkForUpdate } from "../lib/updater";
import { startEventStream } from "../lib/events";
import { useNotifier } from "../lib/notify";
import { ConnectionBanner } from "../components/layout/ConnectionBanner";
import { ActiveJobs } from "../components/JobProgress";
import { ChatQueue } from "../components/chat/ChatQueue";

export function Root() {
  const [wizardDone, setWizardDone] = useState(false);
  useNotifier();
  // Asked until the server answers: at the first start it comes up some seconds after the window. Answered once, or the
  // wizard would go when it has made the first project.
  const firstRun = useQuery({
    queryKey: ["first-run"], queryFn: () => api.get("/system/first-run") as Promise<{ firstRun: boolean; gitMissing?: string | null }>,
    staleTime: Infinity, retry: (_n, e) => !(e instanceof AuthError), retryDelay: 2000,
  });

  useEffect(() => {
    checkForUpdate();
    startEventStream();
  }, []);

  return (
    <div className="flex h-screen w-full relative overflow-hidden">
      {firstRun.data?.firstRun && !wizardDone && <Wizard onComplete={() => setWizardDone(true)} gitMissing={firstRun.data.gitMissing} />}
      <Sidebar />

      <main className="ml-[240px] flex-1 flex flex-col h-screen overflow-hidden w-full transition-colors duration-300">
        <TopBar />
        <ConnectionBanner />
        {firstRun.data?.gitMissing && <GitMissingLine text={firstRun.data.gitMissing} />}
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
