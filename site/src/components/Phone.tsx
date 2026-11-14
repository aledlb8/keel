"use client";

import { AnimatePresence, MotionConfig, motion, useInView, useReducedMotion } from "motion/react";
import { Gauge, MessagesSquare, Mic, MousePointerClick, UserRound } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { AGENTS, AgentMark, KeelMark, StatusDot, gridRects, type AgentId, type PaneStatus } from "./marks";
import { Container, Heading } from "./ui";

const EASE = [0.22, 1, 0.36, 1] as const;

/*
 * One scripted exchange, a step every STEP_MS:
 *   a voice note goes out, its transcript comes back, and the main agent
 *   starts Codex in Keel. Codex stops on a permission menu; the question
 *   reaches the phone as buttons, one tap answers it in the pane, and when
 *   Codex finishes the phone hears about it. Then a usage warning.
 */
const STEP_MS = 1150;
const STEPS = 17;
const OPENED = 4;
const STARTED = 5;
const ASKS = 7;
const ASKED = 8;
const TAP = 10;
const ANSWERED = 11;
const DONE = 13;
const LIMIT = 14;
/** Without motion: the question on the phone, waiting for its tap. */
const STILL = 9;

const POINTS: { icon: ReactNode; title: string; body: string }[] = [
  {
    icon: <UserRound size={16} />,
    title: "Your agent, your login",
    body: "Claude Code, Codex, opencode, Pi or Grok Build answers, with the account it already uses on this PC.",
  },
  {
    icon: <MousePointerClick size={16} />,
    title: "One tap to answer",
    body: "When an agent in Keel stops on a menu, the question comes to your phone as buttons. Tap one and it is picked in that pane; answer it in Keel first and the buttons go.",
  },
  {
    icon: <MessagesSquare size={16} />,
    title: "It reads the real conversation",
    body: "Ask what an agent did and it reads that agent's own record of the chat, not just its screen. It can list what changed, or hand the pane to another agent.",
  },
  {
    icon: <Gauge size={16} />,
    title: "Warned before a limit",
    body: "“Claude Code (Work) has used 92% of its 5-hour limit. Resets today at 14:30.” Once per window, with a switch to turn it off.",
  },
  {
    icon: <Mic size={16} />,
    title: "Talk, show, or stay at the desk",
    body: "Voice notes are transcribed on your PC with Whisper, screenshots arrive as images, and a one-time code pairs the bot. Or skip the phone and talk to it in Keel.",
  },
];

/** Codex's own menu, as the main agent relays it. */
const OPTIONS = ["Yes, proceed", "Yes, and don't ask again for this command", "No, and tell Codex what to do differently"];

function Wave({ playing }: { playing: boolean }) {
  const bars = [5, 9, 14, 8, 16, 11, 6, 13, 17, 9, 12, 7, 15, 10, 6, 11, 8, 5];
  return (
    <span className="flex h-5 items-center gap-[2px]" aria-hidden>
      {bars.map((h, i) => (
        <motion.span
          key={i}
          className="w-[2px] rounded-full bg-ink/70"
          initial={false}
          animate={{ height: playing ? [h * 0.5, h, h * 0.7] : h }}
          transition={playing ? { duration: 0.6, repeat: Infinity, repeatType: "mirror", delay: i * 0.04 } : { duration: 0.2 }}
        />
      ))}
    </span>
  );
}

function Bubble({ from, children }: { from: "me" | "bot"; children: ReactNode }) {
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 10, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      transition={{ duration: 0.4, ease: EASE }}
      className={`max-w-[86%] shrink-0 rounded-[16px] px-3 py-2 text-[13px] leading-[1.45] ${
        from === "me"
          ? "self-end rounded-br-[5px] bg-veil-3 text-ink"
          : "self-start rounded-bl-[5px] bg-raised text-ink/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]"
      }`}
    >
      {children}
    </motion.div>
  );
}

/** The relayed question: Telegram's inline buttons under it, until it is answered. */
function Question({ step }: { step: number }) {
  const answered = step >= ANSWERED;
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 10, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      transition={{ duration: 0.4, ease: EASE }}
      className="flex w-[86%] shrink-0 flex-col gap-1 self-start"
    >
      <div className="rounded-[16px] rounded-bl-[5px] bg-raised px-3 py-2 text-[13px] leading-[1.45] text-ink/90 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
        <b className="font-semibold text-ink">Codex</b> wants to run{" "}
        <code className="font-mono text-[12px] text-ink">pnpm test login</code>. Allow it?
        {answered ? (
          <span className="mt-1.5 block">
            <i className="text-dim">You chose:</i> <b className="font-semibold text-ink">{OPTIONS[0]}</b>
          </span>
        ) : null}
      </div>
      <AnimatePresence initial={false}>
        {!answered &&
          OPTIONS.map((option, i) => (
            <motion.span
              key={option}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 28 }}
              exit={{ opacity: 0, height: 0, transition: { duration: 0.2 } }}
              transition={{ duration: 0.3, delay: i * 0.05 }}
              className={`flex items-center justify-center overflow-hidden rounded-[9px] px-2 text-[11.5px] transition-colors duration-150 ${
                i === 0 && step >= TAP ? "bg-ink text-black" : "bg-veil-2 text-ink"
              }`}
            >
              <span className="truncate">{option}</span>
            </motion.span>
          ))}
      </AnimatePresence>
    </motion.div>
  );
}

function PhoneChat({ step }: { step: number }) {
  const typing = (step >= 3 && step < STARTED) || (step >= ASKS && step < ASKED) || (step >= ANSWERED && step < DONE);
  return (
    <div className="relative mx-auto w-[300px] shrink-0 rounded-[40px] bg-[#0d0d0d] p-[9px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.09),0_40px_90px_-30px_rgba(0,0,0,1)]">
      <div className="flex h-[560px] flex-col overflow-hidden rounded-[32px] bg-void">
        <div className="relative z-10 flex items-center gap-2.5 border-b border-line bg-void px-4 pt-7 pb-3">
          <span className="grid size-8 place-items-center rounded-full bg-raised text-ink shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]">
            <KeelMark size={14} />
          </span>
          <span className="flex flex-col leading-tight">
            <span className="text-[13px] font-semibold text-ink">Keel</span>
            <span className="text-[11px] text-faint">{typing ? "typing…" : "bot"}</span>
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col justify-end gap-2 overflow-hidden px-3 pb-4">
          <AnimatePresence initial={false}>
            {step >= 1 && (
              <Bubble key="voice" from="me">
                <span className="flex items-center gap-2.5">
                  <span className="grid size-6 place-items-center rounded-full bg-ink text-black">
                    <Mic size={12} />
                  </span>
                  <Wave playing={step === 1} />
                  <span className="text-[11px] text-dim tabular-nums">0:04</span>
                </span>
              </Bubble>
            )}
            {step >= 2 && (
              <Bubble key="heard" from="bot">
                <span className="text-dim">Heard: </span>
                <span className="italic">“In keel, have Codex fix the flaky login test.”</span>
              </Bubble>
            )}
            {step >= STARTED && (
              <Bubble key="started" from="bot">
                Started <b className="font-semibold text-ink">Codex</b> in keel. I&apos;ll tell you when it&apos;s done.
              </Bubble>
            )}
            {step >= ASKED && <Question key="ask" step={step} />}
            {step >= DONE && (
              <Bubble key="done" from="bot">
                <b className="font-semibold text-ink">Codex finished:</b> it fixed a race in{" "}
                <code className="font-mono text-[12px] text-ink">login.spec.ts</code>; all 48 tests pass.
              </Bubble>
            )}
            {step >= LIMIT && (
              <Bubble key="limit" from="bot">
                Claude Code (Work) has used 92% of its 5-hour limit. Resets today at 14:30.
              </Bubble>
            )}
          </AnimatePresence>
        </div>

        <div className="mx-3 mb-4 flex h-10 shrink-0 items-center gap-2 rounded-full bg-slab px-4 text-[12px] text-faint shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]">
          Message
          <Mic size={14} className="ml-auto" />
        </div>
      </div>
    </div>
  );
}

/** The same moment in Keel: a pane opens for Codex, asks, works, and finishes. */
function DeckMirror({ step }: { step: number }) {
  const codexOpen = step >= OPENED;
  const codexStatus: PaneStatus =
    step >= DONE ? "done" : step >= ASKS && step < ANSWERED ? "waiting" : codexOpen ? "working" : "idle";
  const panes: [AgentId, PaneStatus][] = [
    ["claude", "idle"],
    ["shell", "idle"],
    ...(codexOpen ? ([["codex", codexStatus]] as [AgentId, PaneStatus][]) : []),
  ];
  const rects = gridRects(panes.length, 100, 100, 2.4);
  const spin = AGENTS.codex.spinner;
  const busy = (step >= 3 && step < STARTED) || (step >= ASKS && step < ASKED) || (step >= TAP && step < ANSWERED);

  return (
    <div className="w-full max-w-[440px] rounded-[14px] bg-chrome p-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_0_0_1px_rgba(255,255,255,0.08),0_30px_70px_-30px_rgba(0,0,0,1)]">
      <div className="mb-2 flex items-center gap-2 px-1.5 pt-0.5 text-[11px] text-faint">
        <KeelMark size={11} />
        <span className="text-dim">keel</span>
        <span className="ml-auto flex items-center gap-1.5 rounded-full px-2 py-0.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]">
          <StatusDot status={busy ? "working" : "done"} size={5} />
          Telegram
        </span>
      </div>
      <div className="relative aspect-[16/10] rounded-[10px] bg-void">
        {panes.map(([agent, status], i) => {
          const r = rects[i]!;
          return (
            <motion.div
              key={agent}
              layout
              initial={{ opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ type: "spring", stiffness: 260, damping: 30 }}
              className="absolute flex flex-col gap-1.5 overflow-hidden rounded-[7px] bg-slab p-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_0_0_1px_rgba(255,255,255,0.05)]"
              style={{ left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` }}
            >
              <span className="flex items-center gap-1.5 text-[10.5px] text-dim">
                <AgentMark agent={agent} size={13} />
                <span className="truncate">{AGENTS[agent].name}</span>
                <span className="ml-auto flex">
                  <StatusDot status={status} size={5} />
                </span>
              </span>
              {agent === "codex" ? (
                <span className="font-mono text-[10px] leading-[1.6] text-faint">
                  <span className="block truncate text-ink/80">› fix the flaky login test</span>
                  {status === "waiting" ? (
                    <>
                      <span className="block truncate text-ink/85">Run pnpm test login?</span>
                      <span className="block truncate" style={{ color: AGENTS.codex.accent }}>
                        › 1. Yes, proceed
                      </span>
                    </>
                  ) : status === "working" ? (
                    <span className="block" style={{ color: AGENTS.codex.accent }}>
                      {spin[step % spin.length]} {step >= ANSWERED ? "Running tests…" : "Reading login.spec.ts…"}
                    </span>
                  ) : (
                    <span className="block text-done">✓ 48 passed</span>
                  )}
                </span>
              ) : (
                <>
                  <span className="h-[3px] w-3/4 rounded-full bg-white/[0.07]" />
                  <span className="h-[3px] w-1/2 rounded-full bg-white/[0.05]" />
                  <span className="h-[3px] w-2/3 rounded-full bg-white/[0.05]" />
                </>
              )}
            </motion.div>
          );
        })}
      </div>
    </div>
  );
}

export function Phone() {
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
      <section id="phone" className="relative py-24 sm:py-36">
        <Container>
          <div className="grid gap-10 md:grid-cols-12">
            <Heading className="md:col-span-7">Keep working from your phone.</Heading>
            <p className="max-w-[30rem] text-[18px] leading-[1.65] text-dim md:col-span-5 md:self-end">
              Pick a main agent and talk to it on Telegram. It sees every project
              and pane, works in your repos, starts other agents in Keel, passes
              you their questions, and messages you when they finish.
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

            <div className="relative flex flex-col items-center gap-10 lg:col-span-8 lg:flex-row lg:justify-center lg:gap-12">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(50%_50%_at_50%_50%,rgba(255,255,255,0.06),transparent_100%)]"
              />
              <PhoneChat step={step} />
              <div className="flex w-full flex-col items-center gap-3 lg:w-auto lg:flex-1">
                <DeckMirror step={step} />
                <span className="text-center text-[13px] text-faint">The same moment, in Keel on your desk.</span>
              </div>
            </div>
          </div>
        </Container>
      </section>
    </MotionConfig>
  );
}
