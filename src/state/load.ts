/**
 * The Load view and the status bar's pressure chip, from the window's side.
 *
 * The view lives in the main window. A screen's menus and Ctrl+P bring the
 * main window forward and open it there, the way they open the preferences.
 * The chip's readings are taken by the main window only, every few seconds
 * while Keel is in front, and stop with everything else that loops once it
 * is in the background (`startForegroundClock`).
 */

import { create } from "zustand";

import { systemPressure } from "../lib/load.ts";
import { askMain, inScreen, runsInMain } from "../lib/mirror.ts";
import {
  NO_PRESSURE,
  PRESSURE_EVERY_MS,
  nextPressure,
  pressureLabel,
} from "../lib/pressure.ts";
import { MAIN_WINDOW } from "../lib/screens.ts";
import { startForegroundClock } from "../lib/windowFocus.ts";
import { focusWindow } from "../lib/windows.ts";

interface LoadState {
  open: boolean;
  /** What the chip says, or null while the machine is not under pressure. */
  pressure: string | null;
}

export const useLoad = create<LoadState>(() => ({ open: false, pressure: null }));

const OPEN_LOAD = "load:open";

runsInMain(OPEN_LOAD, () => useLoad.setState({ open: true }));

export function openLoad(): void {
  if (inScreen()) {
    void focusWindow(MAIN_WINDOW).catch(() => {});
    askMain(OPEN_LOAD, []);
    return;
  }
  useLoad.setState({ open: true });
}

export function closeLoad(): void {
  useLoad.setState({ open: false });
}

/** Main window only, once. Returns the teardown. */
export function startPressureWatch(): () => void {
  let state = NO_PRESSURE;
  let asking = false;
  const read = () => {
    if (asking) return;
    asking = true;
    void systemPressure()
      .then((reading) => {
        state = nextPressure(state, { ...reading, at: Date.now() });
        const label = pressureLabel(state);
        if (label !== useLoad.getState().pressure) useLoad.setState({ pressure: label });
      })
      .catch(() => {})
      .finally(() => {
        asking = false;
      });
  };
  read();
  return startForegroundClock(read, PRESSURE_EVERY_MS);
}
