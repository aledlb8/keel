/**
 * Links in a terminal pane: web addresses, OSC 8 hyperlinks and file paths.
 *
 * Every kind opens on Ctrl+click (Cmd+click on a Mac) and does nothing on a
 * plain click, so dragging a selection across a link never launches anything.
 * The preferences can make a plain click open them too (`setLinkClick`); a
 * click that ends a selection still does not.
 * Hovering one says so in a small hint, and an OSC 8 link's hint names where it
 * really goes, since the text it is drawn on can say anything.
 *
 * - **Web addresses** open in the default browser. xterm's own handlers would
 *   ask `confirm()` and then `window.open`, which in this webview opens nothing
 *   you can use.
 * - **OSC 8 hyperlinks** do the same for http(s), and treat `file:` as a path.
 *   Every other scheme is ignored.
 * - **Paths** are looked for only in the row under the pointer, when xterm asks,
 *   and only the ones that exist become links (`terminalFiles.ts`). A path the
 *   terminal soft-wrapped onto the next row is read whole (`terminalRows.ts`).
 *   One an agent's TUI broke with its own newline is two rows of text, and
 *   cannot be.
 */

import { WebLinksAddon } from "@xterm/addon-web-links";
import type { IDisposable, ILink, Terminal } from "@xterm/xterm";

import {
  openPaneFile,
  openPaneFileAt,
  openWebLink,
  resolveFiles,
  type FoundFile,
} from "./terminalFiles.ts";
import { findPaths, isLinkGesture, uriTarget } from "./terminalLinks.ts";
import { logicalLine, rangeOf, touchesRow, type LogicalLine } from "./terminalRows.ts";

/** How long the pointer rests on a link before the hint shows. */
const HINT_DELAY_MS = 450;

const MODIFIER =
  typeof navigator !== "undefined" && /Mac OS X|Macintosh/i.test(navigator.userAgent)
    ? "Cmd"
    : "Ctrl";

let linkClick: "ctrl" | "click" = "ctrl";

/** What opens a link in every terminal from now on, from the preferences. */
export function setLinkClick(mode: "ctrl" | "click"): void {
  linkClick = mode;
}

/** "Ctrl+click", or "Click" when a plain click opens links. */
function gesture(): string {
  return linkClick === "click" ? "Click" : `${MODIFIER}+click`;
}

const HINT_CLASS =
  "pointer-events-none absolute z-20 max-w-[min(28rem,90%)] truncate rounded-chip bg-popover px-2 py-1 text-small text-dim shadow-[var(--keel-lift)]";

function short(text: string, max = 64): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The "Ctrl+click to open" hint, drawn inside the terminal near the pointer. */
function createHint(term: Terminal) {
  let element: HTMLDivElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const hide = () => {
    clearTimeout(timer);
    timer = undefined;
    element?.remove();
  };

  const show = (event: MouseEvent, label: string) => {
    clearTimeout(timer);
    const { clientX, clientY } = event;
    timer = setTimeout(() => {
      const host = term.element;
      if (!host) return;
      element ??= document.createElement("div");
      element.className = HINT_CLASS;
      element.textContent = label;
      host.appendChild(element);
      const box = host.getBoundingClientRect();
      const left = Math.max(4, Math.min(clientX - box.left + 10, box.width - element.offsetWidth - 4));
      let top = clientY - box.top + 18;
      if (top + element.offsetHeight > box.height - 4) {
        top = clientY - box.top - element.offsetHeight - 10;
      }
      element.style.left = `${left}px`;
      element.style.top = `${Math.max(4, top)}px`;
    }, HINT_DELAY_MS);
  };

  return { show, hide };
}

/**
 * Give a terminal its links. Call before or after `open`; everything it adds
 * goes when the terminal is disposed, or when the returned handle is.
 */
export function attachTerminalLinks(term: Terminal, paneId: string): IDisposable {
  const hint = createHint(term);
  // Paths are checked asynchronously; an answer for a terminal that has gone
  // must not reach its link machinery.
  let disposed = false;
  const opens = (event: MouseEvent) => isLinkGesture(event, linkClick, term.hasSelection());

  term.loadAddon(
    new WebLinksAddon(
      (event, uri) => {
        if (!opens(event)) return;
        hint.hide();
        const target = uriTarget(uri);
        if (target?.kind === "web") openWebLink(target.url);
      },
      {
        hover: (event) => hint.show(event, `${gesture()} to open link`),
        leave: () => hint.hide(),
      },
    ),
  );

  term.options.linkHandler = {
    // `file:` links are handled below; every other scheme is refused there.
    allowNonHttpProtocols: true,
    activate(event, uri) {
      if (!opens(event)) return;
      hint.hide();
      const target = uriTarget(uri);
      if (target?.kind === "web") openWebLink(target.url);
      else if (target?.kind === "file") {
        void openPaneFileAt(paneId, target.path, target.line, target.column);
      }
    },
    hover(event, uri) {
      const target = uriTarget(uri);
      if (!target) return;
      const where = target.kind === "web" ? target.url : target.path;
      hint.show(event, `${gesture()} to open ${short(where)}`);
    },
    leave: () => hint.hide(),
  };

  const fileLink = (line: LogicalLine, file: FoundFile): ILink | null => {
    const range = rangeOf(line, file.match.start, file.match.end);
    if (!range) return null;
    // Says what the click will do: a file outside the projects that is not a
    // document or a picture is shown in its folder, not opened.
    const label = () =>
      file.opening === "editor"
        ? `${gesture()} to open in the editor`
        : file.opening === "reveal"
          ? `${gesture()} to show in its folder`
          : `${gesture()} to open`;
    return {
      range,
      text: line.text.slice(file.match.start, file.match.end),
      activate(event) {
        if (!opens(event)) return;
        hint.hide();
        openPaneFile(file, file.match.line, file.match.column);
      },
      hover: (event) => hint.show(event, label()),
      leave: () => hint.hide(),
    };
  };

  const provider = term.registerLinkProvider({
    provideLinks(y, callback) {
      const row = y - 1;
      const line = logicalLine(term.buffer.active, row);
      const matches = line.text
        ? findPaths(line.text).filter((match) => touchesRow(line, match.start, match.end, row))
        : [];
      if (matches.length === 0) {
        callback(undefined);
        return;
      }
      resolveFiles(paneId, matches).then(
        (files) => {
          if (disposed) return;
          const links = files
            .map((file) => fileLink(line, file))
            .filter((link): link is ILink => link !== null);
          callback(links.length > 0 ? links : undefined);
        },
        () => {
          if (!disposed) callback(undefined);
        },
      );
    },
  });

  return {
    dispose() {
      disposed = true;
      provider.dispose();
      hint.hide();
    },
  };
}
