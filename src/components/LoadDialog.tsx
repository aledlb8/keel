/**
 * Load: what every process Keel started is using, pane by pane.
 *
 * Seventeen agents that each start nine helpers make a slow computer, and
 * nothing else shows it: Task Manager lists four hundred processes with no
 * idea which pane they came from. Here each terminal is one row — its agent,
 * its title and project, how many processes its tree holds, their memory and
 * CPU, and the names that recur — heaviest first, by CPU or by memory. The
 * totals at the top are everything Keel started, with the machine's own CPU
 * and committed memory beside them for scale. Clicking a row goes to it.
 *
 * Measured only while this is open: one sample every two seconds, stopping
 * when it closes or Keel goes into the background. Numbers are right-aligned
 * and tabular; no charts, and no colour but the agents' marks.
 */

import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { ArrowUpRight, X } from "lucide-react";

import { AgentMark } from "@/components/AgentMark";
import { focusTerminal } from "@/components/Island";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { paneRefs } from "@/lib/island";
import {
  LOAD_EVERY_MS,
  commitLine,
  cpuShare,
  formatBytes,
  formatShare,
  loadAdvice,
  loadRows,
  loadSample,
  namesLine,
  type LoadRow,
  type LoadSample,
  type LoadSort,
  type Usage,
} from "@/lib/load";
import { isParked } from "@/lib/parking";
import { agentAccent } from "@/lib/tokens";
import { cn } from "@/lib/utils";
import { startForegroundClock } from "@/lib/windowFocus";
import { closeLoad, useLoad } from "@/state/load";
import { jumpTo } from "@/state/navigation";
import { useKeel } from "@/state/store";

const SORTS: { value: LoadSort; label: string }[] = [
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
];

/** Name, then processes, memory and CPU, then the way to go there. */
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_72px_72px_56px_16px] items-center gap-3";

/** Polls while open; `null` until the first sample lands. */
function useLoadSample(open: boolean): { sample: LoadSample | null; failed: boolean } {
  const [state, setState] = useState<{ sample: LoadSample | null; failed: boolean }>({
    sample: null,
    failed: false,
  });
  useEffect(() => {
    if (!open) return;
    let alive = true;
    let asking = false;
    setState({ sample: null, failed: false });
    const read = () => {
      if (asking) return;
      asking = true;
      loadSample()
        .then(
          (sample) => alive && setState({ sample, failed: false }),
          () => alive && setState((previous) => ({ ...previous, failed: previous.sample === null })),
        )
        .finally(() => {
          asking = false;
        });
    };
    read();
    const stop = startForegroundClock(read, LOAD_EVERY_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [open]);
  return state;
}

export function LoadDialog() {
  const open = useLoad((state) => state.open);
  const projects = useKeel((state) => state.projects);
  const agents = useKeel((state) => state.agents);
  const [sort, setSort] = useState<LoadSort>("cpu");
  const { sample, failed } = useLoadSample(open);

  const refs = useMemo(() => (open ? paneRefs(projects) : []), [open, projects]);
  const rows = useMemo(() => (sample ? loadRows(sample, refs, sort) : []), [sample, refs, sort]);
  const parked = projects.filter((project) => isParked(project));
  const advice = useMemo(() => loadAdvice(rows.map((row) => row.load)), [rows]);
  const processors = sample?.machine.logicalProcessors ?? 1;
  const measured = sample?.measured ?? true;

  const goTo = (paneId: string) => {
    closeLoad();
    if (jumpTo(paneId)) focusTerminal(paneId);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeLoad()}>
      <DialogContent
        showCloseButton={false}
        className="h-[min(640px,86vh)] max-w-[640px] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-[640px]"
      >
        <header className="flex items-start gap-3 px-5 pb-3 pt-5">
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-title font-semibold tracking-[-0.01em]">Load</DialogTitle>
            <DialogDescription className="mt-1 text-body leading-snug text-faint">
              What the processes Keel started are using, measured every two seconds.
            </DialogDescription>
          </div>
          <SortChoice value={sort} onChange={setSort} />
          <button
            type="button"
            aria-label="Close"
            onClick={closeLoad}
            className="k-icon-btn -mr-1.5 -mt-1 size-7"
          >
            <X className="size-4" />
          </button>
        </header>

        <section aria-label="Totals" className="px-5 pb-3">
          <div className="grid grid-cols-3 gap-px rounded-window bg-veil p-1 shadow-[inset_0_1px_0_0_var(--keel-sheen)]">
            <Total label="Processes" value={sample ? String(sample.total.processes) : "…"} />
            <Total
              label="Memory"
              value={sample ? (measured ? formatBytes(sample.total.memory) : "—") : "…"}
            />
            <Total
              label="CPU"
              value={
                sample
                  ? measured
                    ? formatShare(cpuShare(sample.total.cpu, processors))
                    : "—"
                  : "…"
              }
            />
          </div>
          <p className="mt-2 px-1 text-small text-faint">
            {sample ? machineLine(sample) : "Everything Keel started, itself included."}
          </p>
          {advice ? <p className="mt-1.5 px-1 text-small leading-snug text-dim">{advice}</p> : null}
        </section>

        <div className="min-h-0 overflow-y-auto border-t border-line px-3 pb-3">
          <div
            className={cn(
              COLUMNS,
              "sticky top-0 z-10 bg-[color:var(--keel-chrome-strong)] px-2 pb-1 pt-2 text-small text-faint",
            )}
          >
            <span>Terminal</span>
            <span className="text-right">Processes</span>
            <span className="text-right">Memory</span>
            <span className="text-right">CPU</span>
            <span />
          </div>
          {failed ? (
            <p className="px-2 py-3 text-row text-dim">Couldn&apos;t measure the processes.</p>
          ) : !sample ? (
            <p className="px-2 py-3 text-row text-faint">Measuring…</p>
          ) : rows.length === 0 ? (
            <p className="px-2 py-3 text-row text-dim">No terminals are running.</p>
          ) : (
            <ul className="flex flex-col">
              {rows.map((row) => {
                const agent = agents.find((item) => item.id === row.agentId);
                return (
                  <li key={row.paneId}>
                    <PaneRow
                      row={row}
                      agentName={agent?.name}
                      accent={agentAccent(agent?.accent)}
                      processors={processors}
                      measured={measured}
                      onGo={() => goTo(row.paneId)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          {sample ? (
            <QuietRow
              label="Keel itself"
              detail="Its window, and the console behind each terminal"
              usage={sample.keel}
              processors={processors}
              measured={measured}
            />
          ) : null}
          {parked.map((project) => (
            <QuietRow key={project.id} label={project.name} detail="Parked — nothing running" />
          ))}
        </div>

        <footer className="flex h-12 items-center gap-3 border-t border-line bg-veil px-5">
          <p className="min-w-0 flex-1 truncate text-small text-faint">
            {measured
              ? "Memory is private bytes: what Windows has set aside for those processes alone."
              : "This computer doesn't report memory and CPU per process to Keel."}
          </p>
          <Button size="sm" variant="ghost" onClick={closeLoad}>
            Done
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

function machineLine(sample: LoadSample): string {
  const { machine } = sample;
  const parts = [`CPU ${formatShare(machine.cpu)}`, commitLine(machine.commitUsed, machine.commitLimit)];
  return `This computer: ${parts.filter(Boolean).join(" · ")}`;
}

function Total({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-control px-3 py-2">
      <span className="text-small text-faint">{label}</span>
      <span className="text-title tabular-nums text-foreground">{value}</span>
    </div>
  );
}

function Figures({
  usage,
  processors,
  measured,
}: {
  usage: Usage;
  processors: number;
  measured: boolean;
}) {
  return (
    <>
      <span className="text-right text-body tabular-nums text-dim">{usage.processes}</span>
      <span className="text-right text-body tabular-nums text-dim">
        {measured ? formatBytes(usage.memory) : "—"}
      </span>
      <span className="text-right text-body tabular-nums text-foreground">
        {measured ? formatShare(cpuShare(usage.cpu, processors)) : "—"}
      </span>
    </>
  );
}

function PaneRow({
  row,
  agentName,
  accent,
  processors,
  measured,
  onGo,
}: {
  row: LoadRow;
  agentName: string | undefined;
  accent: string;
  processors: number;
  measured: boolean;
  onGo: () => void;
}) {
  const where = row.deckCount > 1 ? `${row.projectName} / ${row.deckName}` : row.projectName;
  const names = namesLine(row.load.names);
  return (
    <button
      type="button"
      title="Go to it"
      aria-label={`Go to ${row.title}`}
      onClick={onGo}
      className={cn(
        COLUMNS,
        "group/row w-full rounded-control px-2 py-1.5 text-left outline-none transition-colors hover:bg-veil-2 focus-visible:bg-veil-2",
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <AgentMark agentId={row.agentId} name={agentName} accent={accent} size={16} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-row text-foreground">{row.title}</span>
          <span className="truncate text-small text-faint">
            {names ? `${where} · ${names}` : where}
          </span>
        </span>
      </span>
      <Figures usage={row.load} processors={processors} measured={measured} />
      <ArrowUpRight
        aria-hidden
        className="size-3.5 text-faint opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100"
      />
    </button>
  );
}

/** A line with no agent behind it: Keel's own processes, or a parked project. */
function QuietRow({
  label,
  detail,
  usage,
  processors = 1,
  measured = true,
}: {
  label: string;
  detail: string;
  usage?: Usage;
  processors?: number;
  measured?: boolean;
}) {
  return (
    <div className={cn(COLUMNS, "px-2 py-1.5")}>
      <span className="flex min-w-0 flex-col pl-[26px]">
        <span className="truncate text-row text-dim">{label}</span>
        <span className="truncate text-small text-faint">{detail}</span>
      </span>
      {usage ? (
        <Figures usage={usage} processors={processors} measured={measured} />
      ) : (
        <>
          <span />
          <span />
          <span />
        </>
      )}
      <span />
    </div>
  );
}

/** CPU or memory, as a segmented track. Arrow keys move the choice. */
function SortChoice({ value, onChange }: { value: LoadSort; onChange: (sort: LoadSort) => void }) {
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = value === "cpu" ? "memory" : "cpu";
    onChange(next);
    const group = event.currentTarget;
    requestAnimationFrame(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  return (
    <span role="radiogroup" aria-label="Sort by" className="k-seg mt-0.5" onKeyDown={onKeyDown}>
      {SORTS.map((option) => {
        const checked = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            data-active={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(option.value)}
            className="k-seg-btn h-[24px] whitespace-nowrap px-2 text-small"
          >
            {option.label}
          </button>
        );
      })}
    </span>
  );
}
