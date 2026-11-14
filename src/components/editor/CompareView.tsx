/**
 * Your unsaved edits against the file as it is on disk now — what "Compare"
 * shows when an agent changed a file you were editing. Read-only: the choice
 * itself is made in the bar above it.
 *
 * The disk side is read when it opens and again whenever git status moves,
 * which every write in the project does, so it keeps up with an agent that is
 * still working.
 */

import { useEffect, useMemo, useState } from "react";
import { FileDiff } from "lucide-react";

import { DockNotice } from "@/components/Dock";
import { DiffBody } from "@/components/editor/DiffView";
import { LoadingRows } from "@/components/inspector/LoadingRows";
import { toEditorText } from "@/lib/lineEndings";
import { textDiff } from "@/lib/textDiff";
import { workspaceRead } from "@/lib/workspace";
import { useWorkspace, type EditorTab } from "@/state/workspace";

export function CompareView({ id, rel, name }: { id: string; rel: string; name: string }) {
  const root = useWorkspace((state) => state.root);
  const git = useWorkspace((state) => state.git);
  const buffer = useWorkspace((state) => state.buffers[id] ?? "");
  const context = useWorkspace((state) => state.diffContext);
  /** The disk's text; null once it turns out there is none. */
  const [disk, setDisk] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!root) return;
    let live = true;
    workspaceRead(root, rel).then(
      (contents) => {
        if (live) setDisk(contents.binary ? null : toEditorText(contents.text));
      },
      () => {
        if (live) setDisk(null);
      },
    );
    return () => {
      live = false;
    };
  }, [root, rel, git]);

  const diff = useMemo(
    () => (typeof disk === "string" ? textDiff(rel, disk, buffer, context) : null),
    [rel, disk, buffer, context],
  );
  const tab = useMemo<EditorTab>(
    () => ({ id, kind: "diff", rel, staged: false, name }),
    [id, rel, name],
  );

  if (disk === undefined) return <LoadingRows label="Reading the file on disk" rows={12} />;
  if (disk === null || !diff) {
    return (
      <DockNotice
        icon={FileDiff}
        title="Nothing on disk to compare with"
        detail="The file was deleted, or isn't text any more."
        className="h-full justify-center"
      />
    );
  }
  if (diff.hunks.length === 0) {
    return (
      <DockNotice
        icon={FileDiff}
        title="Your version matches the disk"
        detail={
          disk === buffer
            ? "Nothing differs between them."
            : "They differ only in the newline at the end."
        }
        className="h-full justify-center"
      />
    );
  }
  return (
    <DiffBody id={`compare:${id}`} diff={diff} tab={tab} editable={false} source={{ kind: "unsaved" }} />
  );
}
