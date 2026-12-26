import { useEffect, useSyncExternalStore } from "react";
import { hasTauri } from "./tauri";

// A window that is only hidden in the tray, or was started there, still calls its page "visible": the window itself is asked.
let windowHidden = false;
let watching = false;
const subs = new Set<() => void>();
const tell = () => { for (const f of subs) f(); };
const shown = () => document.visibilityState !== "hidden" && !windowHidden;

async function watchWindow(): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  const look = async () => {
    const hidden = !(await win.isVisible()) || (await win.isMinimized());
    if (hidden !== windowHidden) { windowHidden = hidden; tell(); }
  };
  await look();
  await win.onFocusChanged(() => { void look(); });
  await win.onResized(() => { void look(); });
}

function subscribe(f: () => void): () => void {
  subs.add(f);
  if (!watching) {
    watching = true;
    document.addEventListener("visibilitychange", tell);
    if (hasTauri()) watchWindow().catch(() => { /* the page's own state is left */ });
  }
  return () => { subs.delete(f); };
}

// False while the window is hidden or minimised: nothing may poll or redraw then; the live state is read again when it is shown.
export const useDocumentVisible = (): boolean => useSyncExternalStore(subscribe, shown);

// index.css pauses every animation under html[data-hidden]; an animation in a hidden window still redraws.
export function useHiddenMark(): void {
  const visible = useDocumentVisible();
  useEffect(() => {
    if (visible) delete document.documentElement.dataset.hidden;
    else document.documentElement.dataset.hidden = "true";
  }, [visible]);
}
