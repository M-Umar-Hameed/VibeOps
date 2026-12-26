import { useEffect, useState } from "react";

export function ShortcutsPopup() {
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Toggle popup on F4
      if (e.key === "F4") {
        e.preventDefault();
        setIsOpen((prev) => !prev);
      }
      
      // Close on Escape
      if (e.key === "Escape" && isOpen) {
        setIsOpen(false);
      }
    };
    
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  if (!isOpen) return null;

  const shortcuts = [
    { key: "Ctrl + K", desc: "Search tickets" },
    { key: "Ctrl + Shift + O", desc: "New chat" },
    { key: "Ctrl + Shift + F", desc: "Search chats" },
    { key: "Ctrl + P", desc: "Find a file in the chat" },
    { key: "ArrowUp", desc: "Edit the last message" },
    { key: "F4", desc: "Show or hide this list" },
    { key: "Esc", desc: "Leave an edit, close a menu, press twice to stop an answer" },
  ];

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center pointer-events-auto">
      <div 
        className="absolute inset-0 bg-background/80"
        onClick={() => setIsOpen(false)}
      />
      
      <div className="relative bg-surface-container border border-white/10 rounded-2xl shadow-2xl p-6 w-full max-w-md">
        <div className="flex justify-between items-center mb-6">
          <h2 className="text-[15px] font-semibold text-on-surface">Keyboard shortcuts</h2>
          <button 
            aria-label="Close" className="p-2 text-on-surface-variant hover:text-on-surface hover:bg-white/5 rounded-lg transition-colors cursor-pointer"
            onClick={() => setIsOpen(false)}
          >
            <span className="material-symbols-outlined text-sm">close</span>
          </button>
        </div>
        
        <div className="space-y-4">
          {shortcuts.map((s, i) => (
            <div key={i} className="flex justify-between items-center py-2 border-b border-white/5 last:border-0">
              <span className="text-on-surface-variant text-sm">{s.desc}</span>
              <kbd className="bg-surface-container-highest px-2.5 py-1 rounded-md text-on-surface font-code-sm text-xs border border-white/10">
                {s.key}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
