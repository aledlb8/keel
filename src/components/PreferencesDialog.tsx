/**
 * Preferences: the things about Keel you live with all day, in one sheet.
 *
 * Five sections — how terminals look, how big the editor's text is, how
 * agents get your attention, what the window does while you are away, how
 * hard agents may lean on the computer — and, last, the other settings
 * dialogs, so none has to be hunted for in the menus.
 * Every change applies the moment you make it and is saved with the layout;
 * there is no Save button. A section that differs from its defaults offers
 * "Reset" beside its name.
 *
 * Built like the shortcuts sheet — the same header, rows grouped on a veil,
 * the same footer — out of the same primitives. Every control has a label,
 * is reachable from the keyboard and draws the one focus ring.
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArchiveRestore,
  ChevronRight,
  FolderCog,
  Keyboard,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  UsersRound,
  X,
  type LucideIcon,
} from "lucide-react";

import type { TitlebarActions } from "@/components/Titlebar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SwitchTrack } from "@/components/ui/switch";
import { playChime, type ChimeTone } from "@/lib/chime";
import { claudeHooksStatus, setClaudeHooks, type ClaudeHooksStatus } from "@/lib/claudeHooks";
import { familyInstalled, forgetFonts, installedChoices } from "@/lib/fontProbe";
import { prefersReducedMotion } from "@/lib/motion";
import { showBackups } from "@/lib/recovery";
import {
  DEFAULT_FONT,
  EDITOR_FONT_SIZE,
  FONT_SIZE,
  IDLE_OPACITY,
  LINE_HEIGHT,
  VOLUME_STEPS,
  defaultFaceLabel,
  editorFontSize,
  fontChoice,
  quietActive,
  resetSection,
  sectionChanged,
  volumeGain,
  type AgentPriority,
  type AlertSettings,
  type CursorStyle,
  type FontChoice,
  type LinkClick,
  type Settings,
  type SettingsPatch,
  type SettingsSection,
} from "@/lib/settings";
import { cn } from "@/lib/utils";
import { openLoad } from "@/state/load";
import {
  quietForAnHour,
  quietUntilLabel,
  quietUntilMorning,
  setQuiet,
  terminalLook,
} from "@/state/settings";
import { useKeel } from "@/state/store";

function change(patch: SettingsPatch) {
  useKeel.getState().changeSettings(patch);
}

const CURSORS: { value: CursorStyle; label: string }[] = [
  { value: "bar", label: "Bar" },
  { value: "block", label: "Block" },
  { value: "underline", label: "Underline" },
];

const LINK_CLICKS: { value: LinkClick; label: string }[] = [
  { value: "ctrl", label: /Mac OS X|Macintosh/i.test(navigator.userAgent) ? "Cmd+click" : "Ctrl+click" },
  { value: "click", label: "Click" },
];

/** Delays worth offering, in seconds. 30 is what Keel always did. */
const IDLE_DELAYS = [5, 10, 30, 60, 300];

function delayLabel(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

export function PreferencesDialog({
  open,
  onOpenChange,
  actions,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: TitlebarActions;
}) {
  const settings = useKeel((state) => state.settings);

  // Asked again each time the sheet opens, so a font installed meanwhile
  // shows. Kept while it closes, so its last frames do not change.
  const lastFonts = useRef<{ choices: FontChoice[]; defaultFace: string } | null>(null);
  const fonts = useMemo(() => {
    if (!open) return lastFonts.current;
    forgetFonts();
    lastFonts.current = {
      choices: installedChoices(),
      defaultFace: defaultFaceLabel(familyInstalled),
    };
    return lastFonts.current;
  }, [open]);

  /** Close the sheet, then open another dialog in its place. */
  const goTo = (next: () => void) => () => {
    onOpenChange(false);
    next();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="h-[min(720px,88vh)] max-w-[600px] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-[600px]"
      >
        <header className="flex items-start gap-3 px-5 pb-4 pt-5">
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-title font-semibold tracking-[-0.01em]">
              Preferences
            </DialogTitle>
            <DialogDescription className="mt-1 text-body leading-snug text-faint">
              Changes apply as you make them.
            </DialogDescription>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={() => onOpenChange(false)}
            className="k-icon-btn -mr-1.5 -mt-1 size-7"
          >
            <X className="size-4" />
          </button>
        </header>

        <div className="min-h-0 overflow-y-auto border-t border-line px-5 pb-5">
          <TerminalSection
            settings={settings}
            choices={fonts?.choices ?? []}
            defaultFace={fonts?.defaultFace ?? "JetBrains Mono"}
          />
          <EditorSection settings={settings} />
          <AlertsSection settings={settings} />
          <WindowSection settings={settings} />
          <PerformanceSection settings={settings} onShowLoad={goTo(openLoad)} open={open} />

          <section className="pt-4">
            <h3 className="px-1 pb-1.5 text-small font-medium text-faint">More settings</h3>
            <div className="flex flex-col gap-px rounded-window bg-veil p-1 shadow-[inset_0_1px_0_0_var(--keel-sheen)]">
              <LinkRow
                icon={Keyboard}
                label="Keyboard shortcuts"
                onClick={goTo(actions.showShortcuts)}
              />
              <LinkRow
                icon={UsersRound}
                label="Agents & profiles"
                onClick={goTo(actions.openCatalogue)}
              />
              <LinkRow icon={ShieldCheck} label="Private VPN" onClick={goTo(actions.openVpn)} />
              <LinkRow icon={Send} label="Telegram" onClick={goTo(actions.openTelegram)} />
              <LinkRow
                icon={FolderCog}
                label="Open the config folder"
                onClick={goTo(actions.openConfig)}
              />
              <LinkRow icon={ArchiveRestore} label="Restore a backup" onClick={goTo(showBackups)} />
            </div>
          </section>
        </div>

        <footer className="flex h-12 items-center gap-3 border-t border-line bg-veil px-5">
          <p className="text-small text-faint">
            Preferences are saved with your layout in keel.json.
          </p>
          <span className="flex-1" />
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

// ---- Sections --------------------------------------------------------------------

function TerminalSection({
  settings,
  choices,
  defaultFace,
}: {
  settings: Settings;
  choices: FontChoice[];
  defaultFace: string;
}) {
  const terminal = settings.terminal;
  const saved = fontChoice(terminal.fontFamily);
  const missing = saved && !choices.some((choice) => choice.id === saved.id) ? saved : null;

  return (
    <Section title="Terminal" section="terminal" settings={settings}>
      <FontPreview settings={settings} />
      <Row
        label="Font"
        hint={
          missing
            ? `${missing.label} isn't installed on this computer, so terminals use the default.`
            : "Only fonts this computer has are listed."
        }
        control={(labelId) => (
          <Select
            value={missing ? DEFAULT_FONT : terminal.fontFamily}
            onValueChange={(fontFamily) => change({ terminal: { fontFamily } })}
          >
            <SelectTrigger aria-labelledby={labelId} className="w-[200px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_FONT}>Default · {defaultFace}</SelectItem>
              {choices.map((choice) => (
                <SelectItem key={choice.id} value={choice.id}>
                  <span style={{ fontFamily: choice.families.map((family) => `"${family}"`).join(", ") }}>
                    {choice.label}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      />
      <Row
        label="Text size"
        // Plus and minus wherever the layout puts them (see `zoomStep`).
        hint={`Ctrl+plus and Ctrl+minus change it from anywhere; Ctrl+0 goes back to ${FONT_SIZE.default}.`}
        control={(labelId) => (
          <Stepper
            labelId={labelId}
            value={terminal.fontSize}
            min={FONT_SIZE.min}
            max={FONT_SIZE.max}
            step={1}
            format={(value) => `${value} px`}
            onChange={(fontSize) => change({ terminal: { fontSize } })}
          />
        )}
      />
      <Row
        label="Line height"
        hint="Above 1, the boxes and bars agents draw show gaps between lines."
        control={(labelId) => (
          <Stepper
            labelId={labelId}
            value={terminal.lineHeight}
            min={LINE_HEIGHT.min}
            max={LINE_HEIGHT.max}
            step={LINE_HEIGHT.step}
            format={(value) => value.toFixed(2)}
            onChange={(lineHeight) => change({ terminal: { lineHeight } })}
          />
        )}
      />
      <Row
        label="Cursor"
        control={(labelId) => (
          <Choice
            labelId={labelId}
            value={terminal.cursorStyle}
            options={CURSORS}
            onChange={(cursorStyle) => change({ terminal: { cursorStyle } })}
          />
        )}
      />
      <Row
        label="Blinking cursor"
        hint={
          prefersReducedMotion()
            ? "Holds still while Windows is set to show fewer animations."
            : undefined
        }
        control={(labelId) => (
          <Toggle
            labelId={labelId}
            checked={terminal.cursorBlink}
            onChange={(cursorBlink) => change({ terminal: { cursorBlink } })}
          />
        )}
      />
      <Row
        label="Open links and paths with"
        hint="A click that ends a text selection never opens anything."
        control={(labelId) => (
          <Choice
            labelId={labelId}
            value={terminal.linkClick}
            options={LINK_CLICKS}
            onChange={(linkClick) => change({ terminal: { linkClick } })}
          />
        )}
      />
    </Section>
  );
}

function EditorSection({ settings }: { settings: Settings }) {
  const own = settings.editor.fontSize;
  const following = own === null;
  const size = editorFontSize(settings);
  return (
    <Section title="Editor" section="editor" settings={settings}>
      <Row
        label="Follow the terminal's text size"
        hint={
          following
            ? `${size} px, two smaller than the terminal, so the zoom keys change both.`
            : "The editor keeps a size of its own."
        }
        control={(labelId) => (
          <Toggle
            labelId={labelId}
            checked={following}
            onChange={(follow) => change({ editor: { fontSize: follow ? null : size } })}
          />
        )}
      />
      {following ? null : (
        <Row
          label="Text size"
          control={(labelId) => (
            <Stepper
              labelId={labelId}
              value={size}
              min={EDITOR_FONT_SIZE.min}
              max={EDITOR_FONT_SIZE.max}
              step={1}
              format={(value) => `${value} px`}
              onChange={(fontSize) => change({ editor: { fontSize } })}
            />
          )}
        />
      )}
    </Section>
  );
}

type SoundKey = "doneSound" | "waitingSound" | "failedSound";

const SOUNDS: { tone: ChimeTone; key: SoundKey; label: string; play: string; hint?: string }[] = [
  {
    tone: "done",
    key: "doneSound",
    label: "Sound when an agent finishes",
    play: "Play the finished sound",
    hint: "Also when an agent's process exits.",
  },
  {
    tone: "waiting",
    key: "waitingSound",
    label: "Sound when an agent needs input",
    play: "Play the needs-input sound",
  },
  {
    tone: "failed",
    key: "failedSound",
    label: "Sound when an agent stops on an error",
    play: "Play the error sound",
  },
];

function soundPatch(key: SoundKey, on: boolean): Partial<AlertSettings> {
  const patch: Partial<AlertSettings> = {};
  patch[key] = on;
  return patch;
}

function AlertsSection({ settings }: { settings: Settings }) {
  const alerts = settings.alerts;
  const quiet = quietActive(alerts, Date.now());
  const until = quiet ? quietUntilLabel(alerts.quietUntil) : "";

  return (
    <Section title="Alerts" section="alerts" settings={settings}>
      <Row
        label="Quiet mode"
        hint={
          quiet
            ? `On ${until || "until you turn it off"}. Status marks, the island and F8 still work.`
            : "No sounds or desktop notifications from agents. Status marks, the island and F8 still work."
        }
        below={
          quiet ? null : (
            <span className="flex items-center gap-1">
              <span className="pr-1 text-small text-faint">Or just</span>
              <Button size="xs" variant="ghost" className="text-dim" onClick={quietForAnHour}>
                for an hour
              </Button>
              <Button size="xs" variant="ghost" className="text-dim" onClick={quietUntilMorning}>
                until morning
              </Button>
            </span>
          )
        }
        control={(labelId) => (
          <Toggle labelId={labelId} checked={quiet} onChange={(on) => setQuiet(on)} />
        )}
      />
      {SOUNDS.map((sound) => (
        <Row
          key={sound.tone}
          label={sound.label}
          hint={sound.hint}
          control={(labelId) => (
            <span className="flex items-center gap-2">
              <Button
                size="xs"
                variant="ghost"
                className="text-dim"
                aria-label={sound.play}
                title={sound.play}
                onClick={() => playChime(sound.tone, volumeGain(alerts.volume))}
              >
                <Play className="size-3" />
                Play
              </Button>
              <Toggle
                labelId={labelId}
                checked={alerts[sound.key]}
                onChange={(on) => change({ alerts: soundPatch(sound.key, on) })}
              />
            </span>
          )}
        />
      ))}
      <Row
        label="Volume"
        control={(labelId) => (
          <Choice
            labelId={labelId}
            value={alerts.volume}
            options={VOLUME_STEPS.map((step) => ({ value: step.value, label: step.label }))}
            onChange={(volume) => {
              change({ alerts: { volume } });
              // So you hear what you chose.
              playChime("done", volumeGain(volume));
            }}
          />
        )}
      />
      <p className="px-3 pb-2 pt-1 text-small leading-snug text-faint">
        One terminal&apos;s desktop notifications can be muted from its menu; its sounds still play.
      </p>
    </Section>
  );
}

function WindowSection({ settings }: { settings: Settings }) {
  const win = settings.window;
  const delays = IDLE_DELAYS.includes(win.idleDelay)
    ? IDLE_DELAYS
    : [...IDLE_DELAYS, win.idleDelay].sort((a, b) => a - b);
  return (
    <Section title="Window" section="window" settings={settings}>
      <Row
        label="Fade while in the background"
        hint="Lets the desktop show through while you work in another window."
        control={(labelId) => (
          <Toggle
            labelId={labelId}
            checked={win.idleFade}
            onChange={(idleFade) => change({ window: { idleFade } })}
          />
        )}
      />
      <Row
        label="Fade after"
        disabled={!win.idleFade}
        control={(labelId) => (
          <Choice
            labelId={labelId}
            disabled={!win.idleFade}
            value={win.idleDelay}
            options={delays.map((seconds) => ({ value: seconds, label: delayLabel(seconds) }))}
            onChange={(idleDelay) => change({ window: { idleDelay } })}
          />
        )}
      />
      <Row
        label="Fade to"
        hint="How much of the window stays. Below half, agents stop being readable."
        disabled={!win.idleFade}
        control={(labelId) => (
          <Stepper
            labelId={labelId}
            disabled={!win.idleFade}
            value={win.idleOpacity}
            min={IDLE_OPACITY.min}
            max={IDLE_OPACITY.max}
            step={IDLE_OPACITY.step}
            format={(value) => `${Math.round(value * 100)}%`}
            onChange={(idleOpacity) => change({ window: { idleOpacity } })}
          />
        )}
      />
    </Section>
  );
}

const PRIORITIES: { value: AgentPriority; label: string; hint: string }[] = [
  {
    value: "background",
    label: "In the background",
    hint: "When the computer is busy, your other programs go first. The agent you're typing into keeps normal priority.",
  },
  {
    value: "always",
    label: "Always",
    hint: "When the computer is busy, your other programs go first, even before the agent you're typing into.",
  },
  {
    value: "never",
    label: "Never",
    hint: "Agents compete with your other programs on equal terms.",
  },
];

const ON_WINDOWS = /Windows/i.test(navigator.userAgent);

function PerformanceSection({
  settings,
  onShowLoad,
  open,
}: {
  settings: Settings;
  onShowLoad: () => void;
  open: boolean;
}) {
  const performance = settings.performance;
  const priority = PRIORITIES.find((option) => option.value === performance.agentPriority);
  return (
    <Section title="Performance" section="performance" settings={settings}>
      <Row
        label="Run agents at lower priority"
        hint={`${priority?.hint ?? ""}${ON_WINDOWS ? "" : " Only on Windows for now."}`}
        below={
          <Button size="xs" variant="ghost" className="text-dim" onClick={onShowLoad}>
            See what each terminal is using
          </Button>
        }
        control={(labelId) => (
          <Choice
            labelId={labelId}
            value={performance.agentPriority}
            options={PRIORITIES}
            onChange={(agentPriority) => change({ performance: { agentPriority } })}
          />
        )}
      />
      <Row
        label="Take a checkpoint of each agent turn"
        hint="A few git commands as each turn starts and ends, so Agent turns can show what it changed and take it back. Turn off on a strained computer."
        control={(labelId) => (
          <Toggle
            labelId={labelId}
            checked={performance.turnCheckpoints}
            onChange={(turnCheckpoints) => change({ performance: { turnCheckpoints } })}
          />
        )}
      />
      <ClaudeHooksRow open={open} />
    </Section>
  );
}

/**
 * Claude Code posting its events itself, instead of a helper per tool call.
 * Not in keel.json, and not reset with the section: the switch rewrites
 * Claude Code's own settings, so the backend keeps it.
 */
function ClaudeHooksRow({ open }: { open: boolean }) {
  const [claude, setClaude] = useState<ClaudeHooksStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // Asked each time the sheet opens: Claude Code may have been updated.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setFailure(null);
    void claudeHooksStatus()
      .then((status) => {
        if (alive) setClaude(status);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open]);

  const switchClaude = (enabled: boolean) => {
    setBusy(true);
    setFailure(null);
    void setClaudeHooks(enabled)
      .then(setClaude)
      .catch((error: unknown) => setFailure(String(error)))
      .finally(() => setBusy(false));
  };

  const enabled = claude?.enabled ?? false;
  const problem = failure ?? claude?.problem ?? null;
  // It can always be turned off; on only where nothing stands in the way.
  const locked = busy || claude === null || (!enabled && problem !== null);
  return (
    <Row
      label="Hear from Claude Code without starting a process"
      hint={
        "Claude Code sends each event straight to Keel, instead of Keel starting a small " +
        "program for every tool call. This changes your Claude Code settings and needs Claude Code " +
        `${claude?.minVersion ?? "2.1.63"} or later. If Keel closes unexpectedly, Claude Code ` +
        "outside Keel shows a hook error, and can wait up to a second, on each step until Keel " +
        "starts again."
      }
      below={problem ? <p className="ml-2 text-small leading-snug text-dim">{problem}</p> : null}
      disabled={locked && !enabled}
      control={(labelId) => (
        <Toggle labelId={labelId} checked={enabled} disabled={locked} onChange={switchClaude} />
      )}
    />
  );
}

// ---- Pieces ------------------------------------------------------------------------

function Section({
  title,
  section,
  settings,
  children,
}: {
  title: string;
  section: SettingsSection;
  settings: Settings;
  children: ReactNode;
}) {
  const changed = sectionChanged(settings, section);
  return (
    <section className="pt-4" aria-label={title}>
      <div className="flex h-7 items-center gap-2 px-1 pb-1.5">
        <h3 className="flex-1 text-small font-medium text-faint">{title}</h3>
        {changed ? (
          <Button
            size="xs"
            variant="ghost"
            className="-mr-1 gap-1 text-dim"
            aria-label={`Reset ${title.toLowerCase()} preferences to their defaults`}
            onClick={() => change(resetSection(section))}
          >
            <RotateCcw className="size-3" />
            Reset to defaults
          </Button>
        ) : null}
      </div>
      <div className="flex flex-col gap-px rounded-window bg-veil p-1 shadow-[inset_0_1px_0_0_var(--keel-sheen)]">
        {children}
      </div>
    </section>
  );
}

/** One setting: its name and a line about it on the left, its control on the right. */
function Row({
  label,
  hint,
  below,
  disabled,
  control,
}: {
  label: string;
  hint?: string | undefined;
  /** A second line of controls under the hint. */
  below?: ReactNode;
  disabled?: boolean | undefined;
  control: (labelId: string) => ReactNode;
}) {
  const labelId = useId();
  return (
    <div className="flex min-h-11 items-center gap-3 rounded-control py-1.5 pl-3 pr-1.5">
      {/* The control dims itself when disabled; this dims what it is called. */}
      <div className={cn("min-w-0 flex-1", disabled && "opacity-60")}>
        <p id={labelId} className="text-row text-foreground">
          {label}
        </p>
        {hint ? <p className="mt-0.5 text-small leading-snug text-faint">{hint}</p> : null}
        {below ? <div className="mt-1 -ml-2">{below}</div> : null}
      </div>
      <span className="flex shrink-0 items-center">{control(labelId)}</span>
    </div>
  );
}

function Toggle({
  labelId,
  checked,
  onChange,
  disabled,
}: {
  labelId: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="flex shrink-0 rounded-full disabled:opacity-40"
    >
      <SwitchTrack checked={checked} />
    </button>
  );
}

/** A number with a step down and a step up. Arrow keys work on either button. */
function Stepper({
  labelId,
  value,
  min,
  max,
  step,
  format,
  onChange,
  disabled,
}: {
  labelId: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
  disabled?: boolean | undefined;
}) {
  const go = (direction: -1 | 1) => {
    const next = Math.round((value + direction * step) * 100) / 100;
    if (next >= min - 1e-9 && next <= max + 1e-9) onChange(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowUp" || event.key === "ArrowRight") {
      event.preventDefault();
      go(1);
    } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
      event.preventDefault();
      go(-1);
    }
  };
  return (
    <span role="group" aria-labelledby={labelId} className="k-seg" onKeyDown={onKeyDown}>
      <button
        type="button"
        aria-label="Less"
        disabled={disabled || value <= min}
        onClick={() => go(-1)}
        className="k-seg-btn h-[24px] w-7 px-0 disabled:opacity-40"
      >
        <Minus className="size-3.5" />
      </button>
      <output
        aria-live="polite"
        className="min-w-[52px] text-center text-body tabular-nums text-foreground"
      >
        {format(value)}
      </output>
      <button
        type="button"
        aria-label="More"
        disabled={disabled || value >= max}
        onClick={() => go(1)}
        className="k-seg-btn h-[24px] w-7 px-0 disabled:opacity-40"
      >
        <Plus className="size-3.5" />
      </button>
    </span>
  );
}

/** One of a few choices, as a segmented track. Arrow keys move the choice. */
function Choice<T extends string | number>({
  labelId,
  value,
  options,
  onChange,
  disabled,
}: {
  labelId: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean | undefined;
}) {
  const index = options.findIndex((option) => option.value === value);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const delta =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (!delta) return;
    event.preventDefault();
    const next = options[(Math.max(index, 0) + delta + options.length) % options.length];
    if (!next) return;
    onChange(next.value);
    const group = event.currentTarget;
    requestAnimationFrame(() =>
      group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus(),
    );
  };
  return (
    <span role="radiogroup" aria-labelledby={labelId} className="k-seg" onKeyDown={onKeyDown}>
      {options.map((option, at) => {
        const checked = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={checked}
            data-active={checked}
            disabled={disabled}
            // One stop in the tab order; the arrows move within it.
            tabIndex={checked || (index < 0 && at === 0) ? 0 : -1}
            onClick={() => onChange(option.value)}
            className="k-seg-btn h-[24px] whitespace-nowrap px-2 text-small disabled:opacity-40"
          >
            {option.label}
          </button>
        );
      })}
    </span>
  );
}

/**
 * A couple of lines as a terminal would draw them: the chosen font, size and
 * line height, box-drawing that should join, a Nerd Font icon, the cursor.
 */
function FontPreview({ settings }: { settings: Settings }) {
  const look = terminalLook(settings);
  // A terminal's line is the font's own height times the line height, not
  // CSS's `line-height` of the size, so the gaps show here as they would there.
  const line = useMemo(() => {
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return Math.round(look.fontSize * 1.2 * look.lineHeight);
    context.font = `${look.fontSize}px ${look.fontFamily}`;
    const metrics = context.measureText("W");
    const height = metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
    const natural = Number.isFinite(height) && height > 0 ? height : look.fontSize * 1.2;
    return Math.round(natural * look.lineHeight);
  }, [look.fontFamily, look.fontSize, look.lineHeight]);

  const cursor =
    look.cursorStyle === "block"
      ? "h-full w-[0.6em] bg-[color:var(--keel-term-cursor)] opacity-80"
      : look.cursorStyle === "underline"
        ? "mt-auto h-[2px] w-[0.6em] bg-[color:var(--keel-term-cursor)]"
        : "h-full w-[2px] bg-[color:var(--keel-term-cursor)]";

  return (
    <div
      aria-hidden
      className="mb-1 overflow-hidden rounded-control bg-[color:var(--keel-term-solid)] px-3 py-2.5 text-[color:var(--keel-term-fg)] shadow-[inset_0_0_0_1px_var(--keel-term-border)]"
      style={{ fontFamily: look.fontFamily, fontSize: look.fontSize, lineHeight: `${line}px` }}
    >
      {/* Plain ASCII inside the box, so its right edge lines up whichever
          font is drawing; the icon and the prompt sit on the open last line. */}
      <div className="whitespace-pre">{"╭──────────────────────╮"}</div>
      <div className="whitespace-pre">
        {"│ "}
        <span className="text-[color:var(--keel-ansi-green)]">All tests passed</span>
        {"     │"}
      </div>
      <div className="whitespace-pre">{"╰──────────────────────╯"}</div>
      <div className="flex whitespace-pre">
        <span className="text-[color:var(--keel-ansi-magenta)]">{" main"}</span>
        {" ❯ "}
        <span className="flex" style={{ height: line }}>
          <span className={cn("self-stretch", cursor, look.cursorBlink && "k-caret")} />
        </span>
      </div>
    </div>
  );
}

function LinkRow({
  icon: Icon,
  label,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group/link flex min-h-10 items-center gap-3 rounded-control pl-3 pr-2 text-left text-row text-foreground transition-colors hover:bg-veil"
    >
      <Icon className="size-4 shrink-0 text-faint group-hover/link:text-dim" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <ChevronRight className="size-3.5 shrink-0 text-faint" />
    </button>
  );
}
