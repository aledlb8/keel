"use client";

import { AnimatePresence, MotionConfig, motion, useInView, useReducedMotion } from "motion/react";
import {
  Archive,
  Bot,
  Check,
  CircleCheck,
  FileDiff,
  GitBranch,
  History,
  ListOrdered,
  Undo2,
} from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";

import { AGENTS, AgentMark, StatusDot, type AgentId } from "./marks";
import { Container, Heading } from "./ui";

const EASE = [0.22, 1, 0.36, 1] as const;

/** Steps while `ref` is on screen; without motion it holds `still`. */
function useSteps(ms: number, steps: number, still: number) {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.5 });
  const reduce = useReducedMotion();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!inView || reduce) return;
    const id = setInterval(() => setTick((t) => t + 1), ms);
    return () => clearInterval(id);
  }, [inView, reduce, ms]);
  return { ref, step: reduce ? still : tick % steps };
}

function Stat({ add, del }: { add: number; del: number }) {
  return (
    <span className="flex shrink-0 gap-1.5 font-mono text-[10.5px] tabular-nums">
      {add ? <span className="text-done">+{add}</span> : null}
      {del ? <span className="text-dead">−{del}</span> : null}
    </span>
  );
}

function Letter({ status }: { status: "M" | "A" }) {
  return (
    <span className={`w-2.5 text-center text-[10.5px] font-semibold ${status === "A" ? "text-done" : "text-working"}`}>
      {status}
    </span>
  );
}

/* ---- What each turn changed --------------------------------------------- */

/*
 * The git panel's Agent turns page, a step every 1.3s: Claude's turn is still
 * running, ends, opens to its files, and is rewound, with Undo on the notice.
 */
const T_ENDED = 2;
const T_OPEN = 3;
const T_PRESS = 5;
const T_REWOUND = 6;
const T_CLOSE = 10;
const T_STEPS = 12;
const T_STILL = 4;

const TURN_FILES: [string, string, "M" | "A", number, number][] = [
  ["tree.ts", "src/lib", "M", 24, 22],
  ["tree.test.ts", "src/lib", "M", 12, 0],
  ["walkOnce.ts", "src/lib", "A", 5, 0],
];

const EARLIER: { agent: AgentId; title: string; meta: string; add: number; del: number; failed?: boolean }[] = [
  { agent: "codex", title: "Session ids", meta: "12m ago · 7m · 4 files", add: 38, del: 12 },
  { agent: "grok", title: "Docs pass", meta: "31m ago · 12m · 3 files", add: 96, del: 40 },
  { agent: "opencode", title: "Plugin bump", meta: "48m ago · 2m · No file changes", add: 0, del: 0, failed: true },
];

function TurnsVisual() {
  const { ref, step } = useSteps(1300, T_STEPS, T_STILL);
  const ended = step >= T_ENDED;
  const open = step >= T_OPEN && step < T_CLOSE;
  const rewound = step >= T_REWOUND && step < T_CLOSE;
  const navIcon = "grid size-6 place-items-center rounded-[6px] text-faint";
  return (
    <div ref={ref} className="relative flex h-full flex-col px-4 pt-5 sm:px-6">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-[12px] bg-chrome shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.07)]">
        <div className="flex items-center gap-1 px-2.5 pt-2.5 pb-2">
          <span className={navIcon}><FileDiff size={13} /></span>
          <span className="flex h-6 items-center gap-1.5 rounded-[6px] bg-veil-2 px-2 text-[11.5px] font-medium text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]">
            <Bot size={13} />
            Agent turns
          </span>
          <span className={navIcon}><History size={13} /></span>
          <span className={navIcon}><GitBranch size={13} /></span>
          <span className={navIcon}><Archive size={13} /></span>
        </div>

        <div className="flex flex-col px-1.5 pb-2">
          {/* The newest turn: Claude's, running, then done. */}
          <div className={`flex items-center gap-2.5 rounded-[8px] px-2 py-1.5 ${open ? "bg-veil-2" : ""}`}>
            <AgentMark agent="claude" size={18} />
            <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[12px] text-ink">Tree walk</span>
                {!ended && <StatusDot status="working" />}
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-faint">
                <span className="shrink-0">{ended ? "4m ago" : "3m ago"}</span>
                <span className="truncate">· {ended ? "4m · 3 files" : "working 3m · 2 files so far"}</span>
                <span className="flex-1" />
                {ended ? <Stat add={41} del={22} /> : <Stat add={18} del={6} />}
              </span>
            </span>
          </div>

          <AnimatePresence initial={false}>
            {open && (
              <motion.div
                key="card"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.4, ease: EASE }}
                className="overflow-hidden"
              >
                <div className="mx-1.5 mt-1 mb-1.5 rounded-[9px] bg-void shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]">
                  <p className="flex items-center gap-2 px-3 pt-2 pb-1 text-[11px] text-faint">
                    <span className="flex-1">3 files changed</span>
                    <Stat add={41} del={22} />
                  </p>
                  {TURN_FILES.map(([name, dir, letter, add, del]) => (
                    <div key={name} className="flex items-center gap-2 px-3 py-[3px]">
                      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="truncate text-[11.5px] text-dim">{name}</span>
                        <span className="truncate text-[10.5px] text-faint">{dir}</span>
                      </span>
                      <Stat add={add} del={del} />
                      <Letter status={letter} />
                    </div>
                  ))}
                  <div className="mt-1 flex items-center gap-2 border-t border-line px-3 py-2">
                    <span
                      className={`flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11px] transition-all duration-150 ${
                        step === T_PRESS
                          ? "translate-y-px bg-ink text-black"
                          : "text-dim shadow-[inset_0_0_0_1px_rgba(255,255,255,0.12)]"
                      }`}
                    >
                      <Undo2 size={11} />
                      Rewind this turn…
                    </span>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {EARLIER.map((t) => (
            <div key={t.title} className="flex items-center gap-2.5 rounded-[8px] px-2 py-1.5">
              <AgentMark agent={t.agent} size={18} />
              <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[12px] text-ink">{t.title}</span>
                  {t.failed && <StatusDot status="failed" />}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-faint">
                  <span className="truncate">{t.meta}</span>
                  <span className="flex-1" />
                  <Stat add={t.add} del={t.del} />
                </span>
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* The notice a rewind leaves, with its way back. */}
      <AnimatePresence>
        {rewound && (
          <motion.div
            key="toast"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.35, ease: EASE }}
            className="absolute right-4 bottom-4 left-4 flex items-center gap-2.5 rounded-[10px] bg-[#1c1c1c] px-3 py-2.5 text-[12px] text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_0_0_1px_rgba(255,255,255,0.08),0_16px_40px_-12px_rgba(0,0,0,1)] sm:right-6 sm:left-auto sm:w-[290px]"
          >
            <CircleCheck size={14} className="shrink-0 text-done" />
            <span className="flex-1">Rewound 3 files</span>
            <span className="rounded-[6px] bg-ink px-2 py-0.5 text-[11px] font-medium text-black">Undo</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ---- These lines, that agent ---------------------------------------------- */

/*
 * Lines picked in the editor go to a busy Claude with a note, queued for when
 * its turn ends; the chip in its header counts them, and when the turn
 * finishes the message goes and the next turn starts on it.
 */
const S_PICK = 1;
const S_KEYS = 2;
const S_OPEN = 3;
const S_TYPED = 4;
const S_QUEUED = 6;
const S_FINISH = 8;
const S_SENT = 9;
const S_STEPS = 12;
const S_STILL = 4;

const CODE: [number, string][] = [
  [118, "export function listPanes(tree: Tree): string[] {"],
  [119, "  const out: string[] = [];"],
  [120, "  walk(tree, (node) => {"],
  [121, "    if (node.kind === \"leaf\") out.push(node.id);"],
  [122, "  });"],
  [123, "  // Second pass for split order."],
  [124, "  walk(tree, (node) => {"],
  [125, "    if (node.kind === \"split\") sortChildren(node);"],
  [126, "  });"],
  [127, "  return out;"],
  [128, "}"],
];

const NOTE = "This walks the tree twice. Once is enough.";

function Keycap({ children, lit }: { children: ReactNode; lit: boolean }) {
  return (
    <span
      className={`grid h-6 min-w-6 place-items-center rounded-[6px] px-1.5 text-[11px] font-medium transition-all duration-150 ${
        lit
          ? "translate-y-px bg-ink text-black shadow-[0_0_18px_rgba(255,255,255,0.25)]"
          : "bg-[linear-gradient(#262626,#1a1a1a)] text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_2px_0_#050505]"
      }`}
    >
      {children}
    </span>
  );
}

function Composer({ step }: { step: number }) {
  const typed = step >= S_TYPED ? NOTE : NOTE.slice(0, 14);
  return (
    <motion.div
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.15 } }}
      transition={{ duration: 0.3, ease: EASE }}
      className="absolute inset-x-3 top-12 z-10 overflow-hidden rounded-[12px] bg-raised shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.1),0_30px_60px_-20px_rgba(0,0,0,1)] sm:inset-x-auto sm:right-6 sm:w-[340px]"
    >
      <div className="px-3.5 pt-3 pb-2 text-[13px] font-semibold text-ink">Send to agent</div>
      <div className="flex flex-col gap-2 px-3.5 pb-3">
        <div className="rounded-[7px] bg-veil px-2.5 py-1.5 font-mono text-[11px] text-dim">src/lib/tree.ts:120-126</div>
        <div className="min-h-[30px] rounded-[7px] px-2.5 py-1.5 text-[12px] text-ink shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)]">
          {typed}
          <span className="caret ml-px inline-block h-[13px] w-px translate-y-[2px] bg-ink" />
        </div>
        <div className="flex items-center gap-2 text-[11px] text-dim">
          <span className="grid size-3.5 place-items-center rounded-[3px] bg-ink text-black">
            <Check size={9} strokeWidth={3} />
          </span>
          Include the selected text
          <span className="text-faint">7 lines</span>
        </div>
        <div className="mt-0.5 text-[10.5px] font-medium text-faint">To</div>
        {(
          [
            ["claude", "Tree walk", "working", "Queues", true],
            ["codex", "Session ids", "idle", "Sends now", false],
          ] as const
        ).map(([agent, title, status, delivery, picked]) => (
          <div
            key={agent}
            className={`-mt-1 flex items-center gap-2 rounded-[7px] px-2 py-1 text-[12px] ${picked ? "bg-veil-2 text-ink" : "text-dim"}`}
          >
            <span className={`grid size-3 place-items-center rounded-full ${picked ? "bg-ink" : "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.25)]"}`}>
              {picked ? <span className="size-1 rounded-full bg-black" /> : null}
            </span>
            <AgentMark agent={agent} size={14} />
            <span className="truncate">{title}</span>
            <StatusDot status={status} className="ml-auto" />
            <span className="text-[10.5px] text-faint">{delivery}</span>
          </div>
        ))}
      </div>
      <div className="flex items-center justify-end gap-1.5 border-t border-line px-3 py-2.5">
        <span className="mr-auto text-[10.5px] text-faint">Ctrl Enter sends</span>
        <span className="rounded-[7px] px-2.5 py-1 text-[11.5px] text-dim">Insert</span>
        <span
          className={`rounded-[7px] px-2.5 py-1 text-[11.5px] font-semibold transition-all duration-150 ${
            step === S_QUEUED - 1 ? "translate-y-px bg-white text-black" : "bg-ink text-black"
          }`}
        >
          Send when it finishes
        </span>
      </div>
    </motion.div>
  );
}

function SteerVisual() {
  const { ref, step } = useSteps(1300, S_STEPS, S_STILL);
  const picked = step >= S_PICK && step < S_QUEUED;
  const composing = step >= S_OPEN && step < S_QUEUED;
  const queued = step >= S_QUEUED && step < S_SENT;
  const sent = step >= S_SENT;
  const status = step >= S_FINISH && step < S_SENT ? "done" : "working";
  const accent = AGENTS.claude.accent;
  return (
    <div ref={ref} className="relative flex h-full flex-col gap-2.5 px-4 pt-5 sm:px-6">
      {/* The editor, lines picked. */}
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-[12px] bg-slab shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_0_0_1px_rgba(255,255,255,0.06)]">
        <div className="flex h-7 items-center gap-2 border-b border-line px-3 text-[11px] text-dim">
          <span className="text-ink">tree.ts</span>
          <span className="text-faint">src/lib</span>
          <span className="ml-auto flex items-center gap-1">
            <Keycap lit={step === S_KEYS}>Ctrl</Keycap>
            <Keycap lit={step === S_KEYS}>Shift</Keycap>
            <Keycap lit={step === S_KEYS}>A</Keycap>
          </span>
        </div>
        <div className="py-1.5 font-mono text-[11px] leading-[1.6]">
          {CODE.map(([n, code]) => {
            const on = picked && n >= 120 && n <= 126;
            return (
              <div
                key={n}
                className="flex gap-3 px-3 whitespace-pre transition-colors duration-300"
                style={{ background: on ? "rgba(255,255,255,0.09)" : undefined }}
              >
                <span className="w-6 shrink-0 text-right text-faint/70 select-none">{n}</span>
                <span className="overflow-hidden text-ellipsis whitespace-pre text-ink/85">{code}</span>
              </div>
            );
          })}
        </div>
      </div>
      <AnimatePresence>{composing && <Composer key="composer" step={step} />}</AnimatePresence>

      {/* The agent it goes to: its header, and what it is doing. */}
      <div className="rounded-t-[12px] bg-slab px-3 pt-2 pb-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_0_0_1px_rgba(255,255,255,0.06)]">
        <div className="flex h-6 items-center gap-2 text-[11.5px]">
          <AgentMark agent="claude" size={15} />
          <span className="text-ink">Tree walk</span>
          <AnimatePresence>
            {queued && (
              <motion.span
                key="chip"
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.9 }}
                transition={{ duration: 0.25 }}
                className="flex h-5 items-center gap-1 rounded-[5px] bg-veil-2 px-1.5 text-[11px] text-dim"
              >
                <ListOrdered size={11} />
                1 queued
              </motion.span>
            )}
          </AnimatePresence>
          <span className="ml-auto flex">
            <StatusDot status={status} />
          </span>
        </div>
        <div className="mt-1 font-mono text-[10.5px] leading-[1.6]">
          {sent ? (
            <>
              <div className="truncate text-ink/80">› {NOTE} src/lib/tree.ts:120-126</div>
              <div style={{ color: accent }}>✻ Reading src/lib/tree.ts…</div>
            </>
          ) : status === "done" ? (
            <>
              <div className="truncate text-dim">● Split order is kept on insert now.</div>
              <div className="text-faint">✻ Worked for 3m 41s</div>
            </>
          ) : (
            <>
              <div className="truncate text-dim">● Moving sortChildren into insert().</div>
              <div style={{ color: accent }}>✻ Editing src/lib/tree.ts…</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------- */

const CARDS: { title: string; body: ReactNode; visual: ReactNode }[] = [
  {
    title: "What each turn changed, and taking it back",
    body: (
      <>
        Keel checkpoints the files when every agent turn starts and ends, in
        every CLI, without touching your branches, stash or history. Open a turn
        under Agent turns to see each file as a diff. Rewind it and its files go
        back, new ones to the Recycle Bin, with Undo for ten seconds; a turn
        whose end has no checkpoint goes back one file at a time.
      </>
    ),
    visual: <TurnsVisual />,
  },
  {
    title: "These lines, this agent, when it is ready",
    body: (
      <>
        Pick lines in the editor or a diff and press Ctrl+Shift+A. The agent
        gets <code className="font-mono text-[13.5px] text-ink/85">src/lib/tree.ts:120-126</code>,
        your note and, if you like, the text. A busy one gets it when its turn
        ends: Ctrl+Shift+L queues any follow-up that way, held if the turn
        fails or while you are typing in its prompt, and Ctrl+Shift+M sends
        one prompt to several agents.
      </>
    ),
    visual: <SteerVisual />,
  },
];

/** Light the card from wherever the pointer is; see `.spotlight` in globals.css. */
function track(e: PointerEvent<HTMLElement>) {
  const el = e.currentTarget;
  const r = el.getBoundingClientRect();
  el.style.setProperty("--x", `${e.clientX - r.left}px`);
  el.style.setProperty("--y", `${e.clientY - r.top}px`);
}

export function Review() {
  return (
    <MotionConfig reducedMotion="user">
      <section id="review" className="relative py-24 sm:py-36">
        <Container>
          <div className="grid gap-10 md:grid-cols-12">
            <Heading className="md:col-span-7">Steer every turn. Take one back.</Heading>
            <p className="max-w-[30rem] text-[18px] leading-[1.65] text-dim md:col-span-5 md:self-end">
              Point an agent at exactly what you are looking at, line by line,
              and see exactly what each of its turns did to your files.
            </p>
          </div>

          <ul className="mt-16 grid grid-cols-1 gap-3 lg:mt-24 lg:grid-cols-2">
            {CARDS.map((card, i) => (
              <motion.li
                key={card.title}
                initial={{ opacity: 0, y: 28 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.2 }}
                transition={{ duration: 0.8, ease: EASE, delay: i * 0.08 }}
                onPointerMove={track}
                className="spotlight group relative flex flex-col overflow-hidden rounded-[18px] bg-[linear-gradient(180deg,#101010,#0a0a0a)] shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.06)]"
              >
                <div className="relative h-[380px] shrink-0 overflow-hidden">{card.visual}</div>
                <div className="relative mt-auto px-6 pt-5 pb-7 sm:px-7">
                  <h3 className="text-[20px] leading-[1.2] font-[700] tracking-[-0.015em] [font-stretch:108%]">
                    {card.title}
                  </h3>
                  <p className="mt-2.5 max-w-[36rem] text-[15px] leading-[1.6] text-dim transition-colors duration-300 group-hover:text-ink/85">
                    {card.body}
                  </p>
                </div>
              </motion.li>
            ))}
          </ul>
        </Container>
      </section>
    </MotionConfig>
  );
}
