/**
 * The Load view's numbers, as Rust measures them (`load.rs`), and how they
 * read.
 *
 * Memory is private bytes — what Windows has committed to those processes
 * alone, the figure that fills the commit limit — not the working set. CPU
 * is a share of the whole machine, as Task Manager shows it: 100% is every
 * logical processor flat out.
 *
 * Pure apart from the two calls.
 */

import { invoke } from "./invoke.ts";
import type { PaneRef } from "./island.ts";

export interface Usage {
  processes: number;
  /** Private bytes. */
  memory: number;
  /** Logical processors' worth of time: 1.5 is one and a half, flat out. */
  cpu: number;
}

export interface PaneLoad extends Usage {
  id: string;
  /** The most numerous process names in the pane, without `.exe`. */
  names: { name: string; count: number }[];
  /** Processes the agent CLI runs under it, console hosts aside; null with no agent. */
  agentProcesses: number | null;
}

export interface LoadSample {
  panes: PaneLoad[];
  /** Keel's own processes: its window and the consoles behind its terminals. */
  keel: Usage;
  /** Everything Keel started, itself included. */
  total: Usage;
  machine: {
    cpu: number | null;
    logicalProcessors: number;
    commitUsed: number;
    commitLimit: number;
  };
  intervalMs: number;
  /** False where the platform reports no memory or CPU per process. */
  measured: boolean;
}

export interface MachinePressure {
  cpu: number | null;
  intervalMs: number;
  commitUsed: number;
  commitLimit: number;
}

export function loadSample(): Promise<LoadSample> {
  return invoke<LoadSample>("load_sample");
}

export function systemPressure(): Promise<MachinePressure> {
  return invoke<MachinePressure>("system_pressure");
}

/** How often the open Load view asks again. */
export const LOAD_EVERY_MS = 2_000;

export type LoadSort = "cpu" | "memory";

export interface LoadRow extends PaneRef {
  load: PaneLoad;
}

/**
 * The panes the sample measured that are still in the layout, heaviest first
 * by `sort`, the other figure breaking ties.
 */
export function loadRows(sample: LoadSample, refs: readonly PaneRef[], sort: LoadSort): LoadRow[] {
  const byId = new Map(refs.map((ref) => [ref.paneId, ref]));
  const rows = sample.panes.flatMap((load) => {
    const ref = byId.get(load.id);
    return ref ? [{ ...ref, load }] : [];
  });
  const key = (row: LoadRow): [number, number] =>
    sort === "cpu" ? [row.load.cpu, row.load.memory] : [row.load.memory, row.load.cpu];
  return rows.sort((a, b) => {
    const [a1, a2] = key(a);
    const [b1, b2] = key(b);
    return b1 - a1 || b2 - a2 || a.title.localeCompare(b.title);
  });
}

const MB = 1024 ** 2;
const GB = 1024 ** 3;

/** "640 MB", "1.2 GB", "12 GB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < GB) return bytes > 0 && bytes < MB / 2 ? "<1 MB" : `${Math.round(bytes / MB)} MB`;
  const gb = bytes / GB;
  return gb >= 9.95 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

/** A share of the machine: "0%", "2.4%", "34%". */
export function formatShare(share: number | null): string {
  if (share === null || !Number.isFinite(share)) return "—";
  const percent = Math.max(0, share) * 100;
  if (percent < 0.05) return "0%";
  return percent < 10 ? `${percent.toFixed(1)}%` : `${Math.round(percent)}%`;
}

/** `cores` of the machine's `processors`, as a share of it. */
export function cpuShare(cores: number, processors: number): number | null {
  return processors > 0 ? cores / processors : null;
}

/** "node ×6, python ×2, StudioMCP ×1". */
export function namesLine(names: readonly { name: string; count: number }[], shown = 3): string {
  return names
    .slice(0, shown)
    .map((entry) => `${entry.name} ×${entry.count}`)
    .join(", ");
}

/** "70 GB of 76 GB committed (92%)". */
export function commitLine(used: number, limit: number): string | null {
  if (limit <= 0) return null;
  const share = Math.round((used / limit) * 100);
  return `${formatBytes(used)} of ${formatBytes(limit)} committed (${share}%)`;
}

/** Below these, the advice has nothing worth saying. */
export const ADVICE = { agents: 3, helpers: 3 } as const;

/**
 * One line, when the numbers show it: that many agents each carry the same
 * number of helper processes. The most common count among agents with a few
 * helpers decides it; nothing is said about counts the data does not show.
 */
export function loadAdvice(panes: readonly Pick<PaneLoad, "agentProcesses">[]): string | null {
  const agentsWith = new Map<number, number>();
  for (const pane of panes) {
    const helpers = pane.agentProcesses;
    if (helpers === null || helpers < ADVICE.helpers) continue;
    agentsWith.set(helpers, (agentsWith.get(helpers) ?? 0) + 1);
  }
  let best: { helpers: number; agents: number } | null = null;
  for (const [helpers, agents] of agentsWith) {
    if (agents < ADVICE.agents) continue;
    if (!best || agents > best.agents || (agents === best.agents && helpers > best.helpers)) {
      best = { helpers, agents };
    }
  }
  if (!best) return null;
  return `${best.agents} agents each run ${best.helpers} helper processes. Helpers an agent starts for itself, such as MCP servers, are set in that agent's own settings.`;
}
