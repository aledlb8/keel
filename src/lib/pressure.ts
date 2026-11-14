/**
 * When the status bar says the computer is under pressure.
 *
 * The main window reads the machine's processor and committed memory every
 * few seconds while Keel is in front (`system_pressure` in `load.rs`). A mark
 * appears only for pressure that lasts — the processor at 90% or more for 20
 * seconds, or committed memory at 90% of its limit for 10 — and goes only once
 * the reading has been clearly lower for a while. A build's spike, or a
 * reading that wobbles around the line, never makes it flicker.
 *
 * Pure: readings in, state and words out.
 */

export interface PressureReading {
  /** When it was read, in ms. */
  at: number;
  /** How busy the processor was over the `intervalMs` before `at`, 0 to 1. */
  cpu: number | null;
  intervalMs: number;
  commitUsed: number;
  commitLimit: number;
}

interface Gauge {
  on: boolean;
  /** Since when the reading has been at or over the line, while it has. */
  highSince: number | null;
  /** Since when it has been clearly under, while it has. */
  lowSince: number | null;
}

export interface PressureState {
  cpu: Gauge;
  memory: Gauge;
  lastAt: number | null;
}

interface Rule {
  /** At or over this, pressure is building. */
  on: number;
  holdMs: number;
  /** Under this, it is easing. In between, neither clock runs. */
  off: number;
  clearMs: number;
}

export const PRESSURE = {
  cpu: { on: 0.9, holdMs: 20_000, off: 0.8, clearMs: 15_000 },
  memory: { on: 0.9, holdMs: 10_000, off: 0.85, clearMs: 15_000 },
  /**
   * Readings further apart than this had Keel in the background between
   * them: what memory did meanwhile is unknown, so its clocks start again.
   * The processor's reading covers the whole gap, so it needs no such care.
   */
  gapMs: 30_000,
} as const satisfies { cpu: Rule; memory: Rule; gapMs: number };

/** How often the main window reads the machine while Keel is in front. */
export const PRESSURE_EVERY_MS = 5_000;

const calm: Gauge = { on: false, highSince: null, lowSince: null };

export const NO_PRESSURE: PressureState = { cpu: calm, memory: calm, lastAt: null };

/** `value` held from `from` to `at`. */
function step(gauge: Gauge, value: number, from: number, at: number, rule: Rule): Gauge {
  if (value >= rule.on) {
    const highSince = gauge.highSince ?? from;
    return { on: gauge.on || at - highSince >= rule.holdMs, highSince, lowSince: null };
  }
  const lowSince = value < rule.off ? (gauge.lowSince ?? from) : null;
  const cleared = lowSince !== null && at - lowSince >= rule.clearMs;
  return { on: gauge.on && !cleared, highSince: null, lowSince };
}

export function nextPressure(state: PressureState, reading: PressureReading): PressureState {
  const { at } = reading;
  const cpu =
    reading.cpu === null
      ? state.cpu
      : step(state.cpu, reading.cpu, at - Math.max(0, reading.intervalMs), at, PRESSURE.cpu);
  const gap = state.lastAt !== null && at - state.lastAt > PRESSURE.gapMs;
  const before = gap ? { ...state.memory, highSince: null, lowSince: null } : state.memory;
  const memory =
    reading.commitLimit > 0
      ? step(before, reading.commitUsed / reading.commitLimit, at, at, PRESSURE.memory)
      : state.memory;
  return { cpu, memory, lastAt: at };
}

/** What the status bar says, or null while nothing is under pressure. */
export function pressureLabel(state: PressureState): string | null {
  const parts = [
    state.cpu.on ? "CPU busy" : null,
    state.memory.on ? "Memory nearly full" : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}
