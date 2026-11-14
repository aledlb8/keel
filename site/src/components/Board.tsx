"use client";

import { AnimatePresence, LayoutGroup, MotionConfig, motion, useInView, useReducedMotion } from "motion/react";
import { Activity, ArrowUpRight, CornerDownLeft, Eye, History, Minus, Pin, Timer, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { AGENTS, AgentMark, KeelMark, STATUS_COLOR, StatusDot, type AgentId, type PaneStatus } from "./marks";
import { Container, Heading } from "./ui";

const EASE = [0.22, 1, 0.36, 1] as const;

/*
 * One scripted return to Keel, a step every STEP_MS:
 *   you come back and the island says what happened while you were away; the
 *   board opens on its history, then on its agents, each saying what it is on.
 *   The pointer rests on Claude, which is asking something; its peek opens,
 *   1 is pressed, and Claude carries on without you having gone there.
 */
const STEP_MS = 1300;
const STEPS = 15;
const AGENTS_TAB = 3;
const HOVER = 5;
const PEEK = 6;
const PRESS = 8;
const SENT = 9;
const CLOSE = 13;
/** Without motion: the peek open on the question, ready to answer. */
const STILL = 7;

const POINTS: { icon: ReactNode; title: string; body: string }[] = [
  {
    icon: <Activity size={16} />,
    title: "What it is on, in words",
    body: "“Editing src/state/store.ts”, “Running pnpm check”, “Reading 3 files”, read from the conversation files Claude Code, Codex and Grok keep. Once it stops, the first line of what it said.",
  },
  {
    icon: <Timer size={16} />,
    title: "How long, and how full",
    body: "Working 4m, or Quiet 12m once nothing has printed for five minutes. The pane's header shows how full the agent's context window is, louder from 70%.",
  },
  {
    icon: <Eye size={16} />,
    title: "Peek and answer",
    body: "Rest on a row, or press Ctrl+Space, for the end of its screen. If it is asking, type the answer or press 1, Enter or Esc for it. If it has moved on, nothing is sent.",
  },
  {
    icon: <History size={16} />,
    title: "While you were away",
    body: "Come back after half a minute away and the island says what happened: 2 need you, 1 failed, 5 finished. The board's History tab keeps the rest.",
  },
];

/* ---- The rows -------------------------------------------------------------- */

interface Row {
  id: string;
  agent: AgentId;
  title: string;
  status: PaneStatus;
  where: string;
  /** What it is doing or last said; agents Keel keeps no trail for have none. */
  line?: string | string[];
  /** "just now", "Working 4m". */
  side: string;
}

const CLAUDE_ASKING: Row = {
  id: "claude",
  agent: "claude",
  title: "Persist queue",
  status: "waiting",
  where: "keel / api",
  // A waiting row says what the agent last said; the question is on its screen.
  line: "Writes are coalesced, but a rejected invoke drops the batch.",
  side: "just now",
};

const CLAUDE_WORKING: Row = {
  ...CLAUDE_ASKING,
  status: "working",
  line: ["Editing src/lib/persistQueue.ts", "Running pnpm test persistQueue"],
  side: "Working 6m",
};

const NEEDS: Row[] = [
  {
    id: "opencode",
    agent: "opencode",
    title: "Plugin bump",
    status: "failed",
    where: "keel / infra",
    side: "2m ago",
  },
  {
    id: "pi",
    agent: "pi",
    title: "Lint rules",
    status: "done",
    where: "keel / web",
    side: "3m ago",
  },
];

const WORKING: Row[] = [
  {
    id: "codex",
    agent: "codex",
    title: "Session ids",
    status: "working",
    where: "keel / api",
    line: ["Reading src-tauri/src/sessions.rs", "Editing src-tauri/src/sessions.rs", "Running cargo test sessions"],
    side: "Working 4m",
  },
  {
    id: "grok",
    agent: "grok",
    title: "Docs pass",
    status: "working",
    where: "keel / web",
    line: ["Searching for useKeel", "Reading 3 files", "Writing docs/screens.md"],
    side: "Working 12m",
  },
  {
    id: "gemini",
    agent: "gemini",
    title: "Release notes",
    status: "working",
    where: "keel / web",
    side: "Quiet 6m",
  },
];

const NEEDS_WORDS: Partial<Record<PaneStatus, string>> = {
  waiting: "Needs input",
  failed: "Stopped on an error",
  done: "Finished",
};

function BoardRow({ row, tick, hovered }: { row: Row; tick: number; hovered: boolean }) {
  const line = Array.isArray(row.line) ? row.line[Math.floor(tick / 2) % row.line.length] : row.line;
  const words = NEEDS_WORDS[row.status];
  return (
    <motion.li
      layout="position"
      layoutId={`board-${row.id}`}
      transition={{ type: "spring", stiffness: 300, damping: 34 }}
      className={`flex items-center gap-2.5 rounded-[8px] px-2 py-1.5 transition-colors duration-200 ${hovered ? "bg-veil-2" : ""}`}
    >
      <StatusDot status={row.status} />
      <AgentMark agent={row.agent} size={16} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[13px] text-ink">{row.title}</span>
        {line ? (
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={line}
              initial={{ opacity: 0, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -3 }}
              transition={{ duration: 0.25 }}
              className="truncate text-[11px] text-dim"
            >
              {line}
            </motion.span>
          </AnimatePresence>
        ) : null}
        <span className="truncate text-[11px] text-faint">
          {words ? `${words} · ` : ""}
          {row.where}
        </span>
      </span>
      <span className="shrink-0 text-[11px] text-faint tabular-nums">{row.side}</span>
    </motion.li>
  );
}

/* ---- The history ----------------------------------------------------------- */

const HISTORY: [string, { agent: AgentId; title: string; status: PaneStatus; what: string; said?: string; when: string; seen?: boolean }[]][] = [
  [
    "Since you were last here",
    [
      { agent: "claude", title: "Persist queue", status: "waiting", what: "Asked for input after 6m · keel / api", said: "Writes are coalesced, but a rejected invoke drops the batch.", when: "just now" },
      { agent: "opencode", title: "Plugin bump", status: "failed", what: "Stopped on an error after 2m · keel / infra", when: "2m ago" },
      { agent: "pi", title: "Lint rules", status: "done", what: "Finished after 12m · keel / web", said: "All 212 rules pass; two were renamed.", when: "3m ago" },
    ],
  ],
  [
    "Earlier",
    [
      { agent: "codex", title: "Retry writes", status: "done", what: "Finished after 9m · keel / api", when: "40m ago", seen: true },
    ],
  ],
];

function HistoryList() {
  return (
    <motion.div
      key="history"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      transition={{ duration: 0.3 }}
    >
      {HISTORY.map(([title, entries]) => (
        <section key={title} className="mb-2">
          <h4 className="px-2 pt-1.5 pb-1 text-[10.5px] font-medium tracking-[0.06em] text-faint uppercase">
            {title} · {entries.length}
          </h4>
          <ul className="flex flex-col gap-0.5">
            {entries.map((e) => (
              <li key={e.title} className="flex items-center gap-2.5 rounded-[8px] px-2 py-1.5">
                <StatusDot status={e.status} />
                <AgentMark agent={e.agent} size={16} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className={`truncate text-[13px] ${e.seen ? "text-dim" : "text-ink"}`}>{e.title}</span>
                  <span className="truncate text-[11px] text-faint">{e.what}</span>
                  {e.said ? <span className="truncate text-[11px] text-faint">{e.said}</span> : null}
                </span>
                <span className="shrink-0 text-[11px] text-faint">{e.when}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </motion.div>
  );
}

/* ---- The board window ------------------------------------------------------ */

function Tab({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span
      className={`flex h-6 items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-medium transition-colors duration-300 ${
        on ? "bg-veil-2 text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]" : "text-faint"
      }`}
    >
      {children}
    </span>
  );
}

function BoardWindow({ step, tick }: { step: number; tick: number }) {
  const history = step < AGENTS_TAB;
  const answered = step >= SENT;
  const needs = answered ? NEEDS : [CLAUDE_ASKING, ...NEEDS];
  const working = answered ? [CLAUDE_WORKING, ...WORKING] : WORKING;
  const groups: [string, Row[]][] = [
    ["Waiting on you", needs],
    ["Working", working],
  ];
  return (
    <div className="w-full overflow-hidden rounded-[12px] bg-chrome shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.08),0_30px_70px_-30px_rgba(0,0,0,1)]">
      <div className="flex h-[38px] items-center gap-2 border-b border-line pr-1 pl-3 text-faint">
        <span className="text-dim">
          <KeelMark size={12} />
        </span>
        <Tab on={!history}>Agents</Tab>
        <Tab on={history}>
          History
          {history ? (
            <span className="rounded-full bg-veil-3 px-1.5 text-[10px] leading-4 text-ink tabular-nums">3</span>
          ) : null}
        </Tab>
        <span className="ml-auto flex items-center">
          <span className="grid size-7 place-items-center"><Pin size={12} /></span>
          <span className="grid size-7 place-items-center"><Minus size={12} /></span>
          <span className="grid size-7 place-items-center"><X size={13} /></span>
        </span>
      </div>
      <div className="h-[436px] p-2">
        <AnimatePresence mode="wait" initial={false}>
          {history ? (
            <HistoryList />
          ) : (
            <motion.div
              key="agents"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.3 }}
            >
              <LayoutGroup>
                {groups.map(([title, rows]) => (
                  <section key={title} className="mb-2">
                    <h4 className="px-2 pt-1.5 pb-1 text-[10.5px] font-medium tracking-[0.06em] text-faint uppercase">
                      {title} · {rows.length}
                    </h4>
                    <ul className="flex flex-col gap-0.5">
                      {rows.map((row) => (
                        <BoardRow
                          key={row.id}
                          row={row}
                          tick={tick}
                          hovered={row.id === "claude" && step >= HOVER && step < CLOSE}
                        />
                      ))}
                    </ul>
                  </section>
                ))}
              </LayoutGroup>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

/* ---- The peek -------------------------------------------------------------- */

const ASKING_SCREEN = [
  "● Writes are coalesced, but a rejected invoke",
  "  drops the batch.",
  "",
  "● Update(src/lib/persistQueue.ts)",
  " Do you want to make this edit to persistQueue.ts?",
  " ❯ 1. Yes",
  "   2. Yes, allow all edits during this session",
  "   3. No, and tell Claude what to do differently",
];

const WORKING_SCREEN = [
  "● Writes are coalesced, but a rejected invoke",
  "  drops the batch.",
  "",
  "● Update(src/lib/persistQueue.ts)",
  "  ⎿  Updated with 4 additions and 1 removal",
  "",
  "● Running the tests next.",
  "✻ Wiring the retry… (6s · esc to interrupt)",
];

const KEYS = ["Enter", "Esc", "↑", "↓", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

function Peek({ step }: { step: number }) {
  const answered = step >= SENT;
  const screen = answered ? WORKING_SCREEN : ASKING_SCREEN;
  const accent = AGENTS.claude.accent;
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96, y: -4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.15 } }}
      transition={{ duration: 0.25, ease: EASE }}
      style={{ transformOrigin: "0% 0%" }}
      className="flex w-full flex-col overflow-hidden rounded-[12px] bg-raised shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.12),0_24px_60px_-18px_rgba(0,0,0,1)]"
    >
      <div className="flex items-center gap-2.5 px-3 pt-2.5 pb-2">
        <AgentMark agent="claude" size={20} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13px] text-ink">Persist queue</span>
          <span className="truncate text-[11px] text-faint">keel / api</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-dim">
          <StatusDot status={answered ? "working" : "waiting"} />
          {answered ? "Working" : "Needs input"}
        </span>
      </div>
      <div className="mx-2 rounded-[8px] bg-[#111] px-2.5 py-2 font-mono text-[10.5px] leading-[1.45] text-dim">
        {screen.map((l, i) => (
          <div
            key={i}
            className="overflow-hidden text-ellipsis whitespace-pre"
            style={
              l.includes("❯")
                ? { color: accent }
                : l.startsWith("✻")
                  ? { color: accent }
                  : l.startsWith("●")
                    ? { color: "var(--k-text)" }
                    : undefined
            }
          >
            {l || " "}
          </div>
        ))}
      </div>
      <div className="flex items-start gap-2 px-3 pt-2 pb-2.5">
        {answered ? (
          <span className="flex-1 pt-1 text-[11px] text-dim">Sent.</span>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="flex h-7 items-center gap-2 rounded-[7px] bg-black/30 px-2 text-[11.5px] text-faint shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]">
              <CornerDownLeft size={12} className="shrink-0" />
              <span className="truncate">Type an answer, or Enter to accept</span>
            </span>
            <span className="flex flex-wrap gap-1">
              {KEYS.map((k) => {
                const lit = k === "1" && step >= PRESS;
                return (
                  <span
                    key={k}
                    className={`grid h-5 min-w-5 place-items-center rounded-[5px] px-1 text-[10px] tabular-nums transition-all duration-150 ${
                      lit
                        ? "translate-y-px bg-ink text-black shadow-[0_0_16px_rgba(255,255,255,0.3)]"
                        : "bg-[linear-gradient(#262626,#1a1a1a)] text-dim shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_1px_0_#050505]"
                    }`}
                  >
                    {k}
                  </span>
                );
              })}
            </span>
          </div>
        )}
        <span className="flex h-7 shrink-0 items-center gap-1 rounded-full bg-ink pr-2 pl-2.5 text-[11px] font-medium text-black">
          Go to it
          <ArrowUpRight size={11} />
        </span>
      </div>
    </motion.div>
  );
}

/* ---- The island on the main window ---------------------------------------- */

function pill(status: "waiting" | "failed"): CSSProperties {
  const color = STATUS_COLOR[status];
  return { color, background: `color-mix(in srgb, ${color} 15%, transparent)` };
}

function MainBar({ step }: { step: number }) {
  const away = step < AGENTS_TAB;
  const answered = step >= SENT;
  return (
    <div className="relative flex h-10 items-center rounded-[12px] bg-chrome px-3 text-[12px] shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.08)]">
      <span className="hidden items-center gap-2 text-ink sm:flex">
        <KeelMark size={12} />
        <span className="font-medium">Keel</span>
      </span>
      <div className="absolute inset-y-0 left-1/2 flex -translate-x-1/2 items-center">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={away ? "away" : answered ? "rest-2" : "rest-3"}
            initial={{ opacity: 0, y: 6, filter: "blur(3px)" }}
            animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: -6, filter: "blur(3px)" }}
            transition={{ duration: 0.26 }}
            className="flex h-[26px] items-center gap-1.5 rounded-full bg-[#1f1f1f] px-2.5 text-[10px] whitespace-nowrap shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_0_0_1px_rgba(255,255,255,0.05)] sm:gap-2 sm:px-3 sm:text-[12px]"
          >
            {away ? (
              <>
                <span className="text-faint">While you were away</span>
                {(
                  [
                    ["waiting", "1 needs you"],
                    ["failed", "1 failed"],
                    ["done", "1 finished"],
                  ] as const
                ).map(([status, text]) => (
                  <span key={status} className="flex items-center gap-1.5 font-medium text-ink">
                    <StatusDot status={status} />
                    {text}
                  </span>
                ))}
              </>
            ) : (
              <>
                <span className="text-dim">keel</span>
                <span aria-hidden className="h-3 w-px bg-white/15" />
                <span className="text-faint">api</span>
                <span
                  className="-mr-2 flex h-[18px] items-center gap-1.5 rounded-full pr-2 pl-1.5 text-[11px] font-semibold tabular-nums"
                  style={pill(answered ? "failed" : "waiting")}
                >
                  <StatusDot status={answered ? "failed" : "waiting"} />
                  {answered ? 2 : 3}
                </span>
              </>
            )}
          </motion.span>
        </AnimatePresence>
      </div>
    </div>
  );
}

/* ---- The section ------------------------------------------------------------ */

function Scene({ step, tick }: { step: number; tick: number }) {
  const peeking = step >= PEEK && step < CLOSE;
  return (
    <div className="relative w-full max-w-[800px]">
      <MainBar step={step} />
      <div className="relative mt-4">
        <div className="w-full md:w-[330px]">
          <BoardWindow step={step} tick={tick} />
        </div>
        {/* A popover from the row: beside the board, or over it on a phone. */}
        <div className="absolute top-[118px] right-2 left-2 md:top-[78px] md:right-0 md:left-[342px] md:max-w-[450px]">
          <AnimatePresence>{peeking ? <Peek key="peek" step={step} /> : null}</AnimatePresence>
        </div>
      </div>
    </div>
  );
}

export function Board() {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.35 });
  const reduce = useReducedMotion();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!inView || reduce) return;
    const id = setInterval(() => setTick((t) => t + 1), STEP_MS);
    return () => clearInterval(id);
  }, [inView, reduce]);

  const step = reduce ? STILL : tick % STEPS;

  return (
    <MotionConfig reducedMotion="user">
      <section id="board" className="relative py-24 sm:py-36">
        <Container>
          <div className="grid gap-10 md:grid-cols-12">
            <Heading className="md:col-span-7">Answer an agent without going there.</Heading>
            <p className="max-w-[30rem] text-[18px] leading-[1.65] text-dim md:col-span-5 md:self-end">
              The agent board lists every agent in every window and what each
              one is doing right now. Rest on one that is asking something and
              answer it from there; the deck you were in stays put.
            </p>
          </div>

          <div ref={ref} className="mt-16 grid grid-cols-1 items-center gap-14 lg:mt-24 lg:grid-cols-12">
            <ul className="grid gap-8 sm:grid-cols-2 lg:col-span-4 lg:grid-cols-1">
              {POINTS.map((point, i) => (
                <motion.li
                  key={point.title}
                  initial={{ opacity: 0, y: 18 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, amount: 0.6 }}
                  transition={{ duration: 0.7, ease: EASE, delay: i * 0.08 }}
                  className="flex gap-4"
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-raised text-ink shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.06)]">
                    {point.icon}
                  </span>
                  <span>
                    <span className="block text-[17px] font-[700] tracking-[-0.01em]">{point.title}</span>
                    <span className="mt-1 block text-[15px] leading-[1.6] text-dim">{point.body}</span>
                  </span>
                </motion.li>
              ))}
            </ul>

            <div className="relative flex flex-col items-center gap-6 lg:col-span-8">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(50%_50%_at_50%_50%,rgba(255,255,255,0.06),transparent_100%)]"
              />
              <Scene step={step} tick={tick} />
              <span className="text-center text-[13px] text-faint">
                The board is a window of its own: keep it on a side monitor, on top of everything.
              </span>
            </div>
          </div>
        </Container>
      </section>
    </MotionConfig>
  );
}
