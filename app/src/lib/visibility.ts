import { useEffect, useState } from "react";

const shown = () => document.visibilityState !== "hidden";

// False while the window is hidden or minimised: nothing may poll or redraw then; the live state is read again when it is shown.
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(shown);
  useEffect(() => {
    const on = () => setVisible(shown());
    document.addEventListener("visibilitychange", on);
    on();
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

// index.css pauses every animation under html[data-hidden]; an animation in a hidden window still redraws.
export function useHiddenMark(): void {
  const visible = useDocumentVisible();
  useEffect(() => {
    if (visible) delete document.documentElement.dataset.hidden;
    else document.documentElement.dataset.hidden = "true";
  }, [visible]);
}
