import { useId, type CSSProperties } from "react";

import { AGENT_LOGOS } from "./agentLogos";

export type AgentId =
  | "claude"
  | "codex"
  | "gemini"
  | "opencode"
  | "grok"
  | "cursor-agent"
  | "aider"
  | "crush"
  | "goose"
  | "pi"
  | "shell";

export interface AgentInfo {
  id: AgentId;
  name: string;
  accent: string;
  /** Spinner frames shown while the agent is mid-turn. */
  spinner: string[];
  /** Bullet in front of a tool call. */
  bullet: string;
}

/** The built-in catalogue, with the accents the app ships. */
export const AGENTS: Record<AgentId, AgentInfo> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    accent: "#d97757",
    spinner: ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"],
    bullet: "●",
  },
  codex: {
    id: "codex",
    name: "Codex",
    accent: "#10a37f",
    spinner: ["◐", "◓", "◑", "◒"],
    bullet: "•",
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    accent: "#4285f4",
    spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
    bullet: "✦",
  },
  opencode: {
    id: "opencode",
    name: "opencode",
    accent: "#e5c07b",
    spinner: ["▁", "▃", "▅", "▇", "▅", "▃"],
    bullet: "│",
  },
  grok: {
    id: "grok",
    name: "Grok Build",
    accent: "#f5f5f5",
    spinner: ["◜", "◠", "◝", "◞", "◡", "◟"],
    bullet: "›",
  },
  "cursor-agent": {
    id: "cursor-agent",
    name: "Cursor Agent",
    accent: "#a0a0a0",
    spinner: ["⬡", "⬢"],
    bullet: "⬢",
  },
  aider: {
    id: "aider",
    name: "Aider",
    accent: "#8b5cf6",
    spinner: ["░", "▒", "▓", "▒"],
    bullet: "»",
  },
  crush: {
    id: "crush",
    name: "Crush",
    accent: "#ff7ac6",
    spinner: ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"],
    bullet: "◆",
  },
  goose: {
    id: "goose",
    name: "Goose",
    accent: "#38bdf8",
    spinner: ["◢", "◣", "◤", "◥"],
    bullet: "→",
  },
  pi: {
    id: "pi",
    name: "Pi",
    accent: "#a3e635",
    spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
    bullet: "•",
  },
  shell: {
    id: "shell",
    name: "Shell",
    accent: "#8b95a7",
    spinner: ["-"],
    bullet: "$",
  },
};

export const AGENT_ORDER: AgentId[] = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "grok",
  "cursor-agent",
  "aider",
  "crush",
  "goose",
  "pi",
];

export function AgentMark({
  agent,
  size = 16,
  variant = "tile",
  className,
  style,
  fluid = false,
}: {
  agent: AgentId;
  size?: number;
  variant?: "tile" | "glyph";
  className?: string;
  style?: CSSProperties;
  /** Size to the surrounding text instead of in pixels. */
  fluid?: boolean;
}) {
  const info = AGENTS[agent];
  const logo = AGENT_LOGOS[agent];
  const uid = useId();
  const tile = variant === "tile";
  const glyph = tile ? Math.round(size * 0.58) : size;
  const accent = info.accent;
  return (
    <span
      aria-hidden
      className={`inline-grid shrink-0 place-items-center ${className ?? ""}`}
      style={{
        width: fluid ? "0.62em" : size,
        height: fluid ? "0.62em" : size,
        color: fluid ? "inherit" : accent,
        ...(tile
          ? {
              borderRadius: Math.max(4, Math.round(size * 0.3)),
              background: `color-mix(in srgb, ${accent} 14%, transparent)`,
              boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${accent} 22%, transparent)`,
            }
          : null),
        ...style,
      }}
    >
      {logo ? (
        <svg
          width={fluid ? "100%" : glyph}
          height={fluid ? "100%" : glyph}
          viewBox={logo.viewBox}
          style={fluid || logo.ink === "accent" ? undefined : { color: "var(--k-text)" }}
        >
          {logo.draw(uid)}
        </svg>
      ) : (
        <span
          className="leading-none font-semibold"
          style={{ fontSize: fluid ? "0.62em" : Math.round(glyph * 0.95) }}
        >
          {info.name[0]!.toUpperCase()}
        </span>
      )}
    </span>
  );
}

/**
 * The hull in section, cut off at the deck line — the app's own mark. A keel is
 * the spine a boat is built out from: one structure holding separate work
 * upright.
 */
export function KeelMark({
  size = 14,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 13 13"
      fill="none"
      aria-hidden
      className={`shrink-0 ${className ?? ""}`}
    >
      <path
        d="M1.5 3.25H11.5V6.25C11.5 9.01142 9.26142 11.25 6.5 11.25C3.73858 11.25 1.5 9.01142 1.5 6.25V3.25Z"
        fill="currentColor"
        fillOpacity="0.92"
      />
      <path
        d="M6.5 3.25V11.25"
        stroke="#050505"
        strokeOpacity="0.6"
        strokeWidth="1"
      />
    </svg>
  );
}

/**
 * The app's status colours: amber while an agent works, blue while it waits
 * for your input, green once it has finished and you have not been back, red
 * when its turn stopped on an error, grey at rest.
 */
export const STATUS_COLOR = {
  working: "var(--k-working)",
  waiting: "var(--k-waiting)",
  done: "var(--k-done)",
  failed: "var(--k-dead)",
  idle: "var(--k-idle)",
} as const;

export type PaneStatus = keyof typeof STATUS_COLOR;

/** The states that mean an agent is waiting on you, in the order F8 visits them. */
export type NeedsYou = "waiting" | "failed" | "done";

const NEEDS_YOU_RANK: Record<NeedsYou, number> = { waiting: 0, failed: 1, done: 2 };

export function needsYou(status: PaneStatus | undefined): status is NeedsYou {
  return status === "waiting" || status === "failed" || status === "done";
}

/** Lower goes first: a question, then a failure, then a finish. */
export function needsYouRank(status: NeedsYou): number {
  return NEEDS_YOU_RANK[status];
}

/** The most urgent state among these that needs you, or null. */
export function mostUrgent(statuses: Iterable<PaneStatus | undefined>): NeedsYou | null {
  let best: NeedsYou | null = null;
  for (const status of statuses) {
    if (needsYou(status) && (best === null || NEEDS_YOU_RANK[status] < NEEDS_YOU_RANK[best])) {
      best = status;
    }
  }
  return best;
}

const ATTENTION_RANK: Record<Exclude<PaneStatus, "idle">, number> = {
  waiting: 4,
  failed: 3,
  working: 2,
  done: 1,
};

/**
 * The one dot that sums up a deck or a project, as the sidebar draws it: work
 * under way outranks a finish you have not seen, but not an agent that has
 * stopped and needs you.
 */
export function loudest(statuses: Iterable<PaneStatus | undefined>): Exclude<PaneStatus, "idle"> | null {
  let best: Exclude<PaneStatus, "idle"> | null = null;
  for (const status of statuses) {
    if (!status || status === "idle") continue;
    if (best === null || ATTENTION_RANK[status] > ATTENTION_RANK[best]) best = status;
  }
  return best;
}

/** "needs input", "stopped on an error", "finished": what follows an agent's name. */
export function needsYouPhrase(status: NeedsYou): string {
  return status === "waiting" ? "needs input" : status === "failed" ? "stopped on an error" : "finished";
}

/** The fill, or for waiting the ring, of a status mark `size` pixels across. */
export function statusMark(status: PaneStatus, size: number): CSSProperties {
  const color = STATUS_COLOR[status];
  return status === "waiting"
    ? { background: "transparent", boxShadow: `inset 0 0 0 ${Math.max(1.5, size / 4)}px ${color}` }
    : { background: color };
}

/**
 * What an agent is doing, in six pixels. Waiting, the state that blocks an
 * agent until you act, is the one drawn as a hollow ring rather than a dot.
 */
export function StatusDot({
  status,
  size = 6,
  className = "",
  title,
}: {
  status: PaneStatus;
  size?: number;
  className?: string;
  title?: string;
}) {
  return (
    <span
      aria-hidden
      title={title}
      // Inline-block: wrapped in a plain span, an inline dot has no size at all.
      className={`inline-block shrink-0 rounded-full align-middle ${status === "working" ? "pulse-dot" : ""} ${className}`}
      style={{ width: size, height: size, ...statusMark(status, size) }}
    />
  );
}

/** Balanced rows: at most ceil(sqrt(n)) columns, row lengths differ by one. */
export function gridRows(count: number): number[] {
  if (count <= 0) return [];
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const base = Math.floor(count / rows);
  const extra = count % rows;
  return Array.from({ length: rows }, (_, i) => base + (i < extra ? 1 : 0));
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Rectangles, in reading order, for `count` panes inside `width × height`. */
export function gridRects(
  count: number,
  width: number,
  height: number,
  gap: number,
): Rect[] {
  const rows = gridRows(count);
  const rh = (height - gap * (rows.length - 1)) / rows.length;
  const out: Rect[] = [];
  rows.forEach((n, r) => {
    const cw = (width - gap * (n - 1)) / n;
    for (let c = 0; c < n; c++) {
      out.push({ x: c * (cw + gap), y: r * (rh + gap), w: cw, h: rh });
    }
  });
  return out;
}
