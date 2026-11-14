/**
 * Preferences: the handful of things about Keel you live with all day — the
 * terminal's type, how agents get your attention, what the window does while
 * you are away.
 *
 * **Defaults live here; your changes do not.** Like the keybindings, only what
 * differs from a default is written to keel.json (`settingsToSave`), and
 * `resolveSettings` folds what was saved back over the defaults. A default
 * improved in a later release therefore still reaches every setting you never
 * touched. Reading is forgiving on purpose: a file from an older build has no
 * `settings` at all, a hand-edited one may hold anything, and one from a newer
 * build may name keys this one has never heard of. Unknown keys are dropped,
 * numbers are clamped and snapped to the steps the controls offer, and
 * anything unreadable falls back to its default — never an error.
 *
 * Every default is what Keel did before there were preferences, so an owner
 * who never opens the dialog sees no change at all — with one exception,
 * agents running at a lower priority, explained at its default.
 *
 * Pure: nothing here touches the DOM or the store. Applying settings lives in
 * `state/settings.ts`; the dialog is `components/PreferencesDialog.tsx`.
 */

export type CursorStyle = "bar" | "block" | "underline";

/** What opens a link or a path in a terminal: Ctrl+click, or any click. */
export type LinkClick = "ctrl" | "click";

/**
 * When agents run at Below normal priority: in every pane but the one you are
 * typing into, in every pane, or never. See `src-tauri/src/priority.rs`.
 */
export type AgentPriority = "background" | "always" | "never";

/** The three tones agents make (see `chime.ts`). A process exiting sounds as "done". */
export type SoundEvent = "done" | "waiting" | "failed";

export interface TerminalSettings {
  /** In CSS pixels. */
  fontSize: number;
  /** `DEFAULT_FONT`, or the id of one of `FONT_CHOICES`. */
  fontFamily: string;
  lineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  linkClick: LinkClick;
}

export interface EditorSettings {
  /** In CSS pixels, or `null` to follow the terminal (see `editorFontSize`). */
  fontSize: number | null;
}

export interface AlertSettings {
  /** No sounds and no desktop notifications for agent events. */
  quiet: boolean;
  /** When quiet mode ends by itself, in epoch ms; `null` lasts until turned off. */
  quietUntil: number | null;
  doneSound: boolean;
  waitingSound: boolean;
  failedSound: boolean;
  /** 1 to 4; see `VOLUME_STEPS`. */
  volume: number;
}

export interface WindowSettings {
  /** Fade the window while it is in the background. */
  idleFade: boolean;
  /** Seconds in the background before it fades. */
  idleDelay: number;
  /** How opaque it fades to, 0 to 1. */
  idleOpacity: number;
}

export interface PerformanceSettings {
  agentPriority: AgentPriority;
  /**
   * A checkpoint of the work tree as each agent turn starts and ends — a few
   * git commands each time (`state/turns.ts`). Off, no turns are recorded.
   */
  turnCheckpoints: boolean;
}

export interface Settings {
  terminal: TerminalSettings;
  editor: EditorSettings;
  alerts: AlertSettings;
  window: WindowSettings;
  performance: PerformanceSettings;
}

export type SettingsSection = keyof Settings;

/**
 * Some settings, from any sections. It is what a change is made of (the one
 * store action takes one) and what keel.json holds: only what differs.
 */
export type SettingsPatch = { [S in SettingsSection]?: Partial<Settings[S]> | undefined };

export const SETTINGS_SECTIONS: SettingsSection[] = [
  "terminal",
  "editor",
  "alerts",
  "window",
  "performance",
];

// ---- Ranges ----------------------------------------------------------------

/**
 * 15px is 11.25pt, Alacritty's default, so a pane matches that terminal. Ten
 * to 24 covers a laptop from across the room to a 4K panel up close.
 */
export const FONT_SIZE = { min: 10, max: 24, default: 15 } as const;

/**
 * Exactly 1 by default. Agent TUIs draw their boxes and bars out of
 * line-drawing glyphs, and any extra leading shows up as a gap through every
 * one of them — the dialog says so beside the control.
 */
export const LINE_HEIGHT = { min: 1, max: 1.4, step: 0.05, default: 1 } as const;

/**
 * The editor's own size when it does not follow the terminal. Following, it
 * stays this far below the terminal: 13 beside the terminal's 15, as before
 * there were preferences, and zooming the terminal zooms the editor with it.
 */
export const EDITOR_FONT_SIZE = { min: 10, max: 24, followOffset: -2 } as const;

/** The fade waits this long, in seconds: long enough that a glance away never flickers it. */
export const IDLE_DELAY = { min: 5, max: 600, default: 30 } as const;

/**
 * How far the window fades. Below half, an agent left running behind another
 * window stops being readable, which is the point of leaving it there.
 */
export const IDLE_OPACITY = { min: 0.5, max: 0.95, step: 0.05, default: 0.8 } as const;

/** The volume steps, quietest first. Step 2 is the level Keel always played at. */
export const VOLUME_STEPS = [
  { value: 1, label: "Soft", gain: 0.5 },
  { value: 2, label: "Normal", gain: 1 },
  { value: 3, label: "Loud", gain: 1.6 },
  { value: 4, label: "Louder", gain: 2.4 },
] as const;

const CURSOR_STYLES: readonly CursorStyle[] = ["bar", "block", "underline"];
const LINK_CLICKS: readonly LinkClick[] = ["ctrl", "click"];
const AGENT_PRIORITIES: readonly AgentPriority[] = ["background", "always", "never"];

// ---- Fonts -----------------------------------------------------------------

/** The terminal font Keel ships with: `--keel-font-term` in `index.css`. */
export const DEFAULT_FONT = "default";

export interface FontChoice {
  id: string;
  label: string;
  /**
   * Family names to try, in order. A Nerd Font build comes first where one
   * exists, so a machine that has it gets the icons from the same face.
   */
  families: readonly string[];
  /** Ships with Keel, so it is there whether or not the system has it. */
  bundled?: boolean | undefined;
}

/**
 * The monospace families worth offering, and only these: the dialog lists the
 * ones this machine actually has (`fontProbe.ts`). Never a free-text CSS value
 * — a typo there would silently fall back and look like the setting broke.
 */
export const FONT_CHOICES: readonly FontChoice[] = [
  { id: "cascadia-code", label: "Cascadia Code", families: ["Cascadia Code NF", "CaskaydiaCove Nerd Font", "Cascadia Code"] },
  { id: "cascadia-mono", label: "Cascadia Mono", families: ["Cascadia Mono NF", "CaskaydiaMono Nerd Font", "Cascadia Mono"] },
  {
    id: "jetbrains-mono",
    label: "JetBrains Mono",
    families: ["JetBrainsMono Nerd Font", "JetBrains Mono", "JetBrains Mono Variable"],
    bundled: true,
  },
  { id: "fira-code", label: "Fira Code", families: ["FiraCode Nerd Font", "Fira Code"] },
  { id: "hack", label: "Hack", families: ["Hack Nerd Font", "Hack Nerd Font Mono", "Hack"] },
  { id: "source-code-pro", label: "Source Code Pro", families: ["SauceCodePro Nerd Font", "Source Code Pro"] },
  { id: "iosevka", label: "Iosevka", families: ["Iosevka Nerd Font", "Iosevka Term", "Iosevka"] },
  { id: "consolas", label: "Consolas", families: ["Consolas"] },
];

export function fontChoice(id: string): FontChoice | null {
  return FONT_CHOICES.find((choice) => choice.id === id) ?? null;
}

function quoteFamily(family: string): string {
  return `"${family.replace(/["\\]/g, "")}"`;
}

/**
 * The CSS font stack for a choice. The chosen faces go first and the default
 * stack follows them whole, which is what keeps Nerd Font icons working: the
 * browser falls back glyph by glyph, so an icon the chosen face lacks is
 * drawn from the first Nerd Font further down that has it. Unknown ids get
 * the default stack, as if nothing had been chosen.
 */
export function fontStack(id: string, defaultStack: string): string {
  const choice = fontChoice(id);
  if (!choice) return defaultStack;
  const chosen = choice.families.map(quoteFamily).join(", ");
  return defaultStack ? `${chosen}, ${defaultStack}` : `${chosen}, monospace`;
}

/**
 * The face the default stack lands on, for the dialog to name: Hack where it
 * is installed (the Alacritty setup's face), else the bundled JetBrains Mono.
 */
export function defaultFaceLabel(installed: (family: string) => boolean): string {
  if (["Hack Nerd Font", "Hack Nerd Font Mono", "Hack"].some(installed)) return "Hack";
  return "JetBrains Mono";
}

// ---- Defaults --------------------------------------------------------------

export const DEFAULT_SETTINGS: Settings = {
  terminal: {
    fontSize: FONT_SIZE.default,
    fontFamily: DEFAULT_FONT,
    lineHeight: LINE_HEIGHT.default,
    cursorStyle: "bar",
    cursorBlink: true,
    linkClick: "ctrl",
  },
  editor: { fontSize: null },
  alerts: {
    quiet: false,
    quietUntil: null,
    doneSound: true,
    waitingSound: true,
    failedSound: true,
    volume: 2,
  },
  window: {
    idleFade: true,
    idleDelay: IDLE_DELAY.default,
    idleOpacity: IDLE_OPACITY.default,
  },
  performance: {
    // The one default that is not what Keel did before: many agents slowed
    // the owner's whole computer, and running them below your own programs
    // costs nothing while the processor has time to spare.
    agentPriority: "background",
    turnCheckpoints: true,
  },
};

// ---- Reading ---------------------------------------------------------------

function objectOf(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** Two decimals, so 1.1 stays 1.1 rather than 1.1000000000000003. */
function tidy(value: number): number {
  return Math.round(value * 100) / 100;
}

function numberIn(
  raw: unknown,
  range: { min: number; max: number },
  fallback: number,
  step = 1,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  const snapped = range.min + Math.round((raw - range.min) / step) * step;
  return tidy(Math.min(range.max, Math.max(range.min, snapped)));
}

function oneOf<T extends string>(raw: unknown, values: readonly T[], fallback: T): T {
  return typeof raw === "string" && (values as readonly string[]).includes(raw)
    ? (raw as T)
    : fallback;
}

function flag(raw: unknown, fallback: boolean): boolean {
  return typeof raw === "boolean" ? raw : fallback;
}

function readTerminal(raw: unknown): TerminalSettings {
  const saved = objectOf(raw);
  const defaults = DEFAULT_SETTINGS.terminal;
  return {
    fontSize: numberIn(saved.fontSize, FONT_SIZE, defaults.fontSize),
    fontFamily:
      typeof saved.fontFamily === "string" && fontChoice(saved.fontFamily)
        ? saved.fontFamily
        : DEFAULT_FONT,
    lineHeight: numberIn(saved.lineHeight, LINE_HEIGHT, defaults.lineHeight, LINE_HEIGHT.step),
    cursorStyle: oneOf(saved.cursorStyle, CURSOR_STYLES, defaults.cursorStyle),
    cursorBlink: flag(saved.cursorBlink, defaults.cursorBlink),
    linkClick: oneOf(saved.linkClick, LINK_CLICKS, defaults.linkClick),
  };
}

function readEditor(raw: unknown): EditorSettings {
  const saved = objectOf(raw);
  return {
    fontSize:
      typeof saved.fontSize === "number" && Number.isFinite(saved.fontSize)
        ? numberIn(saved.fontSize, EDITOR_FONT_SIZE, FONT_SIZE.default)
        : null,
  };
}

function readAlerts(raw: unknown): AlertSettings {
  const saved = objectOf(raw);
  const defaults = DEFAULT_SETTINGS.alerts;
  const quiet = flag(saved.quiet, defaults.quiet);
  const until = saved.quietUntil;
  return {
    quiet,
    // An end time only means something while quiet is on.
    quietUntil:
      quiet && typeof until === "number" && Number.isFinite(until) && until > 0
        ? Math.round(until)
        : null,
    doneSound: flag(saved.doneSound, defaults.doneSound),
    waitingSound: flag(saved.waitingSound, defaults.waitingSound),
    failedSound: flag(saved.failedSound, defaults.failedSound),
    volume: numberIn(saved.volume, { min: 1, max: VOLUME_STEPS.length }, defaults.volume),
  };
}

function readWindow(raw: unknown): WindowSettings {
  const saved = objectOf(raw);
  const defaults = DEFAULT_SETTINGS.window;
  return {
    idleFade: flag(saved.idleFade, defaults.idleFade),
    idleDelay: numberIn(saved.idleDelay, IDLE_DELAY, defaults.idleDelay),
    idleOpacity: numberIn(saved.idleOpacity, IDLE_OPACITY, defaults.idleOpacity, IDLE_OPACITY.step),
  };
}

function readPerformance(raw: unknown): PerformanceSettings {
  const saved = objectOf(raw);
  const defaults = DEFAULT_SETTINGS.performance;
  return {
    agentPriority: oneOf(saved.agentPriority, AGENT_PRIORITIES, defaults.agentPriority),
    turnCheckpoints: flag(saved.turnCheckpoints, defaults.turnCheckpoints),
  };
}

/**
 * Settings as read from keel.json (or anywhere else): the defaults, with every
 * readable saved value folded over them. Never throws.
 */
export function resolveSettings(saved: unknown): Settings {
  const raw = objectOf(saved);
  return {
    terminal: readTerminal(raw.terminal),
    editor: readEditor(raw.editor),
    alerts: readAlerts(raw.alerts),
    window: readWindow(raw.window),
    performance: readPerformance(raw.performance),
  };
}

function sameSection(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return Object.keys(left).every((key) => left[key] === right[key]);
}

/**
 * `current` with `patch` folded over it and read back through the same rules
 * as a file, so a change can never store something a file could not. Returns
 * `current` itself when nothing actually changed.
 */
export function mergeSettings(current: Settings, patch: unknown): Settings {
  const changes = objectOf(patch);
  const merged: Record<string, unknown> = {};
  for (const section of SETTINGS_SECTIONS) {
    merged[section] = { ...current[section], ...objectOf(changes[section]) };
  }
  const next = resolveSettings(merged);
  return SETTINGS_SECTIONS.every((section) => sameSection(next[section], current[section]))
    ? current
    : next;
}

/** What keel.json gets: only what differs from the defaults, or nothing at all. */
export function settingsToSave(settings: Settings): SettingsPatch | undefined {
  const saved: Record<string, Record<string, unknown>> = {};
  for (const section of SETTINGS_SECTIONS) {
    const values = settings[section] as unknown as Record<string, unknown>;
    const defaults = DEFAULT_SETTINGS[section] as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(values)) {
      if (value === defaults[key]) continue;
      (saved[section] ??= {})[key] = value;
    }
  }
  return Object.keys(saved).length > 0 ? (saved as SettingsPatch) : undefined;
}

/** The patch that puts one section back to its defaults. */
export function resetSection(section: SettingsSection): SettingsPatch {
  return { [section]: { ...DEFAULT_SETTINGS[section] } } as SettingsPatch;
}

/** True when a section differs from its defaults, so "Reset" has something to do. */
export function sectionChanged(settings: Settings, section: SettingsSection): boolean {
  return !sameSection(settings[section], DEFAULT_SETTINGS[section]);
}

// ---- Derived values ----------------------------------------------------------

/**
 * The terminal size after one press of a zoom key: a step up or down, or back
 * to the default for 0. Stops at the ends of the range rather than wrapping.
 */
export function zoomFontSize(size: number, step: -1 | 0 | 1): number {
  if (step === 0) return FONT_SIZE.default;
  return Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, Math.round(size) + step));
}

/** The editor's size: its own, or the terminal's less the usual two pixels. */
export function editorFontSize(settings: Settings): number {
  if (settings.editor.fontSize !== null) return settings.editor.fontSize;
  const followed = settings.terminal.fontSize + EDITOR_FONT_SIZE.followOffset;
  return Math.min(EDITOR_FONT_SIZE.max, Math.max(EDITOR_FONT_SIZE.min, followed));
}

/** Whether quiet mode is on at `now` — false once its end time has passed. */
export function quietActive(alerts: AlertSettings, now: number): boolean {
  return alerts.quiet && (alerts.quietUntil === null || now < alerts.quietUntil);
}

/** Whether a tone is switched on. */
export function soundOn(alerts: AlertSettings, tone: SoundEvent): boolean {
  if (tone === "done") return alerts.doneSound;
  if (tone === "waiting") return alerts.waitingSound;
  return alerts.failedSound;
}

/** The loudness multiplier for a volume step. */
export function volumeGain(volume: number): number {
  return VOLUME_STEPS.find((step) => step.value === volume)?.gain ?? 1;
}

/** The hour "until morning" means, local time. */
export const MORNING_HOUR = 8;

/**
 * The next 8:00, local time, that is still ahead: tomorrow's, unless it is
 * past midnight already, when it is this morning's.
 */
export function nextMorning(now: number): number {
  const at = new Date(now);
  at.setHours(MORNING_HOUR, 0, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** The cursor xterm draws: blinking only when asked for and motion is not reduced. */
export function cursorBlinks(terminal: TerminalSettings, reducedMotion: boolean): boolean {
  return terminal.cursorBlink && !reducedMotion;
}
