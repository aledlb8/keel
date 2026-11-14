/**
 * An editor pane: open files and diffs, living in the layout like a terminal.
 *
 * It used to be a dock of its own beside the canvas, outside the layout tree —
 * so it hung over every deck, emptied whenever you changed project, and could
 * not be moved. Now it is a pane. It belongs to one deck and is saved with it,
 * and it splits, zooms, drags and closes the way a terminal does. Only what it
 * shows is saved; the text is read from disk when it next comes on screen.
 *
 * The header is its tabs and, like a terminal's strip, the handle you drag it
 * by. The body is the tab on screen: a CodeMirror surface, a diff, or — for a
 * file that is not text — a viewer for what it is (see FilePreview).
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  Binary,
  ChevronDown,
  ChevronRight,
  Eye,
  FileDiff,
  FileText,
  Maximize2,
  Minimize2,
  RotateCcw,
  SplitSquareHorizontal,
  SplitSquareVertical,
  SquareArrowOutUpRight,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { DockNotice } from "@/components/Dock";
import { ContextMenuEntries, type MenuEntry } from "@/components/menu/MenuEntries";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CodeEditor } from "@/components/editor/CodeEditor";
import { CompareView } from "@/components/editor/CompareView";
import { DiffView } from "@/components/editor/DiffView";
import { FilePreview } from "@/components/editor/FilePreview";
import { languageName } from "@/components/editor/language";
import { TurnTag } from "@/components/editor/TurnTag";
import { FileIcon } from "@/components/inspector/FileIcon";
import { LoadingRows } from "@/components/inspector/LoadingRows";
import { editorRefId, editorRefName } from "@/lib/editorRefs";
import { showEditorTab } from "@/lib/editorTabs";
import { diffStats, parentRel } from "@/lib/git";
import { withShortcut } from "@/lib/keymap";
import {
  absolutePath,
  errorMessage,
  formatBytes,
  PREVIEW_LABEL,
  previewKind,
  type PreviewKind,
} from "@/lib/preview";
import type { Direction, EditorRef, Pane } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useWorkspace, type ExternalChange } from "@/state/workspace";

/** The tab a pane has on screen: its active one, or its first. */
function shownTab(pane: Pane): EditorRef | null {
  const editor = pane.editor;
  if (!editor) return null;
  return (
    editor.tabs.find((tab) => editorRefId(tab) === editor.active) ??
    editor.tabs[0] ??
    null
  );
}

function useDirty(ref: EditorRef): boolean {
  const id = editorRefId(ref);
  return useWorkspace(
    (state) =>
      ref.kind === "file" && (state.buffers[id] ?? "") !== (state.originals[id] ?? ""),
  );
}

function HeaderButton({
  label,
  onClick,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-danger={danger ? "true" : undefined}
      onClick={onClick}
      className="k-icon-btn size-6"
    >
      {children}
    </button>
  );
}

export interface EditorHeaderProps {
  projectId: string;
  pane: Pane;
  focused: boolean;
  zoomed: boolean;
  onFocus: () => void;
  onSplit: (direction: Direction) => void;
  onZoom: () => void;
  onClose: () => void;
  /** A press on the strip, which may turn into dragging the pane. */
  onDragStart: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

/**
 * Which ends of the tab strip have more beyond them.
 *
 * The strip scrolls without a scrollbar, so this is what says so: the side
 * with more files fades out, and once either side is cut off the whole list
 * becomes reachable from a menu. Tabs coming and going change what fits
 * without anything being resized, hence the count in the dependencies.
 */
function useStripEdges(strip: RefObject<HTMLDivElement | null>, tabs: number) {
  const [edges, setEdges] = useState({ start: false, end: false });

  const read = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const room = el.scrollWidth - el.clientWidth;
    // A pixel of slack: fractional layout never quite lands on the end.
    const next = { start: el.scrollLeft > 1, end: el.scrollLeft < room - 1 };
    setEdges((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  }, [strip]);

  useEffect(() => {
    read();
  }, [read, tabs]);

  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    el.addEventListener("scroll", read, { passive: true });
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", read);
      observer.disconnect();
    };
  }, [strip, read]);

  return edges;
}

export function EditorHeader({
  projectId,
  pane,
  focused,
  zoomed,
  onFocus,
  onSplit,
  onZoom,
  onClose,
  onDragStart,
}: EditorHeaderProps) {
  const tabs = pane.editor?.tabs ?? [];
  const shown = shownTab(pane);
  const shownId = shown ? editorRefId(shown) : null;
  const strip = useRef<HTMLDivElement>(null);
  const edges = useStripEdges(strip, tabs.length);
  const cutOff = edges.start || edges.end;

  return (
    <div
      data-no-select
      data-focused={focused ? "true" : undefined}
      className="k-pane-head flex h-8 shrink-0 cursor-grab items-center gap-1 pl-1 pr-1"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        // Tabs are not buttons, so a tab is a handle too; a click still selects it.
        if ((event.target as HTMLElement).closest("button, input")) return;
        onDragStart(event);
      }}
      onMouseDown={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        // Keep the caret in the editor while you pick a tab or press a button.
        event.preventDefault();
        if (!(event.target as HTMLElement).closest("button")) onFocus();
      }}
    >
      {/* Full height, so the strip is the same band whether it scrolls or
          not, and a focused tab has room for its ring. */}
      <div
        ref={strip}
        role="tablist"
        aria-label="Open files"
        data-edge-start={edges.start ? "true" : undefined}
        data-edge-end={edges.end ? "true" : undefined}
        className="k-tabstrip k-scroll-hidden flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
      >
        {tabs.map((tab) => {
          const id = editorRefId(tab);
          return (
            <TabChip
              key={id}
              projectId={projectId}
              paneId={pane.id}
              tab={tab}
              active={id === shownId}
            />
          );
        })}
      </div>

      {/* Only once a tab has been pushed out of sight: with everything on
          screen the strip is the list, and a second one would be clutter. */}
      {cutOff ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="All open files"
              aria-label="All open files"
              className="k-icon-btn size-6 shrink-0"
            >
              <ChevronDown className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="max-h-[50vh] min-w-56 overflow-y-auto"
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <DropdownMenuRadioGroup
              value={shownId ?? ""}
              onValueChange={(id) => showEditorTab(projectId, pane.id, id)}
            >
              {tabs.map((tab) => {
                const id = editorRefId(tab);
                const name = editorRefName(tab);
                const folder = parentRel(tab.rel);
                return (
                  <DropdownMenuRadioItem key={id} value={id}>
                    {tab.kind === "diff" ? (
                      <FileDiff aria-hidden className="size-3.5 text-faint" />
                    ) : (
                      <FileIcon name={name} />
                    )}
                    <span className="min-w-0 truncate">{name}</span>
                    {folder ? (
                      <span className="min-w-0 truncate text-small text-faint">
                        {folder}
                      </span>
                    ) : null}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <div
        className={cn(
          "flex shrink-0 items-center gap-px transition-opacity duration-100",
          // As quiet as the terminal header's: 75% keeps a faint icon at 3.2:1.
          focused ? "opacity-100" : "opacity-75 group-hover/pane:opacity-100",
        )}
      >
        <HeaderButton
          label={withShortcut("Split right", "splitRight")}
          onClick={() => onSplit("row")}
        >
          <SplitSquareHorizontal className="size-3.5" />
        </HeaderButton>
        <HeaderButton
          label={withShortcut("Split down", "splitDown")}
          onClick={() => onSplit("column")}
        >
          <SplitSquareVertical className="size-3.5" />
        </HeaderButton>
        <HeaderButton
          label={withShortcut(zoomed ? "Restore" : "Fullscreen", "fullscreen")}
          onClick={onZoom}
        >
          {zoomed ? (
            <Minimize2 className="size-3.5" />
          ) : (
            <Maximize2 className="size-3.5" />
          )}
        </HeaderButton>
        <HeaderButton label={withShortcut("Close", "closePane")} danger onClick={onClose}>
          <X className="size-3.5" />
        </HeaderButton>
      </div>
    </div>
  );
}

/**
 * A tab. The close button waits for hover — except on the tab you are on — and
 * an unsaved file shows a dot in its place until you reach for it.
 *
 * Once there are more tabs than strip, the one you are on pulls itself into
 * view. The strip scrolls without a scrollbar, so a tab opened off the end
 * would otherwise land somewhere you cannot see and nothing would appear to
 * have happened.
 */
function TabChip({
  projectId,
  paneId,
  tab,
  active,
}: {
  projectId: string;
  paneId: string;
  tab: EditorRef;
  active: boolean;
}) {
  const id = editorRefId(tab);
  const name = editorRefName(tab);
  const dirty = useDirty(tab);
  const chip = useRef<HTMLDivElement>(null);
  const close = () => useWorkspace.getState().closeTab(projectId, paneId, id);

  useEffect(() => {
    if (!active) return;
    // `nearest` on both axes: the least scrolling that reveals it, and no
    // vertical movement in a strip that only scrolls sideways.
    chip.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={chip}
          role="tab"
          aria-selected={active}
          data-active={active}
          title={
            tab.kind === "diff"
              ? tab.base
                ? `Changes in ${tab.rel} during a turn`
                : `Changes in ${tab.rel}${tab.rev ? ` at ${tab.rev.slice(0, 7)}` : ""}`
              : tab.rel
          }
          className="k-tab group/tab"
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("button")) return;
            showEditorTab(projectId, paneId, id);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            close();
          }}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            {tab.kind === "diff" ? (
              <FileDiff aria-hidden className="size-3.5 shrink-0 text-faint" />
            ) : (
              <FileIcon name={name} />
            )}
            <span className="min-w-0 truncate">{name}</span>
          </span>

          <span className="relative grid size-[18px] shrink-0 place-items-center">
            {dirty ? (
              <span
                aria-hidden
                className="size-[7px] rounded-full bg-foreground/60 group-hover/tab:opacity-0"
              />
            ) : null}
            <button
              type="button"
              title="Close"
              aria-label={`Close ${name}`}
              onClick={close}
              className={cn(
                "k-icon-btn absolute inset-0",
                active && !dirty
                  ? ""
                  : "opacity-0 focus-visible:opacity-100 group-hover/tab:opacity-100",
              )}
            >
              <X className="size-3" />
            </button>
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuEntries entries={() => tabMenu(tab, close)} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A tab's right-click menu. */
function tabMenu(tab: EditorRef, close: () => void): MenuEntry[] {
  const id = editorRefId(tab);
  return [
    ...(tab.kind === "file"
      ? [
          {
            kind: "item" as const,
            label: "Reload from disk",
            icon: RotateCcw,
            onSelect: () => void useWorkspace.getState().reloadFromDisk(id),
          },
          { kind: "separator" as const },
        ]
      : []),
    { kind: "item", label: "Close", icon: X, onSelect: close },
  ];
}

export interface EditorBodyProps {
  /** The folder the pane's project is. Contents only load while it is the open one. */
  projectPath: string | null;
  pane: Pane;
  focused: boolean;
  /** On screen: the active deck of the active project. */
  visible: boolean;
  onFocus: (paneId: string) => void;
}

export function EditorBody({
  projectPath,
  pane,
  focused,
  visible,
  onFocus,
}: EditorBodyProps) {
  const active = shownTab(pane);
  const id = active ? editorRefId(active) : null;
  const root = useWorkspace((state) => state.root);
  // Every project's decks stay mounted. A pane from a folder that is not the
  // open one has no contents to show, and nothing to show them to.
  const here = root !== null && root === projectPath;
  const known = useWorkspace(
    (state) => id !== null && state.editors.some((tab) => tab.id === id),
  );
  const loading = useWorkspace((state) => (id ? Boolean(state.editorLoading[id]) : false));
  const error = useWorkspace((state) => (id ? (state.editorErrors[id] ?? null) : null));
  const snapshot = useWorkspace((state) => (id ? state.snapshots[id] : undefined));
  const diff = useWorkspace((state) => (id ? state.diffs[id] : undefined));
  const external = useWorkspace((state) => (id ? (state.externalChange[id] ?? null) : null));
  // Tabs whose viewer was swapped for their bytes. Not saved: a reopened
  // file gets its viewer back.
  const [asBytes, setAsBytes] = useState<Record<string, boolean>>({});
  // Tabs comparing their unsaved edits with the disk. Settling the change
  // (reload, keep mine) ends the comparison with it.
  const [comparing, setComparing] = useState<Record<string, boolean>>({});
  const showCompare = Boolean(id && comparing[id] && external === "changed");
  const preview: PreviewState | null =
    active?.kind === "file" && snapshot?.binary && id && root
      ? (() => {
          const kind = previewKind(active.rel, snapshot.format);
          const path = absolutePath(root, active.rel);
          return {
            kind,
            size: snapshot.size,
            bytes: kind === "hex" || Boolean(asBytes[id]),
            setBytes: (bytes: boolean) => setAsBytes((current) => ({ ...current, [id]: bytes })),
            openExternally: () =>
              void openPath(path).catch((err: unknown) =>
                toast.error(`Couldn't open ${editorRefName(active)}: ${errorMessage(err)}`),
              ),
          };
        })()
      : null;

  const kind = active?.kind;
  const rel = active?.rel;
  const staged = active?.staged;
  const rev = active?.rev;
  const base = active?.base;
  const origPath = active?.origPath;
  useEffect(() => {
    if (!here || !visible || !kind || rel === undefined || known) return;
    void useWorkspace.getState().ensureDocument({
      kind,
      rel,
      staged: Boolean(staged),
      ...(rev ? { rev } : {}),
      ...(base ? { base } : {}),
      ...(origPath ? { origPath } : {}),
    });
  }, [here, visible, kind, rel, staged, rev, base, origPath, known]);

  return (
    <div
      data-editor-pane={pane.id}
      className="flex h-full min-h-0 flex-col"
      onMouseDown={() => onFocus(pane.id)}
    >
      {!active || !id ? (
        <DockNotice
          icon={FileText}
          title="No open files"
          detail="Open a file from the files panel."
          className="h-full justify-center"
        />
      ) : !here ? null : (
        <>
          <PathBar
            tab={active}
            id={id}
            truncated={Boolean(snapshot?.truncated && !snapshot.binary)}
            lossy={Boolean(snapshot?.lossy && !snapshot.binary && !snapshot.truncated)}
            stats={active.kind === "diff" && diff ? diffStats(diff) : null}
            preview={known && !loading && !error ? preview : null}
          />
          {active.kind === "file" && external && known && !loading && !error ? (
            <ExternalChangeBar
              id={id}
              name={editorRefName(active)}
              kind={external}
              comparing={showCompare}
              onCompare={() =>
                setComparing((current) => ({ ...current, [id]: !showCompare }))
              }
            />
          ) : null}
          <div className="relative min-h-0 flex-1">
            {!known || loading ? (
              <LoadingRows
                label={active.kind === "diff" ? "Loading diff" : "Loading file"}
                rows={12}
              />
            ) : error ? (
              <div className="flex h-full flex-col items-center justify-center gap-2">
                <DockNotice icon={FileDiff} title="Couldn't load this file" detail={error} />
                <button
                  type="button"
                  className="k-tag"
                  onClick={() => void useWorkspace.getState().ensureDocument(active)}
                >
                  Retry
                </button>
              </div>
            ) : preview && snapshot && root ? (
              <FilePreview
                root={root}
                rel={active.rel}
                kind={preview.bytes ? "hex" : preview.kind}
                snapshot={snapshot}
                onShowBytes={() => preview.setBytes(true)}
                onOpenExternally={preview.openExternally}
              />
            ) : active.kind === "diff" ? (
              <DiffView id={id} />
            ) : (
              <>
                <CodeEditor key={id} id={id} rel={active.rel} focused={focused && !showCompare} />
                {/* Over the editor rather than instead of it, so going back
                    finds the caret, the scroll and the undo history as left. */}
                {showCompare ? (
                  <div className="absolute inset-0 bg-[color:var(--keel-term-solid)]">
                    <CompareView id={id} rel={active.rel} name={editorRefName(active)} />
                  </div>
                ) : null}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The way out when a file you have unsaved edits in changes or vanishes on
 * disk: take the disk's version, look at the two side by side, or keep yours
 * — then the next save overwrites the disk, because you chose that.
 */
function ExternalChangeBar({
  id,
  name,
  kind,
  comparing,
  onCompare,
}: {
  id: string;
  name: string;
  kind: ExternalChange;
  comparing: boolean;
  onCompare: () => void;
}) {
  const workspace = useWorkspace.getState;
  return (
    <div
      role="status"
      className="flex min-h-[var(--keel-h-row)] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 bg-veil px-3 py-1 text-small"
    >
      <span className="min-w-0 flex-1 text-dim">
        {kind === "deleted"
          ? `${name} was deleted on disk. Your unsaved edits are still here.`
          : comparing
            ? "The file on disk (−) against your unsaved edits (+)."
            : `${name} changed on disk while you had unsaved edits.`}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {kind === "changed" ? (
          <>
            <button
              type="button"
              className="k-tag"
              title="Drop your edits and take the file as it is on disk"
              onClick={() => void workspace().reloadFromDisk(id)}
            >
              Reload from disk
            </button>
            <button type="button" className="k-tag" onClick={onCompare}>
              {comparing ? "Back to editing" : "Compare"}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="k-tag"
            onClick={() => void workspace().closeEditor(id)}
          >
            Close
          </button>
        )}
        <button
          type="button"
          className="k-tag"
          title={
            kind === "deleted"
              ? "Keep your edits; saving writes the file again"
              : "Keep your edits; the next save overwrites the file on disk"
          }
          onClick={() => void workspace().keepMine(id)}
        >
          Keep mine
        </button>
      </div>
    </div>
  );
}

/** A binary tab: what it is, and whether its viewer or its bytes are showing. */
interface PreviewState {
  kind: PreviewKind;
  size: number;
  bytes: boolean;
  setBytes: (bytes: boolean) => void;
  openExternally: () => void;
}

/** Where the file lives, and the one fact about it worth knowing right now. */
function PathBar({
  tab,
  id,
  truncated,
  lossy,
  stats,
  preview,
}: {
  tab: EditorRef;
  id: string;
  truncated: boolean;
  /** Not UTF-8: shown as best it reads, and not editable. */
  lossy: boolean;
  stats: { added: number; removed: number } | null;
  preview: PreviewState | null;
}) {
  const dirty = useDirty(tab);
  const segments = tab.rel.split("/");
  const shown = segments.length > 4 ? ["…", ...segments.slice(-4)] : segments;

  return (
    <div className="flex h-[var(--keel-h-row)] shrink-0 items-center gap-3 border-y border-[color:var(--keel-term-border)] px-3">
      <nav
        aria-label="Path"
        title={tab.rel}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-small text-faint"
      >
        {shown.map((segment, index) => {
          const last = index === shown.length - 1;
          return (
            <span
              key={`${index}:${segment}`}
              className={cn("flex min-w-0 items-center gap-1", last ? "shrink" : "shrink-0")}
            >
              {index > 0 ? (
                <ChevronRight aria-hidden className="size-3 shrink-0 opacity-60" />
              ) : null}
              <span className={cn("truncate", last && "text-dim")}>{segment}</span>
            </span>
          );
        })}
      </nav>

      <div className="flex shrink-0 items-center gap-2.5 text-small">
        {truncated ? (
          <span className="text-faint">Showing the start of a large file</span>
        ) : null}
        {lossy ? (
          <span
            className="text-faint"
            title="This file isn't UTF-8 text. Characters Keel can't read show as �, and saving would write those over the real ones, so editing is off."
          >
            Read-only: not UTF-8 text
          </span>
        ) : null}
        {preview ? (
          <PreviewControls preview={preview} />
        ) : tab.kind === "diff" ? (
          <>
            {stats ? (
              <span className="flex items-center gap-1.5 font-mono tabular-nums">
                <span className="text-[color:var(--keel-done)]">+{stats.added}</span>
                <span className="text-[color:var(--keel-dead)]">−{stats.removed}</span>
              </span>
            ) : null}
            {tab.base ? (
              <TurnTag base={tab.base} rev={tab.rev} />
            ) : (
              <span className={cn("k-tag", tab.rev && "font-mono")}>
                {tab.rev ? tab.rev.slice(0, 7) : tab.staged ? "Staged" : "Working tree"}
              </span>
            )}
          </>
        ) : lossy ? null : dirty && !truncated ? (
          <>
            <span className="text-faint">Unsaved</span>
            <button
              type="button"
              title="Save (Ctrl+S)"
              onClick={() => void useWorkspace.getState().saveTab(id)}
              className="k-tag"
            >
              Save
            </button>
          </>
        ) : truncated ? null : (
          <span className="text-faint">{languageName(tab.rel)}</span>
        )}
      </div>
    </div>
  );
}

/**
 * A binary tab's corner of the path bar: what the file is and how big, a
 * switch between its viewer and its bytes, and a way out to the app that owns
 * the format. A file with no viewer is only ever bytes, so it gets neither.
 */
function PreviewControls({ preview }: { preview: PreviewState }) {
  const viewable = preview.kind !== "hex";
  return (
    <>
      <span className="text-faint tabular-nums">
        {PREVIEW_LABEL[preview.kind]} · {formatBytes(preview.size)}
      </span>
      {viewable ? (
        <>
          <div className="k-seg p-[2px]">
            <button
              type="button"
              title="Preview"
              aria-label="Preview"
              data-active={!preview.bytes}
              onClick={() => preview.setBytes(false)}
              className="k-seg-btn h-[18px] px-1.5"
            >
              <Eye className="size-3.5" />
            </button>
            <button
              type="button"
              title="Bytes"
              aria-label="Bytes"
              data-active={preview.bytes}
              onClick={() => preview.setBytes(true)}
              className="k-seg-btn h-[18px] px-1.5"
            >
              <Binary className="size-3.5" />
            </button>
          </div>
          <button
            type="button"
            title="Open in default app"
            aria-label="Open in default app"
            onClick={preview.openExternally}
            className="k-icon-btn size-6"
          >
            <SquareArrowOutUpRight className="size-3.5" />
          </button>
        </>
      ) : null}
    </>
  );
}
