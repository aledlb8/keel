"use client";

import { useEffect, useRef, useState, type Dispatch } from "react";
import { Bell, BellOff, Maximize2, Minimize2, X } from "lucide-react";

import { AGENTS, AgentMark } from "../marks";
import {
  ANSWERS,
  CONTEXT_WINDOW,
  scriptFromPrompt,
  type Action,
  type Line,
  type Pane,
} from "./engine";

/** "64%", louder from 70%: a compact or hand-off is near. */
function ContextFill({ pane }: { pane: Pane }) {
  const window = CONTEXT_WINDOW[pane.agent];
  if (pane.context === null || !window) return null;
  const percent = Math.round(pane.context * 100);
  const high = pane.context >= 0.7;
  const used = Math.round((pane.context * window) / 1000);
  const title = `Context ${percent}% full: ${used}k of ${Math.round(window / 1000)}k tokens.${
    high ? " A compact or hand-off is near." : ""
  }`;
  return (
    <span
      role="note"
      title={title}
      aria-label={title}
      className={`ml-1 flex h-[18px] shrink-0 items-center text-[10.5px] tabular-nums ${
        high ? "rounded-[5px] bg-veil-2 px-1.5 font-medium text-ink" : "text-faint"
      }`}
    >
      {percent}%
    </span>
  );
}

function LineView({
  line,
  pane,
  onAnswer,
}: {
  line: Line;
  pane: Pane;
  onAnswer: (choice: number) => void;
}) {
  const info = AGENTS[pane.agent];
  switch (line.kind) {
    case "ask":
      // The CLI's own permission menu; only the live one can be answered.
      return (
        <div className="my-1.5 rounded-[6px] border border-white/15 px-3 py-2">
          <div className="text-ink">{line.text}</div>
          {ANSWERS.map((answer, i) => (
            <button
              key={answer}
              type="button"
              disabled={pane.status !== "waiting"}
              onClick={(e) => {
                e.stopPropagation();
                onAnswer(i);
              }}
              className="block w-full overflow-hidden text-left text-ellipsis whitespace-pre enabled:hover:text-ink"
              style={{ color: i === 0 ? info.accent : "var(--k-dim)" }}
            >
              {i === 0 ? "❯ " : "  "}
              {i + 1}. {answer}
            </button>
          ))}
        </div>
      );
    case "err":
      return <div className="py-0.5 text-dead">{line.text}</div>;
    case "banner":
      return (
        <div className="mb-3 inline-flex max-w-full flex-col gap-0.5 rounded-[6px] border border-white/15 px-3 py-2">
          <div className="flex items-center gap-2">
            <AgentMark agent={pane.agent} size={12} variant="glyph" />
            <span className="font-bold text-ink">{info.name}</span>
          </div>
          <div className="truncate text-faint">
            cwd <span className="text-dim">{line.text}</span>
          </div>
        </div>
      );
    case "user":
      return (
        <div className="-mx-3 my-1.5 bg-white/[0.06] px-3 py-1 text-ink">
          <span className="text-faint">› </span>
          {line.text}
        </div>
      );
    case "say":
      return (
        <div className="py-0.5 text-ink/90">
          <span className="text-ink">{info.bullet === "●" ? "● " : "  "}</span>
          {line.text}
        </div>
      );
    case "tool": {
      const [verb, ...rest] = line.text.split(" ");
      return (
        <div className="pt-1">
          <span style={{ color: info.accent }}>{info.bullet} </span>
          <span className="font-bold text-ink">{verb}</span>{" "}
          <span className="text-dim">{rest.join(" ")}</span>
        </div>
      );
    }
    case "detail":
      return <div className="text-faint">{"  ⎿  "}{line.text}</div>;
    case "add":
      return (
        <div className="ml-4 bg-[#4cc38a]/[0.09] px-1 whitespace-pre text-[#7fd9ad]">
          {line.text}
        </div>
      );
    case "del":
      return (
        <div className="ml-4 bg-[#ec5d5e]/[0.1] px-1 whitespace-pre text-[#f08d8d]">
          {line.text}
        </div>
      );
    case "ok":
      return <div className="py-0.5 text-done">{line.text}</div>;
    case "warn":
      return <div className="py-0.5 text-working">{line.text}</div>;
    case "cmd":
      return (
        <div className="pt-1">
          <span className="text-dim">keel</span>
          <span className="text-ink"> ❯ </span>
          <span className="text-ink">{line.text}</span>
        </div>
      );
    case "out":
    case "muted":
    default:
      return <div className="text-dim">{line.text}</div>;
  }
}

export function PaneView({
  pane,
  focused,
  now,
  seq,
  maximized,
  grab,
  dispatch,
}: {
  pane: Pane;
  focused: boolean;
  now: number;
  seq: number;
  maximized: boolean;
  /** Only take keyboard focus once the visitor has clicked into the demo. */
  grab: boolean;
  dispatch: Dispatch<Action>;
}) {
  const info = AGENTS[pane.agent];
  const [value, setValue] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const isShell = pane.agent === "shell";
  const working = pane.status === "working";
  const asking = pane.status === "waiting";
  const answer = (choice: number) => dispatch({ type: "answer", paneId: pane.id, choice });

  useEffect(() => {
    const el = body.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [pane.lines.length, working]);

  useEffect(() => {
    if (focused && grab) input.current?.focus({ preventScroll: true });
  }, [focused, grab]);

  const secs = Math.max(0, Math.floor((now - pane.startedAt) / 1000));
  const frame = info.spinner[Math.floor(now / 120) % info.spinner.length];

  const submit = () => {
    const text = value.trim();
    if (isShell) {
      dispatch({ type: "shell", paneId: pane.id, cmd: value });
    } else if (text && !working) {
      dispatch({ type: "start", paneId: pane.id, script: scriptFromPrompt(text, seq) });
    }
    setValue("");
  };

  return (
    <div
      onPointerDown={() => {
        if (!focused) dispatch({ type: "focus", paneId: pane.id });
      }}
      className="sheen flex h-full w-full flex-col overflow-hidden rounded-[10px] border bg-slab transition-[border-color] duration-200"
      style={{
        borderColor: focused ? "rgba(255,255,255,0.17)" : "rgba(255,255,255,0.05)",
      }}
    >
      {/* Header */}
      <div className="flex h-[30px] shrink-0 items-center gap-2 px-2.5">
        <AgentMark agent={pane.agent} size={16} />
        <span
          className={`shrink-0 text-[12px] font-medium ${focused ? "text-ink" : "text-dim"}`}
        >
          {info.name}
        </span>
        {!isShell && pane.title !== "New session" && (
          <span className="truncate text-[11px] text-faint">{pane.title}</span>
        )}
        <ContextFill pane={pane} />
        <div className="ml-auto flex shrink-0 items-center gap-0.5 text-faint">
          {!isShell && (
            <button
              type="button"
              aria-label={pane.muted ? "Unmute notifications" : "Mute notifications"}
              onClick={(e) => {
                e.stopPropagation();
                dispatch({ type: "mute", paneId: pane.id });
              }}
              className="grid size-6 place-items-center rounded-[5px] hover:bg-veil-2 hover:text-ink"
            >
              {pane.muted ? <BellOff size={12} /> : <Bell size={12} />}
            </button>
          )}
          <button
            type="button"
            aria-label={maximized ? "Restore pane" : "Maximize pane"}
            onClick={(e) => {
              e.stopPropagation();
              dispatch({ type: "maximize", paneId: maximized ? null : pane.id });
            }}
            className="grid size-6 place-items-center rounded-[5px] hover:bg-veil-2 hover:text-ink"
          >
            {maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            type="button"
            aria-label="Close pane"
            onClick={(e) => {
              e.stopPropagation();
              dispatch({ type: "close", paneId: pane.id });
            }}
            className="grid size-6 place-items-center rounded-[5px] hover:bg-veil-2 hover:text-ink"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Terminal */}
      <div
        className={`relative flex min-h-0 flex-1 flex-col font-mono text-[11.5px] leading-[17px] transition-opacity duration-300 ${focused ? "opacity-100" : "opacity-[0.82]"}`}
        onClick={() => input.current?.focus({ preventScroll: true })}
      >
        <div ref={body} className="term-scroll min-h-0 flex-1 overflow-y-auto px-3 pt-1 pb-2">
          {pane.lines.map((l) => (
            <LineView key={l.id} line={l} pane={pane} onAnswer={answer} />
          ))}
          {working && (
            <div className="pt-1.5" style={{ color: info.accent }}>
              <span className="inline-block w-[1.2em]">{frame}</span>
              {pane.verb}…{" "}
              <span className="text-faint">
                ({secs}s · esc to interrupt)
              </span>
            </div>
          )}
          {!working &&
            !asking &&
            pane.finishedIn !== null &&
            !isShell &&
            !["err", "warn"].includes(pane.lines[pane.lines.length - 1]?.kind ?? "") && (
            <div className="pt-1.5 text-faint">
              {info.spinner[4] ?? info.spinner[0]} Worked for {pane.finishedIn}s
            </div>
          )}
          {isShell && (
            <label className="flex items-center pt-1">
              <span className="text-dim">keel</span>
              <span className="text-ink">&nbsp;❯&nbsp;</span>
              <input
                ref={input}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                onFocus={() => !focused && dispatch({ type: "focus", paneId: pane.id })}
                onKeyDown={(e) => e.key === "Enter" && submit()}
                spellCheck={false}
                autoComplete="off"
                aria-label="Shell command"
                placeholder={focused ? "try git status" : ""}
                className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-white/20"
                style={{ caretColor: "#ededed" }}
              />
            </label>
          )}
        </div>
        {!isShell && (
          <div className="shrink-0 px-2.5 pb-2.5">
            <label
              className="flex items-center gap-2 rounded-[6px] border px-2.5 py-[7px] transition-colors"
              style={{
                borderColor: focused
                  ? `color-mix(in srgb, ${info.accent} 45%, rgba(255,255,255,0.1))`
                  : "rgba(255,255,255,0.1)",
              }}
            >
              <span className="text-faint">›</span>
              <input
                ref={input}
                value={asking ? "" : value}
                disabled={working}
                onChange={(e) => !asking && setValue(e.target.value)}
                onFocus={() => !focused && dispatch({ type: "focus", paneId: pane.id })}
                onKeyDown={(e) => {
                  if (asking) {
                    // The menu takes a number, or Enter for the highlighted one.
                    const n = Number(e.key);
                    if (n >= 1 && n <= ANSWERS.length) answer(n - 1);
                    else if (e.key === "Enter") answer(0);
                    return;
                  }
                  if (e.key === "Enter") submit();
                }}
                spellCheck={false}
                autoComplete="off"
                aria-label={asking ? `Answer ${info.name}` : `Task for ${info.name}`}
                placeholder={
                  working
                    ? "Esc to interrupt"
                    : asking
                      ? "Press 1, 2 or 3 · Enter picks 1"
                      : `Give ${info.name} a task`
                }
                className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-white/25 disabled:cursor-default"
                style={{ caretColor: info.accent }}
              />
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
