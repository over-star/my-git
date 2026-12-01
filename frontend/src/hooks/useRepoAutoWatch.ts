import { useEffect, useRef } from "react";
import { Events } from "@wailsio/runtime";
import { GitService } from "../../bindings/gitpulse";

/**
 * Watches the active local repository via fsnotify and triggers debounced silent refreshes.
 */
export function useRepoAutoWatch(
  activePath: string | null,
  onRepoChanged: (repoPath: string) => void
) {
  const activePathRef = useRef<string | null>(activePath);
  const callbackRef = useRef(onRepoChanged);

  useEffect(() => {
    activePathRef.current = activePath;
  }, [activePath]);

  useEffect(() => {
    callbackRef.current = onRepoChanged;
  }, [onRepoChanged]);

  useEffect(() => {
    GitService.WatchRepo(activePath ?? "").catch(() => {});
  }, [activePath]);

  useEffect(() => {
    const off = Events.On("repo:changed", (ev: any) => {
      const changedPath = String(ev?.data ?? ev ?? "").trim();
      const current = activePathRef.current;
      if (!changedPath || !current) return;
      if (changedPath.toLowerCase() === current.toLowerCase()) {
        callbackRef.current(current);
      }
    });
    return () => {
      if (typeof off === "function") off();
      GitService.WatchRepo("").catch(() => {});
    };
  }, []);
}
