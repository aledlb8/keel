/**
 * A CodeMirror surface for one open file. Created once per tab id so typing
 * does not remount the editor.
 *
 * The same file can be open in two panes at once, so each surface follows the
 * shared buffer: what you type in one appears in the other, and neither can
 * save a stale copy over the other's edits.
 */

import { useEffect, useRef } from "react";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { bracketMatching } from "@codemirror/language";
import { searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  gutters,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";

import { gitGutter, setGitBase } from "@/components/editor/gitGutter";
import { languageFor } from "@/components/editor/language";
import { keelEditorTheme } from "@/components/editor/theme";
import { fromStore, syncTransaction } from "@/lib/editorSync";
import { registerEditorView } from "@/lib/editorViews";
import { gutterBaseKey } from "@/lib/git";
import { gitBase, readOnlyContents } from "@/lib/workspace";
import { useWorkspace } from "@/state/workspace";

function editorLock(readOnly: boolean) {
  return [EditorView.editable.of(!readOnly), EditorState.readOnly.of(readOnly)];
}

export function CodeEditor({
  id,
  rel,
  focused,
}: {
  id: string;
  rel: string;
  /** Its pane has focus: the caret goes here. */
  focused: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const state = useWorkspace.getState();
    let readOnly = readOnlyContents(state.snapshots[id]);
    const language = languageFor(rel);
    const lock = new Compartment();
    /** The buffer as this surface last wrote or received it. */
    let known = state.buffers[id] ?? "";
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: state.buffers[id] ?? "",
        extensions: [
          keelEditorTheme,
          history(),
          lineNumbers(),
          gitGutter(),
          // The numbers belong to their lines, not to the window: scrolling a
          // long line sideways carries them off with the code rather than
          // pinning them over it. CodeMirror pins them by default.
          gutters({ fixed: false }),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          bracketMatching(),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                void useWorkspace.getState().saveTab(id);
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
          ]),
          lock.of(editorLock(readOnly)),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            known = update.state.doc.toString();
            // What the store pushed in is already the buffer.
            if (update.transactions.some((tr) => tr.annotation(fromStore))) return;
            useWorkspace.getState().setBuffer(id, known);
          }),
          ...(language ? [language] : []),
        ],
      }),
    });
    viewRef.current = view;
    const unregister = registerEditorView(id, view);

    // The committed copy the change gutter measures against. Read again when
    // HEAD moves or git's view of this file does — a commit or checkout
    // changes what counts as unchanged — and not on every status refresh,
    // which agents cause every couple of seconds (see `gutterBaseKey`).
    let destroyed = false;
    let base: string | null = null;
    let baseRequest = 0;
    let gitSeen = gutterBaseKey(state.git, rel);
    const loadBase = () => {
      const request = ++baseRequest;
      const show = (next: string | null) => {
        if (destroyed || request !== baseRequest || next === base) return;
        base = next;
        setGitBase(view, next);
      };
      const { root, git } = useWorkspace.getState();
      if (!root || readOnly || git?.repo === false) {
        show(null);
        return;
      }
      gitBase(root, rel).then(show, () => show(null));
    };
    loadBase();

    // Another pane showing this file typed into it, or the file was read from
    // disk again. Only what differs is replaced (see editorSync.ts).
    const unsubscribe = useWorkspace.subscribe((next, previous) => {
      const nextReadOnly = readOnlyContents(next.snapshots[id]);
      const gitNow = next.git === previous.git ? gitSeen : gutterBaseKey(next.git, rel);
      if (nextReadOnly !== readOnly) {
        readOnly = nextReadOnly;
        view.dispatch({ effects: lock.reconfigure(editorLock(readOnly)) });
        loadBase();
      } else if (gitNow !== gitSeen) {
        loadBase();
      }
      gitSeen = gitNow;
      const text = next.buffers[id];
      if (text === undefined || text === known) return;
      known = text;
      // A read from disk sets the buffer and the original together.
      const fromDisk = next.originals[id] === text && previous.originals[id] !== text;
      const spec = syncTransaction(view.state.doc.toString(), text, fromDisk);
      if (spec) view.dispatch(spec);
    });

    return () => {
      destroyed = true;
      unregister();
      unsubscribe();
      view.destroy();
      viewRef.current = null;
    };
  }, [id, rel]);

  useEffect(() => {
    if (focused) viewRef.current?.focus();
  }, [focused, id, rel]);

  return <div ref={hostRef} className="h-full min-h-0" />;
}
