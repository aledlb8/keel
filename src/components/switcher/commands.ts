/**
 * Everything the switcher can do, gathered from the menus.
 *
 * The right-click menus and the menu bar are the list of what Keel can do to a
 * pane, a deck, a project and the app (`components/menu/actions.ts`). The
 * switcher reads the same builders for the pane in front, its deck and its
 * project, then the app's own, so Ctrl+P can reach anything a menu can, named
 * the same and showing the same shortcut. Disabled entries are left out.
 */

import type { ReactNode } from "react";
import { MonitorUp, type LucideIcon } from "lucide-react";

import {
  deckMenu,
  goBarMenu,
  helpBarMenu,
  paneMenu,
  projectMenu,
  sidebarMenu,
  viewBarMenu,
} from "@/components/menu/actions";
import type { MenuEntry } from "@/components/menu/MenuEntries";
import type { TitlebarActions } from "@/components/Titlebar";
import { ask } from "@/lib/ask";
import { shortcutKeys } from "@/lib/keymap";
import {
  flattenMenu,
  mergeCommands,
  plainLabel,
  type MenuCommand,
  type MenuNode,
} from "@/lib/menuCommands";
import { isParked } from "@/lib/parking";
import { mainDeckOf } from "@/lib/screens";
import { listPanes } from "@/lib/tree";
import { sendDeckToNextScreen } from "@/state/navigation";
import { useKeel } from "@/state/store";

/** What "this pane", "this deck" and "this project" mean where the switcher opened. */
export interface SwitcherScope {
  projectId: string | null;
  deckId: string | null;
  paneId: string | null;
}

export interface SwitcherCommand {
  key: string;
  label: string;
  /** What it acts on: "Terminal · Fix the login", "Deck · Reviews". */
  detail?: string | undefined;
  search: string[];
  icon?: LucideIcon | undefined;
  leading?: ReactNode | undefined;
  shortcut?: string | undefined;
  /** A toggle, and whether it is on. */
  checked?: boolean | undefined;
  /** One of the few shown before you type anything. */
  resting?: boolean | undefined;
  run: () => void;
}

/** The commands worth showing before anything is typed; the rest are a search away. */
const RESTING = new Set([
  "add terminals",
  "new deck",
  "overview of every deck",
  "reopen the closed pane",
  "go back",
  "agent board",
  "keyboard shortcuts",
]);

/** The main window's scope: the project in front, the deck it shows, its focused pane. */
export function mainScope(): SwitcherScope {
  const state = useKeel.getState();
  const project = state.projects.find((item) => item.id === state.activeProjectId) ?? null;
  const deck = mainDeckOf(project, state.screens);
  const paneId =
    deck?.focused && listPanes(deck.tree).includes(deck.focused) ? deck.focused : null;
  return { projectId: project?.id ?? null, deckId: deck?.id ?? null, paneId };
}

/** Words a command answers to besides its own name. */
const ALSO_KNOWN_AS: Record<string, string[]> = {
  "telegram": ["main agent", "assistant"],
  "agents & profiles": ["agent settings", "accounts", "logins"],
  "keyboard shortcuts": ["keys", "keybindings"],
  "private vpn": ["tunnel", "proxy"],
  "files and git": ["inspector"],
  "preferences": ["settings", "options", "font", "text size", "sounds", "volume"],
  "quiet mode": ["mute", "silence", "do not disturb", "notifications"],
};

type Flat = MenuCommand<LucideIcon, ReactNode>;

function flat(entries: MenuEntry[], radios = true): Flat[] {
  return flattenMenu(entries as MenuNode<LucideIcon, ReactNode>[], { radios });
}

/** Ask first when the menu would have asked: its second click becomes a dialog here. */
function guarded(command: Flat): () => void {
  if (!command.confirm) return command.run;
  const question = /click again/i.test(command.confirm)
    ? `${command.label}?`
    : `${command.confirm}?`;
  return () => {
    void ask(question, { confirm: command.label, destructive: command.destructive }).then(
      (ok) => {
        if (ok) command.run();
      },
    );
  };
}

export interface ViewState {
  sidebar: boolean;
  inspector: boolean;
}

/**
 * The commands for `scope`, most specific first. `actions` and `view` are the
 * main window's; without them (in a window of its own) only what the pane,
 * deck and project menus offer is listed.
 */
export function switcherCommands(
  scope: SwitcherScope,
  actions: TitlebarActions | null,
  view: ViewState | null,
  extras: SwitcherCommand[] = [],
): SwitcherCommand[] {
  const state = useKeel.getState();
  const project = state.projects.find((item) => item.id === scope.projectId) ?? null;
  const deck = project?.decks.find((item) => item.id === scope.deckId) ?? null;
  const pane = deck && scope.paneId ? (deck.panes[scope.paneId] ?? null) : null;

  const groups: { commands: (Flat & { scope: string; detail?: string })[]; general?: boolean }[] = [];
  const tag = (commands: Flat[], scopeName: string, detail?: string) =>
    commands.map((command) => ({ ...command, scope: scopeName, ...(detail ? { detail } : {}) }));

  if (project && deck && pane && scope.paneId) {
    groups.push({
      commands: tag(
        flat(paneMenu(project.id, scope.paneId, "pane")),
        "pane",
        `${pane.editor ? "Editor" : "Terminal"} · ${pane.title}`,
      ),
    });
  }
  if (project && deck) {
    const sendKeys = shortcutKeys("sendDeck");
    const send: Flat = {
      path: ["Send the deck to the next screen"],
      label: "Send the deck to the next screen",
      icon: MonitorUp,
      shortcut: sendKeys || undefined,
      destructive: false,
      run: () => void sendDeckToNextScreen(deck.id).catch(() => {}),
    };
    // A parked deck has nothing running to put on a screen.
    const deckCommands = flat(deckMenu(project.id, deck.id));
    groups.push({
      commands: tag(isParked(project) ? deckCommands : [...deckCommands, send], "deck", `Deck · ${deck.name}`),
    });
  }
  if (project) {
    groups.push({
      commands: tag(flat(projectMenu(project.id)), "project", `Project · ${project.name}`),
    });
  }
  const app: Flat[] = [...flat(sidebarMenu())];
  if (actions) {
    app.push(
      // Decks have a group of their own in the switcher; the switcher is "Go to…".
      ...flat(goBarMenu(actions), false).filter((command) => plainLabel(command.label) !== "go to"),
      ...flat(viewBarMenu(actions, view?.sidebar ?? true, view?.inspector ?? false)),
      ...flat(helpBarMenu(actions)),
    );
  }
  groups.push({ commands: tag(app, "app"), general: true });

  const rested = new Set<string>();
  const commands = mergeCommands(groups).map((command): SwitcherCommand => {
    const plain = plainLabel(command.label);
    const resting = RESTING.has(plain) && !rested.has(plain);
    if (resting) rested.add(plain);
    return {
      key: `${command.scope}:${command.label}`,
      label: command.label,
      detail: command.detail,
      search: [
        command.label,
        ...command.path,
        ...(ALSO_KNOWN_AS[plainLabel(command.path[command.path.length - 1] ?? "")] ?? []),
        command.detail ?? "",
      ],
      icon: command.icon,
      leading: command.leading,
      shortcut: command.shortcut,
      checked: command.checked,
      resting,
      run: guarded(command),
    };
  });
  return [...extras, ...commands];
}
