"use client";

import { useInView } from "motion/react";
import { Volume2 } from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";

import { Painter } from "./crew/Painter";
import { AGENTS, AGENT_ORDER, AgentMark, StatusDot, type AgentId, type PaneStatus } from "./marks";
import { playTone, type Tone } from "./tones";
import { Container, Heading, Kbd } from "./ui";

/* In the order F8 visits the three that need you: a question, a failure, a finish. */
const STATES: { status: PaneStatus; name: string; body: string; tone?: Tone; span: string }[] = [
  {
    status: "working",
    name: "Working",
    body: "Mid-turn. Its row on the board says what it is on, “Running pnpm check”, and for how long.",
    span: "md:col-span-2 lg:col-span-1",
  },
  {
    status: "waiting",
    name: "Needs input",
    body: "Blocked on a question or a permission until you answer. The one mark drawn as a ring.",
    tone: "waiting",
    span: "md:col-span-2 lg:col-span-1",
  },
  {
    status: "failed",
    name: "Failed",
    body: "Its turn stopped on an error, a usage limit say. Claude Code and opencode report it, Grok off Windows. Red until you go back.",
    tone: "failed",
    span: "md:col-span-2 lg:col-span-1",
  },
  {
    status: "done",
    name: "Done",
    body: "Finished while you were looking somewhere else. Green until you go and see.",
    tone: "done",
    span: "md:col-span-3 lg:col-span-1",
  },
  {
    status: "idle",
    name: "Idle",
    body: "At rest, or it finished in the pane you were already watching. That was never news.",
    span: "md:col-span-3 lg:col-span-1",
  },
];

const TONE_WORDS: Record<Tone, string> = {
  waiting: "Two rising taps",
  failed: "A falling tone",
  done: "A rising chime",
};

export function Agents() {
  const ref = useRef<HTMLDivElement>(null);
  const names = useRef<HTMLParagraphElement>(null);
  const inView = useInView(ref, { amount: 0.4 });
  const [auto, setAuto] = useState(0);
  const [hover, setHover] = useState<AgentId | null>(null);

  useEffect(() => {
    if (!inView || hover) return;
    const id = setInterval(() => setAuto((n) => (n + 1) % AGENT_ORDER.length), 1500);
    return () => clearInterval(id);
  }, [inView, hover]);

  // A mini Claude paints each name in turn; the colour comes with its brush.
  // Hovering a name lights it at once, and the painter runs after.
  const target = hover ?? (inView ? AGENT_ORDER[auto]! : null);
  const [painted, setPainted] = useState<AgentId | null>(null);
  const onPainted = useCallback((id: string) => setPainted(id as AgentId), []);
  const lit = hover ?? (inView ? painted : null);

  return (
    <section id="agents" className="relative py-24 sm:py-36">
      <Container>
        <div className="grid gap-10 md:grid-cols-12">
          <Heading className="md:col-span-7">The only colour in Keel is information.</Heading>
          <p className="max-w-[30rem] text-[18px] leading-[1.65] text-dim md:col-span-5 md:self-end">
            The chrome is pure graphite. Colour answers two questions: which
            agent is this, and what is it doing? Everything else stays out of
            the way, so ten panes still read at a glance.
          </p>
        </div>

        <div ref={ref} className="mt-20 sm:mt-28">
          <p className="mb-6 text-[15px] text-faint">
            Which agent. Keel runs the CLIs you already have installed:
          </p>
          <p
            ref={names}
            className="relative text-[clamp(2rem,5.4vw,5.25rem)] leading-[1.08] font-[800] tracking-[-0.035em] [font-stretch:112%]"
            onPointerLeave={() => setHover(null)}
          >
            {AGENT_ORDER.map((id, i) => {
              const on = lit === id;
              return (
                <Fragment key={id}>
                  <span
                    data-agent={id}
                    onPointerEnter={() => setHover(id)}
                    className="inline-flex cursor-default items-center gap-[0.22em] whitespace-nowrap transition-[color,text-shadow] duration-500"
                    style={{
                      color: on ? AGENTS[id].accent : "#2e2e2e",
                      textShadow: on
                        ? `0 0 60px color-mix(in srgb, ${AGENTS[id].accent} 45%, transparent)`
                        : "none",
                    }}
                  >
                    <AgentMark agent={id} variant="glyph" fluid />
                    <span>
                      <span data-cap>{AGENTS[id].name[0]}</span>
                      {AGENTS[id].name.slice(1)}
                    </span>
                  </span>
                  {i < AGENT_ORDER.length - 1 && <span className="text-[#1f1f1f]"> / </span>}
                </Fragment>
              );
            })}
            <Painter
              container={names}
              target={target}
              paint={target ? AGENTS[target].accent : AGENTS.claude.accent}
              onPainted={onPainted}
            />
          </p>
          <p className="mt-6 max-w-[42rem] text-[15px] leading-relaxed text-faint">
            Antigravity CLI (<code>agy</code>) uses your usual Google sign-in.
            Keel shows its model-group quotas and reset times alongside the other
            agents. Reopen its conversations with <code>/resume</code> in its terminal.
          </p>
          <p className="mt-6 max-w-[36rem] text-[15px] leading-[1.6] text-faint">
            Anything else goes in the catalogue with its own command, profiles,
            colour and discovery paths.
          </p>
        </div>

        <div className="mt-24 sm:mt-32">
          <p className="mb-8 text-[15px] text-faint">
            What it is doing. Five states, one mark each, and the three that need you each sound different:
          </p>
          <div className="grid gap-px overflow-hidden rounded-[16px] bg-white/[0.06] md:grid-cols-6 lg:grid-cols-5">
            {STATES.map((s) => (
              <div key={s.status} className={`flex flex-col gap-5 bg-ground p-8 lg:p-7 xl:p-8 ${s.span}`}>
                <div className="flex items-center gap-3.5">
                  <span className="relative grid size-5 shrink-0 place-items-center">
                    {s.status !== "idle" && (
                      <span
                        className={`absolute inset-0 rounded-full blur-md ${s.status === "working" ? "pulse-dot" : ""}`}
                        style={{
                          background: s.status === "failed" ? "var(--k-dead)" : `var(--k-${s.status})`,
                          opacity: s.status === "waiting" ? 0.45 : 0.6,
                        }}
                      />
                    )}
                    <StatusDot status={s.status} size={14} />
                  </span>
                  <span className="text-[26px] leading-none font-[750] tracking-[-0.02em] whitespace-nowrap [font-stretch:115%]">
                    {s.name}
                  </span>
                </div>
                <p className="max-w-[22rem] text-[15.5px] leading-[1.6] text-dim">{s.body}</p>
                {s.tone ? (
                  <button
                    type="button"
                    onClick={() => playTone(s.tone!)}
                    aria-label={`Play the ${s.name.toLowerCase()} tone`}
                    className="mt-auto flex h-8 w-fit items-center gap-2 rounded-full pr-3.5 pl-3 text-[13px] text-dim shadow-[inset_0_0_0_1px_rgba(255,255,255,0.1)] transition-colors hover:bg-veil-2 hover:text-ink"
                  >
                    <Volume2 size={14} />
                    {TONE_WORDS[s.tone]}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          <p className="mt-7 max-w-[46rem] text-[15px] leading-[2] text-faint">
            <span className="mr-2 inline-block align-middle">
              <Kbd>F8</Kbd>
            </span>
            visits them in that order, oldest first. Quiet mode holds the tones for
            an hour or until morning; the marks keep working.
          </p>
        </div>
      </Container>
    </section>
  );
}
