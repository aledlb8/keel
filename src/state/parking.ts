/**
 * Parking and waking, from the window's side.
 *
 * The store parks and wakes (`parkProject`, `wakeProject`) and `lib/parking.ts`
 * decides and words it. This does what neither should: asks before a
 * project's running terminals are stopped, keeps each project's last-opened
 * time as you move about, and says once which projects a launch left asleep.
 */

import { toast } from "sonner";

import { ask } from "../lib/ask.ts";
import { isParked, leftAsleepNote, parkWarning } from "../lib/parking.ts";
import { MAIN_WINDOW } from "../lib/screens.ts";
import { deckOfPane, useKeel, type KeelState } from "./store.ts";

/**
 * Park a project, asking first when that stops anything running: how many
 * agents, that their conversations come back on wake, and by name each one
 * whose conversation was never captured. Resolves whether it parked.
 */
export async function askToPark(projectId: string): Promise<boolean> {
  const keel = useKeel.getState();
  const project = keel.projects.find((item) => item.id === projectId);
  if (!project || isParked(project)) return false;
  const warning = parkWarning(project, keel.exited);
  if (warning && !(await ask(warning, { title: `Park ${project.name}?`, confirm: "Park" }))) {
    return false;
  }
  useKeel.getState().parkProject(projectId);
  return true;
}

/**
 * The project you are in: the one whose terminal a window of its own has the
 * keyboard on, else the one in front of the main window.
 */
function projectYouAreIn(state: KeelState): string | null {
  const focus = state.windowFocus;
  if (focus && focus.label !== MAIN_WINDOW && focus.paneId) {
    const paneId = focus.paneId;
    const project = state.projects.find((item) => deckOfPane(item, paneId));
    if (project) return project.id;
  }
  return state.activeProjectId;
}

function tellLeftAsleep(state: KeelState) {
  const names = state.launchParked.flatMap((id) => {
    const project = state.projects.find((item) => item.id === id);
    return project ? [project.name] : [];
  });
  const note = leftAsleepNote(names);
  if (note) toast(note.title, { description: note.description, duration: 10_000 });
}

/**
 * Keep each project's last-opened time as you go — however you got there —
 * and say once which projects the launch left asleep. Main window only.
 * Returns the teardown.
 */
export function startParking(): () => void {
  let here: string | null = null;
  let told: string[] | null = null;
  const note = (state: KeelState) => {
    if (!state.ready || state.restoreStatus === "failed") return;
    if (state.launchParked !== told) {
      told = state.launchParked;
      tellLeftAsleep(state);
    }
    const now = projectYouAreIn(state);
    if (now === here) return;
    here = now;
    if (now) state.noteProjectOpened(now);
  };
  note(useKeel.getState());
  return useKeel.subscribe(note);
}
