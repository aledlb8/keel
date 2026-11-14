/**
 * Files in the current project that the switcher's query names, best first.
 *
 * The listing is fetched once per opening (see `lib/fileIndex.ts`) and ranked
 * here on every keystroke, deferred so the field never waits on it. Files an
 * agent touched in the last few minutes and files with changes in git rank
 * above an equal match.
 */

import { useDeferredValue, useEffect, useMemo, useState } from "react";

import { cachedFiles, loadFiles, type ProjectFiles } from "@/lib/fileIndex";
import type { FileMatch } from "@/lib/fileRank";
import { RECENT_MS, recentAt } from "@/lib/recentFiles";
import { useWorkspace } from "@/state/workspace";

export function useFileMatches(
  query: string,
  enabled: boolean,
  limit = 8,
): { matches: FileMatch[]; changed: ReadonlySet<string>; root: string | null } {
  const root = useWorkspace((state) => state.root);
  const showHidden = useWorkspace((state) => state.showHidden);
  const git = useWorkspace((state) => state.git);
  const [files, setFiles] = useState<ProjectFiles | null>(() =>
    enabled ? cachedFiles(root, showHidden) : null,
  );

  useEffect(() => {
    if (!enabled || !root) {
      setFiles(null);
      return;
    }
    let live = true;
    setFiles(cachedFiles(root, showHidden));
    void loadFiles(root, showHidden).then((loaded) => {
      if (live && loaded) setFiles(loaded);
    });
    return () => {
      live = false;
    };
  }, [enabled, root, showHidden]);

  const changed = useMemo(
    () => new Set((git?.files ?? []).filter((file) => !file.folder).map((file) => file.path)),
    [git],
  );

  const deferred = useDeferredValue(query);
  const matches = useMemo(() => {
    if (!files || files.root !== root) return [];
    return files.search.rank(
      deferred,
      {
        changed,
        touchedAt: (rel) => recentAt(files.root, rel),
        recentMs: RECENT_MS,
        now: Date.now(),
      },
      limit,
    );
  }, [files, root, deferred, changed, limit]);

  return { matches, changed, root };
}
