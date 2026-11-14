/**
 * Menus, flattened into commands for the switcher.
 *
 * Every menu in Keel is data (`components/menu/actions.ts`), built from the
 * store at the moment it opens. The switcher reuses those builders rather than
 * keeping a second list of actions that would drift: whatever a right-click or
 * the menu bar can do right now, Ctrl+P can find by name.
 *
 * Flattening keeps what can be done and drops what cannot — disabled entries,
 * labels, separators, and a radio's current choice — and spells a submenu out
 * as a path: "Move to deck › 2 · Reviews". Pure; the shape below is the part
 * of a menu entry this needs, which every `MenuEntry` already is.
 */

/** A menu entry, as far as flattening is concerned. */
export type MenuNode<Icon = unknown, Leading = unknown> =
  | {
      kind: "item";
      label: string;
      icon?: Icon | undefined;
      leading?: Leading | undefined;
      shortcut?: string | undefined;
      disabled?: boolean | undefined;
      destructive?: boolean | undefined;
      confirm?: string | undefined;
      onSelect: () => void;
    }
  | { kind: "separator" }
  | { kind: "label"; label: string }
  | {
      kind: "check";
      label: string;
      checked: boolean;
      shortcut?: string | undefined;
      disabled?: boolean | undefined;
      onChange: (checked: boolean) => void;
    }
  | {
      kind: "sub";
      label: string;
      icon?: Icon | undefined;
      leading?: Leading | undefined;
      disabled?: boolean | undefined;
      entries: readonly MenuNode<Icon, Leading>[];
    }
  | {
      kind: "radio";
      value: string;
      options: readonly { value: string; label: string; shortcut?: string | undefined }[];
      onChange: (value: string) => void;
    };

export interface MenuCommand<Icon = unknown, Leading = unknown> {
  /** The labels from the top of the menu down to this command. */
  path: string[];
  /** The path read as one label: "Hand off to › Codex". */
  label: string;
  icon?: Icon | undefined;
  leading?: Leading | undefined;
  shortcut?: string | undefined;
  /** Set for a toggle: whether it is on now. */
  checked?: boolean | undefined;
  destructive: boolean;
  /** The menu asks before doing it; so should anything else that runs it. */
  confirm?: string | undefined;
  run: () => void;
}

export const PATH_SEPARATOR = " › ";

export interface FlattenOptions {
  /** Take each choice of a radio group as a command. On by default. */
  radios?: boolean | undefined;
}

export function flattenMenu<Icon, Leading>(
  entries: readonly MenuNode<Icon, Leading>[],
  options: FlattenOptions = {},
  path: readonly string[] = [],
  inherited: { icon?: Icon | undefined; leading?: Leading | undefined } = {},
): MenuCommand<Icon, Leading>[] {
  const commands: MenuCommand<Icon, Leading>[] = [];
  // A label names the radio group under it, as "Decks" does in the Go menu.
  let heading: string | null = null;
  for (const entry of entries) {
    switch (entry.kind) {
      case "separator":
        heading = null;
        break;
      case "label":
        heading = entry.label;
        break;
      case "item": {
        if (entry.disabled) break;
        const full = [...path, entry.label];
        commands.push({
          path: full,
          label: full.join(PATH_SEPARATOR),
          icon: entry.icon ?? inherited.icon,
          leading: entry.leading ?? inherited.leading,
          shortcut: entry.shortcut || undefined,
          destructive: entry.destructive === true,
          confirm: entry.confirm,
          run: entry.onSelect,
        });
        break;
      }
      case "check": {
        if (entry.disabled) break;
        const full = [...path, entry.label];
        const checked = entry.checked;
        commands.push({
          path: full,
          label: full.join(PATH_SEPARATOR),
          shortcut: entry.shortcut || undefined,
          checked,
          destructive: false,
          run: () => entry.onChange(!checked),
        });
        break;
      }
      case "sub":
        if (entry.disabled) break;
        commands.push(
          ...flattenMenu(entry.entries, options, [...path, entry.label], {
            icon: entry.icon ?? inherited.icon,
            leading: entry.leading ?? inherited.leading,
          }),
        );
        break;
      case "radio": {
        if (options.radios === false) break;
        const prefix = path.length > 0 ? path : heading ? [heading] : [];
        for (const option of entry.options) {
          if (option.value === entry.value) continue;
          const full = [...prefix, option.label];
          commands.push({
            path: full,
            label: full.join(PATH_SEPARATOR),
            icon: inherited.icon,
            leading: inherited.leading,
            shortcut: option.shortcut || undefined,
            destructive: false,
            run: () => entry.onChange(option.value),
          });
        }
        break;
      }
    }
  }
  return commands;
}

/** A label without the trailing "…" a menu uses for "this opens a dialog". */
export function plainLabel(label: string): string {
  return label.replace(/(…|\.\.\.)$/u, "").trim().toLocaleLowerCase();
}

/**
 * Commands from several menus, most specific first, without repeats: a later
 * command goes when an earlier one has the same label or the same shortcut —
 * the menu bar's "Split right" is the focused pane's "Split right", and its
 * "Close the focused pane" is the pane's "Close terminal", both Ctrl+W. Only
 * commands marked `general` are dropped this way; a pane's "Rename" and a
 * deck's "Rename" are different commands and both stay.
 */
export function mergeCommands<T extends { label: string; shortcut?: string | undefined }>(
  groups: readonly { commands: readonly T[]; general?: boolean }[],
): T[] {
  const labels = new Set<string>();
  const shortcuts = new Set<string>();
  const merged: T[] = [];
  for (const group of groups) {
    const seenHere = new Set<string>();
    for (const command of group.commands) {
      const label = plainLabel(command.label);
      const repeated =
        labels.has(label) || (command.shortcut !== undefined && shortcuts.has(command.shortcut));
      if (group.general && repeated) continue;
      if (seenHere.has(label)) continue;
      seenHere.add(label);
      merged.push(command);
    }
    for (const command of group.commands) {
      labels.add(plainLabel(command.label));
      if (command.shortcut) shortcuts.add(command.shortcut);
    }
  }
  return merged;
}
