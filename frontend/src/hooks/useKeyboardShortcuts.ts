import { useEffect } from "react";

export interface AppShortcutHandlers {
  onFocusSearch: () => void;
  onRefresh: () => void;
  onSwitchView: (view: "changes" | "history" | "conflicts") => void;
  onCloseActiveTab: () => void;
}

function isEditableElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    el.isContentEditable
  );
}

/**
 * Registers global desktop keyboard shortcuts for navigation, refresh, and tab management.
 */
export function useKeyboardShortcuts({
  onFocusSearch,
  onRefresh,
  onSwitchView,
  onCloseActiveTab,
}: AppShortcutHandlers) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const editable = isEditableElement(document.activeElement as HTMLElement | null);

      if (e.key === "F5") {
        e.preventDefault();
        onRefresh();
        return;
      }

      if (!mod) return;

      if (key === "f") {
        e.preventDefault();
        onFocusSearch();
        return;
      }

      if (key === "r" && !e.shiftKey) {
        e.preventDefault();
        onRefresh();
        return;
      }

      if (key === "w" && !e.shiftKey) {
        e.preventDefault();
        onCloseActiveTab();
        return;
      }

      if (!editable && (key === "1" || key === "2" || key === "3")) {
        e.preventDefault();
        if (key === "1") onSwitchView("changes");
        else if (key === "2") onSwitchView("history");
        else if (key === "3") onSwitchView("conflicts");
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onFocusSearch, onRefresh, onSwitchView, onCloseActiveTab]);
}
