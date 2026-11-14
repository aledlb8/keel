"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { KeyHopper, type Held } from "./crew/KeyHopper";
import { Container, Heading, Kbd } from "./ui";

type Combo = { keys: string[]; match: (e: KeyboardEvent) => boolean };

const mod = (e: KeyboardEvent) => e.ctrlKey || e.metaKey;
const key = (e: KeyboardEvent, k: string) => e.key.toLowerCase() === k;
const digit = (e: KeyboardEvent) => /^Digit[1-9]$/.test(e.code);
const arrow = (e: KeyboardEvent) => /^Arrow/.test(e.key);
/** Ctrl and Shift with a letter, and nothing else. */
const ctrlShift = (e: KeyboardEvent, k: string) => mod(e) && e.shiftKey && !e.altKey && key(e, k);

/* The app's defaults (src/lib/keymap.ts), the ones a day of work runs on. */
const SHORTCUTS: { action: string; combos: Combo[] }[] = [
  {
    action: "Go to a terminal, deck, project, file or action",
    combos: [{ keys: ["Ctrl", "P"], match: (e) => mod(e) && !e.shiftKey && key(e, "p") }],
  },
  { action: "Next waiting agent", combos: [{ keys: ["F8"], match: (e) => e.key === "F8" && !e.shiftKey && !mod(e) }] },
  { action: "Go back to where you were", combos: [{ keys: ["Shift", "F8"], match: (e) => e.key === "F8" && e.shiftKey && !mod(e) }] },
  {
    action: "Peek at an agent from the board or Ctrl+P",
    combos: [{ keys: ["Ctrl", "Space"], match: (e) => mod(e) && !e.shiftKey && e.code === "Space" }],
  },
  { action: "Add terminals", combos: [{ keys: ["Ctrl", "T"], match: (e) => mod(e) && !e.shiftKey && key(e, "t") }] },
  { action: "Close the focused pane", combos: [{ keys: ["Ctrl", "W"], match: (e) => mod(e) && !e.shiftKey && key(e, "w") }] },
  { action: "Reopen the closed pane", combos: [{ keys: ["Ctrl", "Shift", "T"], match: (e) => ctrlShift(e, "t") }] },
  { action: "Send the selected lines to an agent", combos: [{ keys: ["Ctrl", "Shift", "A"], match: (e) => ctrlShift(e, "a") }] },
  { action: "Send a message when the agent finishes", combos: [{ keys: ["Ctrl", "Shift", "L"], match: (e) => ctrlShift(e, "l") }] },
  { action: "Send one prompt to several panes", combos: [{ keys: ["Ctrl", "Shift", "M"], match: (e) => ctrlShift(e, "m") }] },
  { action: "Overview of every deck", combos: [{ keys: ["Ctrl", "O"], match: (e) => mod(e) && key(e, "o") }] },
  { action: "Jump to a deck", combos: [{ keys: ["Ctrl", "1…9"], match: (e) => mod(e) && !e.altKey && digit(e) }] },
  { action: "Jump to a project in the sidebar", combos: [{ keys: ["Alt", "1…9"], match: (e) => e.altKey && !mod(e) && digit(e) }] },
  {
    action: "Focus the pane that way",
    combos: [{ keys: ["Alt", "←/→/↑/↓"], match: (e) => e.altKey && !mod(e) && !e.shiftKey && arrow(e) }],
  },
  {
    action: "Split right, split down",
    combos: [
      { keys: ["Ctrl", "Shift", "D"], match: (e) => ctrlShift(e, "d") },
      { keys: ["Ctrl", "Shift", "S"], match: (e) => ctrlShift(e, "s") },
    ],
  },
  { action: "Fullscreen the focused pane", combos: [{ keys: ["F11"], match: (e) => e.key === "F11" }] },
  {
    action: "Send the deck to the next screen",
    combos: [{ keys: ["Ctrl", "Alt", "Shift", "←/→"], match: (e) => mod(e) && e.altKey && e.shiftKey && arrow(e) }],
  },
  { action: "Find in files", combos: [{ keys: ["Ctrl", "Shift", "F"], match: (e) => ctrlShift(e, "f") }] },
  { action: "Open preferences", combos: [{ keys: ["Ctrl", ","], match: (e) => mod(e) && e.key === "," }] },
  {
    // By the character typed, on any layout, as the app reads them.
    action: "Terminal text larger, smaller",
    combos: [
      { keys: ["Ctrl", "+"], match: (e) => mod(e) && !e.altKey && (e.key === "=" || e.key === "+") },
      { keys: ["Ctrl", "−"], match: (e) => mod(e) && !e.altKey && (e.key === "-" || e.key === "_") },
    ],
  },
];

const CHORDS = SHORTCUTS.map((s) => s.combos.map((c) => c.keys.length));

export function Keys() {
  const [lit, setLit] = useState<string | null>(null);
  // A mini Claude presses chords too, and steps back whenever you press one.
  const [held, setHeld] = useState<Held | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const quietUntil = useRef(0);
  const onHold = useCallback((h: Held | null) => setHeld(h), []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea")) return;
      for (const s of SHORTCUTS) {
        s.combos.forEach((c, i) => {
          if (c.match(e)) {
            quietUntil.current = Date.now() + 2600;
            setHeld(null);
            setLit(`${s.action}:${i}`);
            clearTimeout(timer);
            timer = setTimeout(() => setLit(null), 700);
          }
        });
      }
    };
    window.addEventListener("keydown", on);
    return () => {
      window.removeEventListener("keydown", on);
      clearTimeout(timer);
    };
  }, []);

  return (
    <section id="keys" className="relative py-24 sm:py-36">
      <Container>
        <div className="grid gap-10 md:grid-cols-12">
          <Heading className="md:col-span-7">Every move has a key.</Heading>
          <p className="max-w-[30rem] text-[18px] leading-[1.65] text-dim md:col-span-5 md:self-end">
            Most of the work happens from the keyboard, so focus is always
            visible and every action is a keystroke away. Press one. The ones
            your browser lets through light up.
          </p>
        </div>

        <div ref={list} className="relative mt-16 grid gap-x-16 md:grid-cols-2 lg:mt-24">
          {SHORTCUTS.map((s, row) => {
            const pressed = (i: number, k: number) =>
              lit === `${s.action}:${i}` || (held?.row === row && held.combo === i && k < held.count);
            const active =
              lit?.startsWith(`${s.action}:`) ||
              (held?.row === row && held.count === s.combos[held.combo]!.keys.length);
            return (
              <div
                key={s.action}
                className={`flex items-center justify-between gap-6 border-t border-white/[0.07] py-5 transition-colors duration-300 ${active ? "text-ink" : "text-dim"}`}
              >
                <span className="text-[16px]">{s.action}</span>
                <span className="flex shrink-0 items-center gap-3">
                  {s.combos.map((c, i) => (
                    <span key={i} className="flex items-center gap-1.5">
                      {c.keys.map((k, j) => (
                        <span key={k} data-key={`${row}:${i}:${j}`} className="inline-flex">
                          <Kbd lit={pressed(i, j)}>{k}</Kbd>
                        </span>
                      ))}
                    </span>
                  ))}
                </span>
              </div>
            );
          })}
          <KeyHopper container={list} chords={CHORDS} onHold={onHold} quietUntil={quietUntil} />
        </div>
        <div className="border-t border-white/[0.07] pt-6">
          <p className="max-w-[44rem] text-[15px] leading-[1.6] text-faint">
            These are the defaults. Every one but Ctrl+Space and the text-size
            keys can be rebound under Help › Keyboard shortcuts.
          </p>
        </div>
      </Container>
    </section>
  );
}
