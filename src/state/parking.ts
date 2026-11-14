/**
 * Parking and waking, from the window's side.
 *
 * The store parks and wakes (`parkProject`, `wakeProject`) and `lib/parking.ts`
 * decides and words it. This does what neither should: asks before a
 * project's running terminals are stopped.
 */

import { ask } from "../lib/ask.ts";
import { isParked, parkWarning } from "../lib/parking.ts";
import { useKeel } from "./store.ts";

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
