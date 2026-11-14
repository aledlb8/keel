/**
 * Every keyboard shortcut in the app, in one place.
 *
 * Two things here are load-bearing:
 *
 *  1. **Capture phase.** xterm calls `stopPropagation()` on any chord it decides
 *     to turn into an escape sequence, so a normal bubble-phase listener on
 *     `window` never sees it. Capture runs before the terminal's own handler,
 *     so we get first refusal and can stop the key reaching the agent.
 *
 *  2. **`event.code`, not `event.key`.** `code` is the physical key, unaffected by
 *     modifiers or keyboard layout. With `key`, Ctrl+Shift+W is "W" on one layout
 *     and something else entirely on another.
 *
 * The default chords follow the browser / Windows Terminal vocabulary people
 * already have in their fingers: Ctrl+T to add, Ctrl+W to close, Ctrl+1…9 to
 * jump. Shift is only added when a bare Ctrl chord would steal a key the
 * terminal actually uses (Ctrl+D is EOF, Ctrl+S is XOFF, Ctrl+E is end-of-line).
 * Alt+Shift is never used — on Windows it is the default keyboard-layout switch.
 *
 * **Defaults live here; your changes do not.** What you customise is saved as
 * overrides — a different chord, or none at all — and `setKeybindingOverrides`
 * folds them over the defaults into the active set everything else reads.
 * Resetting a shortcut drops its override, so a default improved in a later
 * release still reaches every shortcut you never touched.
 *
 * Some actions are families rather than single chords: jump to deck 1…9, move
 * the pane or the focus with the arrows. For those you choose the modifiers;
 * the keys stay the numbers and the arrows.
 */

import type { MoveDirection } from "./tree";

export type ShortcutId =
  | "goTo"
  | "filterSidebar"
  | "findInFiles"
  | "nextWaiting"
  | "goBack"
  | "goForward"
  | "nextPane"
  | "prevPane"
  | "focusDirection"
  | "jumpDeck"
  | "jumpProject"
  | "addTerminals"
  | "closePane"
  | "paneMenu"
  | "reopenClosed"
  | "splitRight"
  | "splitDown"
  | "fullscreen"
  | "balance"
  | "movePane"
  | "passKey"
  | "nextTab"
  | "prevTab"
  | "newDeck"
  | "overview"
  | "toggleSidebar"
  | "toggleInspector"
  | "menuBar"
  | "rename"
  | "deckToWindow"
  | "focusWindow"
  | "sendDeck"
  | "sendToAgent"
  | "followUp"
  | "sendToMany"
  | "openPreferences"
  | "quietMode";

export type ShortcutGroup = "Jump" | "Panes" | "Decks" | "Windows" | "View";

/** How much of the chord is yours to choose: all of it, or only the modifiers. */
export type ShortcutFamily = "single" | "digits" | "arrows";

/** A chord. For a family, `code` is a representative key (Digit1, ArrowLeft). */
export interface Binding {
  /** Physical key, as `KeyboardEvent.code`. */
  code: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

export interface Shortcut {
  id: ShortcutId;
  label: string;
  group: ShortcutGroup;
  family: ShortcutFamily;
  /** `null`: no chord until you give it one. */
  defaults: Binding | null;
}

/** What you changed: a chord in place of the default, or null for none. */
export type KeybindingOverrides = Partial<Record<ShortcutId, Binding | null>>;

/** The chord each action answers to right now. */
export type Bindings = Record<ShortcutId, Binding | null>;

function bind(
  code: string,
  mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {},
): Binding {
  return {
    code,
    ctrl: Boolean(mods.ctrl),
    shift: Boolean(mods.shift),
    alt: Boolean(mods.alt),
  };
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  "Jump",
  "Panes",
  "Decks",
  "Windows",
  "View",
];

export const SHORTCUTS: Shortcut[] = [
  {
    id: "goTo",
    label: "Go to a terminal, deck, project, file or action",
    group: "Jump",
    family: "single",
    defaults: bind("KeyP", { ctrl: true }),
  },
  {
    id: "filterSidebar",
    label: "Filter the sidebar",
    group: "Jump",
    family: "single",
    defaults: bind("KeyP", { ctrl: true, shift: true }),
  },
  {
    id: "findInFiles",
    label: "Find in files",
    group: "Jump",
    family: "single",
    defaults: bind("KeyF", { ctrl: true, shift: true }),
  },
  {
    id: "nextWaiting",
    label: "Next waiting agent",
    group: "Jump",
    family: "single",
    defaults: bind("F8"),
  },
  {
    // Back pairs with F8: jump to whoever is waiting, then Shift+F8 to return.
    // Function keys, because no shell or agent CLI needs them and none of
    // them is an AltGr chord on any layout.
    id: "goBack",
    label: "Go back to where you were",
    group: "Jump",
    family: "single",
    defaults: bind("F8", { shift: true }),
  },
  {
    id: "goForward",
    label: "Go forward again",
    group: "Jump",
    family: "single",
    defaults: bind("F8", { ctrl: true, shift: true }),
  },
  {
    id: "nextPane",
    label: "Focus the next pane",
    group: "Jump",
    family: "single",
    defaults: bind("Tab", { ctrl: true }),
  },
  {
    id: "prevPane",
    label: "Focus the previous pane",
    group: "Jump",
    family: "single",
    defaults: bind("Tab", { ctrl: true, shift: true }),
  },
  {
    // Windows Terminal's own chord for the same move, so it is already in
    // the fingers of anyone who splits panes there.
    id: "focusDirection",
    label: "Focus the pane to the left, right, above or below",
    group: "Jump",
    family: "arrows",
    defaults: bind("ArrowLeft", { alt: true }),
  },
  {
    id: "jumpDeck",
    label: "Jump to a deck",
    group: "Jump",
    family: "digits",
    defaults: bind("Digit1", { ctrl: true }),
  },
  {
    // Alt, not Ctrl+Alt: Ctrl+Alt+digit is AltGr on Spanish and other layouts,
    // and types a character.
    id: "jumpProject",
    label: "Jump to a project in the sidebar",
    group: "Jump",
    family: "digits",
    defaults: bind("Digit1", { alt: true }),
  },
  {
    id: "addTerminals",
    label: "Add terminals",
    group: "Panes",
    family: "single",
    defaults: bind("KeyT", { ctrl: true }),
  },
  {
    id: "closePane",
    label: "Close the focused pane",
    group: "Panes",
    family: "single",
    defaults: bind("KeyW", { ctrl: true }),
  },
  {
    // Shift+F10 is Windows' own "context menu" chord. The context-menu key
    // does the same from a terminal whatever this is set to.
    id: "paneMenu",
    label: "Open the focused pane's menu",
    group: "Panes",
    family: "single",
    defaults: bind("F10", { shift: true }),
  },
  {
    // The browser's "reopen closed tab", for the same reason it exists there.
    id: "reopenClosed",
    label: "Reopen the closed pane",
    group: "Panes",
    family: "single",
    defaults: bind("KeyT", { ctrl: true, shift: true }),
  },
  {
    id: "splitRight",
    label: "Split right",
    group: "Panes",
    family: "single",
    defaults: bind("KeyD", { ctrl: true, shift: true }),
  },
  {
    id: "splitDown",
    label: "Split down",
    group: "Panes",
    family: "single",
    defaults: bind("KeyS", { ctrl: true, shift: true }),
  },
  {
    id: "fullscreen",
    label: "Fullscreen the focused pane",
    group: "Panes",
    family: "single",
    defaults: bind("F11"),
  },
  {
    // Not Ctrl+Tab, which already walks the panes; these are the pair every
    // editor also answers to, and they only mean anything in an editor pane.
    id: "nextTab",
    label: "Next file in the editor",
    group: "Panes",
    family: "single",
    defaults: bind("PageDown", { ctrl: true }),
  },
  {
    id: "prevTab",
    label: "Previous file in the editor",
    group: "Panes",
    family: "single",
    defaults: bind("PageUp", { ctrl: true }),
  },
  {
    id: "balance",
    label: "Even out every split",
    group: "Panes",
    family: "single",
    defaults: bind("KeyE", { ctrl: true, shift: true }),
  },
  {
    id: "movePane",
    label: "Move the focused pane",
    group: "Panes",
    family: "arrows",
    defaults: bind("ArrowLeft", { ctrl: true, shift: true }),
  },
  {
    // Keel's own chords stay what they are; this lets one of them through to
    // the agent on purpose (Claude Code also answers to Ctrl+O, Ctrl+T and
    // Ctrl+B). Q for quoted-insert, the readline/Emacs name for "the next key
    // is literal". Not Ctrl+Alt+letter, which is AltGr typing a character on
    // Spanish and other layouts, and with Shift it is no key a shell reads.
    id: "passKey",
    label: "Send the next key to the terminal",
    group: "Panes",
    family: "single",
    defaults: bind("KeyQ", { ctrl: true, shift: true }),
  },
  {
    // Only in the editor and the diff view, the way the tab chords are only
    // in an editor; a terminal gets the chord as before. A for agent.
    id: "sendToAgent",
    label: "Send the selected lines to an agent",
    group: "Panes",
    family: "single",
    defaults: bind("KeyA", { ctrl: true, shift: true }),
  },
  {
    // L for later. With Shift it is no key a shell or agent CLI reads.
    id: "followUp",
    label: "Send a message when the agent finishes",
    group: "Panes",
    family: "single",
    defaults: bind("KeyL", { ctrl: true, shift: true }),
  },
  {
    id: "sendToMany",
    label: "Send one prompt to several panes",
    group: "Panes",
    family: "single",
    defaults: bind("KeyM", { ctrl: true, shift: true }),
  },
  {
    id: "newDeck",
    label: "New deck",
    group: "Decks",
    family: "single",
    defaults: bind("KeyN", { ctrl: true }),
  },
  {
    id: "overview",
    label: "Overview of every deck",
    group: "Decks",
    family: "single",
    defaults: bind("KeyO", { ctrl: true }),
  },
  {
    id: "deckToWindow",
    label: "Open the deck in a window of its own",
    group: "Windows",
    family: "single",
    defaults: bind("KeyN", { ctrl: true, shift: true }),
  },
  {
    // The arrow says which way: the Keel window on the screen in that direction.
    id: "focusWindow",
    label: "Go to the window on the next screen",
    group: "Windows",
    family: "arrows",
    defaults: bind("ArrowLeft", { ctrl: true, alt: true }),
  },
  {
    id: "sendDeck",
    label: "Send the deck to the next screen",
    group: "Windows",
    family: "arrows",
    defaults: bind("ArrowLeft", { ctrl: true, alt: true, shift: true }),
  },
  {
    id: "toggleSidebar",
    label: "Collapse or expand the sidebar",
    group: "View",
    family: "single",
    defaults: bind("KeyB", { ctrl: true }),
  },
  {
    id: "toggleInspector",
    label: "Collapse or expand files and git",
    group: "View",
    family: "single",
    // A letter, not Backslash: on Spanish, German and other layouts "\" needs
    // AltGr, which Windows reports as Ctrl+Alt, so Ctrl+\ could never be typed.
    // Shift+B pairs it with Ctrl+B for the sidebar on the other side.
    defaults: bind("KeyB", { ctrl: true, shift: true }),
  },
  {
    id: "menuBar",
    label: "Open the menu bar",
    group: "View",
    family: "single",
    defaults: bind("F10"),
  },
  {
    id: "rename",
    label: "Rename",
    group: "View",
    family: "single",
    defaults: bind("F2"),
  },
  {
    // Every editor's and browser's chord for its settings. No shell or agent
    // CLI reads Ctrl+comma, and it is no AltGr chord on any layout.
    id: "openPreferences",
    label: "Open preferences",
    group: "View",
    family: "single",
    defaults: bind("Comma", { ctrl: true }),
  },
  {
    // No chord to start with: quiet mode is a choice you make on purpose, and
    // the status bar mark turns it off with a click.
    id: "quietMode",
    label: "Turn quiet mode on or off",
    group: "View",
    family: "single",
    defaults: null,
  },
];

const BY_ID = new Map(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));

export function shortcutById(id: ShortcutId): Shortcut {
  const shortcut = BY_ID.get(id);
  if (!shortcut) throw new Error(`unknown shortcut ${id}`);
  return shortcut;
}

/** `Digit1`…`Digit9` map to deck 1-9. Anything past nine is rail or overview. */
export function deckIndexOf(code: string): number | null {
  const match = /^Digit([1-9])$/.exec(code);
  return match ? Number(match[1]) - 1 : null;
}

export const MOVES: Record<string, MoveDirection> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

const DIGIT_CODES = Array.from({ length: 9 }, (_, index) => `Digit${index + 1}`);
const ARROW_CODES = Object.keys(MOVES);

// ---- Overrides -------------------------------------------------------------

export function sameBinding(
  a: Binding | null | undefined,
  b: Binding | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.code === b.code && a.ctrl === b.ctrl && a.shift === b.shift && a.alt === b.alt
  );
}

export function resolveBindings(overrides: KeybindingOverrides): Bindings {
  const bindings = {} as Bindings;
  for (const shortcut of SHORTCUTS) {
    bindings[shortcut.id] =
      shortcut.id in overrides
        ? (overrides[shortcut.id] ?? null)
        : shortcut.defaults;
  }
  return bindings;
}

let active: Bindings = resolveBindings({});

/** Make these overrides the chords the whole app answers to and prints. */
export function setKeybindingOverrides(overrides: KeybindingOverrides) {
  active = resolveBindings(overrides);
}

export function activeBindings(): Bindings {
  return active;
}

export function bindingFor(id: ShortcutId): Binding | null {
  return active[id];
}

/** True when this action answers to something other than its default. */
export function isCustomized(
  id: ShortcutId,
  overrides: KeybindingOverrides,
): boolean {
  return (
    id in overrides &&
    !sameBinding(overrides[id] ?? null, shortcutById(id).defaults)
  );
}

/** Set one chord. Choosing the default again removes the override entirely. */
export function withOverride(
  overrides: KeybindingOverrides,
  id: ShortcutId,
  binding: Binding | null,
): KeybindingOverrides {
  const next = { ...overrides };
  if (sameBinding(binding, shortcutById(id).defaults)) delete next[id];
  else next[id] = binding;
  return next;
}

export function withoutOverride(
  overrides: KeybindingOverrides,
  id: ShortcutId,
): KeybindingOverrides {
  const next = { ...overrides };
  delete next[id];
  return next;
}

/** Overrides as read from disk: unknown actions and malformed chords are dropped. */
export function readKeybindingOverrides(raw: unknown): KeybindingOverrides {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const overrides: KeybindingOverrides = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const shortcut = BY_ID.get(key as ShortcutId);
    if (!shortcut) continue;
    if (value === null) {
      overrides[shortcut.id] = null;
      continue;
    }
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.code !== "string" || !entry.code) continue;
    const mods = {
      ctrl: entry.ctrl === true,
      shift: entry.shift === true,
      alt: entry.alt === true,
    };
    if (shortcut.family === "digits") {
      if (deckIndexOf(entry.code) === null) continue;
      overrides[shortcut.id] = bind("Digit1", mods);
    } else if (shortcut.family === "arrows") {
      if (!(entry.code in MOVES)) continue;
      overrides[shortcut.id] = bind("ArrowLeft", mods);
    } else {
      overrides[shortcut.id] = bind(entry.code, mods);
    }
  }
  return overrides;
}

// ---- How chords read -------------------------------------------------------

const KEY_LABELS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Space: "Space",
  Tab: "Tab",
  Enter: "Enter",
  Escape: "Esc",
  Backspace: "Backspace",
  Delete: "Del",
  Insert: "Ins",
  Home: "Home",
  End: "End",
  PageUp: "PgUp",
  PageDown: "PgDn",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  NumpadAdd: "Num +",
  NumpadSubtract: "Num -",
  NumpadMultiply: "Num *",
  NumpadDivide: "Num /",
  NumpadDecimal: "Num .",
  NumpadEnter: "Num Enter",
  ContextMenu: "Menu",
  Pause: "Pause",
  PrintScreen: "PrtSc",
};

export function keyLabel(code: string): string {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter?.[1]) return letter[1];
  const digit = /^Digit(\d)$/.exec(code);
  if (digit?.[1]) return digit[1];
  const numpad = /^Numpad(\d)$/.exec(code);
  if (numpad?.[1]) return `Num ${numpad[1]}`;
  if (/^F\d{1,2}$/.test(code)) return code;
  return KEY_LABELS[code] ?? code;
}

/** The chord as separate keycaps: ["Ctrl", "Shift", "D"]. */
export function bindingParts(
  binding: Binding,
  family: ShortcutFamily = "single",
): string[] {
  const parts: string[] = [];
  if (binding.ctrl) parts.push("Ctrl");
  if (binding.shift) parts.push("Shift");
  if (binding.alt) parts.push("Alt");
  parts.push(
    family === "digits"
      ? "1…9"
      : family === "arrows"
        ? "←/→/↑/↓"
        : keyLabel(binding.code),
  );
  return parts;
}

export function formatBinding(
  binding: Binding,
  family: ShortcutFamily = "single",
): string {
  return bindingParts(binding, family).join("+");
}

/** How an action's chord reads right now, or "" when it has none. */
export function shortcutKeys(id: ShortcutId): string {
  const binding = active[id];
  return binding ? formatBinding(binding, shortcutById(id).family) : "";
}

/** "Split right (Ctrl+Shift+D)", or just the label when there is no chord. */
export function withShortcut(label: string, id: ShortcutId): string {
  const keys = shortcutKeys(id);
  return keys ? `${label} (${keys})` : label;
}

/** The chord for one particular deck, like "Ctrl+3", or "" when there is none. */
export function deckShortcutKeys(index: number): string {
  return digitKeys("jumpDeck", index);
}

/** The chord for the project `index` places down the sidebar, like "Alt+2". */
export function projectShortcutKeys(index: number): string {
  return digitKeys("jumpProject", index);
}

function digitKeys(id: "jumpDeck" | "jumpProject", index: number): string {
  const binding = active[id];
  if (!binding || !Number.isInteger(index) || index < 0 || index > 8) return "";
  return formatBinding({ ...binding, code: `Digit${index + 1}` });
}

// ---- Matching --------------------------------------------------------------

export type ShortcutMatch =
  | { action: "goTo" }
  | { action: "filterSidebar" }
  | { action: "findInFiles" }
  | { action: "nextWaiting" }
  | { action: "goBack" }
  | { action: "goForward" }
  | { action: "nextPane" }
  | { action: "prevPane" }
  | { action: "focusDirection"; direction: MoveDirection }
  | { action: "jumpDeck"; index: number }
  | { action: "jumpProject"; index: number }
  | { action: "addTerminals" }
  | { action: "closePane" }
  | { action: "reopenClosed" }
  | { action: "splitRight" }
  | { action: "splitDown" }
  | { action: "fullscreen" }
  | { action: "balance" }
  | { action: "nextTab" }
  | { action: "prevTab" }
  | { action: "movePane"; direction: MoveDirection }
  | { action: "passKey" }
  | { action: "newDeck" }
  | { action: "overview" }
  | { action: "toggleSidebar" }
  | { action: "toggleInspector" }
  | { action: "menuBar" }
  | { action: "deckToWindow" }
  | { action: "focusWindow"; direction: MoveDirection }
  | { action: "sendDeck"; direction: MoveDirection }
  | { action: "sendToAgent" }
  | { action: "followUp" }
  | { action: "sendToMany" }
  | { action: "openPreferences" }
  | { action: "quietMode" };

export interface Chord {
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** True when this keydown is the chord — for a family, any key in it. */
export function matchesBinding(
  event: Chord,
  binding: Binding | null,
  family: ShortcutFamily = "single",
): boolean {
  if (!binding) return false;
  if (
    event.metaKey ||
    event.ctrlKey !== binding.ctrl ||
    event.shiftKey !== binding.shift ||
    event.altKey !== binding.alt
  ) {
    return false;
  }
  if (family === "digits") return deckIndexOf(event.code) !== null;
  if (family === "arrows") return event.code in MOVES;
  return event.code === binding.code;
}

/**
 * Which app action this keydown is, if any. Rename and the pane's menu are
 * handled separately because they only fire from a terminal: sidebar rows and
 * text fields answer the same keys for themselves.
 */
export function matchShortcut(
  event: Chord,
  bindings: Bindings = active,
): ShortcutMatch | null {
  for (const shortcut of SHORTCUTS) {
    if (shortcut.id === "rename" || shortcut.id === "paneMenu") continue;
    if (!matchesBinding(event, bindings[shortcut.id], shortcut.family)) continue;
    if (shortcut.family === "digits") {
      return { action: shortcut.id, index: deckIndexOf(event.code) ?? 0 } as ShortcutMatch;
    }
    if (shortcut.family === "arrows") {
      const direction = MOVES[event.code];
      if (!direction) continue;
      return { action: shortcut.id, direction } as ShortcutMatch;
    }
    return { action: shortcut.id } as ShortcutMatch;
  }
  return null;
}

// ---- Recording a new chord -------------------------------------------------

/** Keys that are only ever half a chord. */
export const MODIFIER_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "ShiftLeft",
  "ShiftRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
]);

export type Recorded =
  | { binding: Binding; warning: string | null }
  | { problem: string };

const TERMINAL_CHORDS: Record<string, string> = {
  KeyA: "moves to the start of the line",
  KeyC: "stops the running program",
  KeyD: "ends input",
  KeyK: "deletes to the end of the line",
  KeyL: "clears the screen",
  KeyR: "searches shell history",
  KeyU: "deletes to the start of the line",
  KeyV: "pastes",
  KeyZ: "suspends the running program",
};

/** Something worth knowing about a chord that is still allowed. */
export function bindingWarning(binding: Binding): string | null {
  if (binding.alt && binding.shift && !binding.ctrl) {
    return "Alt+Shift also switches the keyboard layout on Windows.";
  }
  if (binding.alt && !binding.ctrl && !binding.shift && binding.code === "F4") {
    return "Alt+F4 also closes the window.";
  }
  const job = TERMINAL_CHORDS[binding.code];
  if (binding.ctrl && !binding.shift && !binding.alt && job) {
    return `In a terminal, ${formatBinding(binding)} ${job}. Keel will take it first.`;
  }
  return null;
}

/** Turn a pressed chord into a binding for this kind of shortcut, or say why not. */
export function recordBinding(chord: Chord, family: ShortcutFamily): Recorded {
  if (chord.metaKey) {
    return { problem: "The Windows key belongs to Windows. Use Ctrl or Alt." };
  }
  const mods = { ctrl: chord.ctrlKey, shift: chord.shiftKey, alt: chord.altKey };
  const guarded = chord.ctrlKey || chord.altKey;

  if (family === "digits") {
    if (deckIndexOf(chord.code) === null) {
      return { problem: "Hold the modifiers and press any number from 1 to 9." };
    }
    if (!guarded) {
      return { problem: "Add Ctrl or Alt, or the numbers would be typed into terminals." };
    }
    const binding = bind("Digit1", mods);
    return { binding, warning: bindingWarning(binding) };
  }

  if (family === "arrows") {
    if (!(chord.code in MOVES)) {
      return { problem: "Hold the modifiers and press an arrow key." };
    }
    if (!guarded) {
      return { problem: "Add Ctrl or Alt, or the arrows would stop moving the cursor." };
    }
    const binding = bind("ArrowLeft", mods);
    return { binding, warning: bindingWarning(binding) };
  }

  if (chord.code === "Escape") {
    return { problem: "Esc closes menus and dialogs, so it can't be a shortcut." };
  }
  if (!guarded && !/^F\d{1,2}$/.test(chord.code)) {
    return {
      problem: `Add Ctrl or Alt. On its own, ${keyLabel(chord.code)} would be typed into terminals.`,
    };
  }
  const binding = bind(chord.code, mods);
  return { binding, warning: bindingWarning(binding) };
}

function codesOf(shortcut: Shortcut, binding: Binding): string[] {
  if (shortcut.family === "digits") return DIGIT_CODES;
  if (shortcut.family === "arrows") return ARROW_CODES;
  return [binding.code];
}

/** Other actions that already answer to (part of) this chord. */
export function conflictsWith(
  id: ShortcutId,
  binding: Binding,
  bindings: Bindings = active,
): ShortcutId[] {
  const self = shortcutById(id);
  const mine = new Set(codesOf(self, binding));
  return SHORTCUTS.filter((other) => {
    if (other.id === id) return false;
    const theirs = bindings[other.id];
    if (!theirs) return false;
    if (
      theirs.ctrl !== binding.ctrl ||
      theirs.shift !== binding.shift ||
      theirs.alt !== binding.alt
    ) {
      return false;
    }
    return codesOf(other, theirs).some((code) => mine.has(code));
  }).map((other) => other.id);
}

// ---- Focus -----------------------------------------------------------------

/**
 * True when the keydown landed in a real text field, so Ctrl+W should delete a
 * word instead of closing a pane. The xterm helper textarea is not a real text
 * field — that is the terminal, and we do want to steal from it.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    classList?: { contains: (name: string) => boolean };
    isContentEditable?: boolean;
    tagName?: string;
  };
  if (el.classList?.contains("xterm-helper-textarea")) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}
