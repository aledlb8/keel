import { AgentActivity, type AgentSignal } from "./agentActivity.ts";
import { hasAgentHooks, type AgentEvent } from "./agentEvents.ts";
import { ComposerDraft } from "./composerDraft.ts";
import { isSessionId } from "./launch.ts";
import type { PaneStatus } from "./types.ts";

type Phase = "idle" | "working" | "waiting" | "completed" | "cancelled" | "failed" | "ended";

/**
 * Keys that answer a question or a permission prompt: Enter, a number, y or
 * n — or one of them repeated, as `press_key` sends with `times`. Esc is not
 * among them: it interrupts, and is handled as one.
 */
export function isAnswerKey(data: string): boolean {
  return /^(?:\r\n?|[0-9yYnN])+$/.test(data);
}

/** One shell generation. Process, conversation and turn lifetimes are distinct.
 * All hook validation happens here, before the store changes durable identity.
 * Screen inference is isolated in AgentActivity and never owns a conversation.
 */
export class AgentRuntime {
  private screenActivity = new AgentActivity();
  private sequence = 0;
  private processId: string | undefined;
  private retiredProcesses = new Set<string>();
  private agentId: string | undefined;
  private sessionId: string | undefined;
  private turnId: string | undefined;
  private retiredTurns = new Set<string>();
  private phase: Phase = "idle";
  private protocol = false;
  private completion = false;
  /**
   * The agent's own hooks said this turn ended on an error, and you have not
   * been back since. Unlike `completion` it is not spent by being shown: late
   * tool teardown after the failure must not clear it either.
   */
  private failure = false;
  private interrupted = false;
  /**
   * A hook-reported wait was answered here (Enter, a number, y or n). Claude
   * sends nothing after an approval until the approved tool has finished, so
   * the turn is taken as working again, and the screen is watched as after an
   * interrupt: a rejection that ends the turn without a hook still settles
   * once a stable prompt shows. Any turn event from the agent ends this.
   */
  private answered = false;
  /** What you have typed into the prompt and not sent; a new process starts with none. */
  private draft = new ComposerDraft();
  private revision = 0;
  private printed = -Infinity;

  get usesProtocol(): boolean { return this.protocol; }
  get needsScreen(): boolean { return !this.protocol || this.interrupted || this.answered; }
  get processRevision(): number { return this.revision; }
  get hasOwner(): boolean { return this.agentId !== undefined; }
  /** A failed turn is waiting to be seen. Events after it are not news about it. */
  get stoppedOnError(): boolean { return this.failure; }
  /**
   * When the message you are part-way through writing in the prompt was
   * begun (on the input clock), or null with none (`ComposerDraft`).
   */
  get draftSince(): number | null { return this.draft.since; }
  /** You let Keel type anyway: whatever was in the prompt is not held for. */
  forgetDraft(): void { this.draft.clear(); }

  /**
   * How the last turn ended, whether or not anyone was watching: unlike
   * `status`, a finish in front of you still reads "done" here. `null` while a
   * turn runs or before the first. "unknown" when the screen settled without
   * saying either way.
   */
  get lastTurn(): "done" | "cancelled" | "failed" | "unknown" | null {
    if (!this.protocol) return this.screenActivity.lastEnd;
    switch (this.phase) {
      case "completed": return "done";
      case "cancelled": case "ended": return "cancelled";
      case "failed": return "failed";
      default: return null;
    }
  }

  /** False means a delayed process observation, not a new owner. */
  observeProcess(agentId: string, processId?: string): boolean {
    if (processId && this.retiredProcesses.has(processId)) return false;
    if (this.agentId === agentId && (!processId || this.processId === processId)) return true;
    // A watcher may identify a process after its first hook. Missing process
    // identity is not evidence of a replacement.
    if (this.agentId === agentId && !this.processId) {
      this.processId = processId;
      return true;
    }
    this.resetProcess();
    this.processId = processId;
    this.agentId = agentId;
    return true;
  }

  endProcess(processId?: string): boolean {
    if (this.processId && this.processId !== processId) return false;
    if (processId && this.retiredProcesses.has(processId)) return false;
    this.resetProcess();
    return true;
  }

  private resetProcess(): void {
    this.revision++;
    if (this.processId) this.retiredProcesses.add(this.processId);
    this.processId = undefined;
    this.agentId = undefined;
    this.sessionId = undefined;
    this.turnId = undefined;
    this.retiredTurns.clear();
    this.phase = "idle";
    this.protocol = false;
    this.completion = false;
    this.failure = false;
    this.interrupted = false;
    this.answered = false;
    this.draft = new ComposerDraft();
    this.screenActivity = new AgentActivity();
    // Sequence belongs to the shell channel and survives CLI exits.
  }

  event(event: AgentEvent): boolean {
    if (!hasAgentHooks(event.agentId) || !isSessionId(event.sessionId) ||
        !Number.isSafeInteger(event.sequence) || event.sequence <= this.sequence ||
        event.kind === "connected" || event.kind === "unavailable") return false;
    this.sequence = event.sequence;
    const establishesIdentity = event.kind === "session" || event.kind === "working";
    if (this.agentId && this.agentId !== event.agentId && !establishesIdentity) return false;
    if (event.processId && this.retiredProcesses.has(event.processId)) return false;
    const replacement = this.agentId !== event.agentId ||
      (event.processId && this.processId && event.processId !== this.processId);
    if (!replacement && this.sessionId && this.sessionId !== event.sessionId && !establishesIdentity) return false;
    if (!this.observeProcess(event.agentId, event.processId)) return false;
    if (this.sessionId !== event.sessionId) {
      this.phase = "idle";
      this.completion = false;
      this.failure = false;
      this.interrupted = false;
      this.answered = false;
      this.turnId = undefined;
      this.retiredTurns.clear();
      this.sessionId = event.sessionId;
    }
    const turnId = event.turnId;
    if (turnId && this.retiredTurns.has(turnId)) return false;
    if (turnId && this.turnId && turnId !== this.turnId) {
      if (event.kind !== "working") return false;
      this.retiredTurns.add(this.turnId);
      this.phase = "idle";
    }
    if (turnId) this.turnId = turnId;
    this.protocol = true;
    // The agent speaks for its turn again; identity refreshes say nothing of it.
    if (event.kind !== "session" && event.kind !== "identity" && event.kind !== "idle") {
      this.answered = false;
    }
    switch (event.kind) {
      case "session": case "identity": case "idle":
        // Identity refresh and compaction are not turn boundaries.
        break;
      case "working":
        this.phase = "working";
        this.interrupted = false;
        this.completion = false;
        this.failure = false;
        break;
      case "progress": case "waiting":
        // Late tool teardown cannot resurrect a failed/cancelled turn.
        if (this.phase === "cancelled" || this.phase === "failed" || this.phase === "ended") break;
        this.phase = event.kind === "waiting" ? "waiting" : "working";
        this.completion = false;
        break;
      case "completed":
        if (this.phase === "working" || this.phase === "waiting") {
          this.completion = !this.interrupted;
          this.phase = this.interrupted ? "cancelled" : "completed";
        }
        break;
      case "failed":
        // Only a live turn can stop on an error. After a local Esc or Ctrl+C
        // the error is the interruption itself (OpenCode reports an abort as
        // a session error): that turn was cancelled, not failed.
        if ((this.phase === "working" || this.phase === "waiting") && !this.interrupted) {
          this.failure = true;
          this.phase = "failed";
        } else {
          this.phase = this.interrupted ? "cancelled" : "failed";
        }
        this.completion = false;
        break;
      case "cancelled": case "ended":
        this.phase = event.kind;
        this.completion = false;
        break;
    }
    return true;
  }

  /** You have been back to this pane: nothing it finished or failed is news any more. */
  acknowledge(): void {
    this.completion = false;
    this.failure = false;
  }

  /** `scripted`: Keel is typing this as part of a message it submits itself. */
  input(data: string, now: number, scripted = false): "submit" | "input" | "report" {
    const answer = !this.screenActivity.inPaste && isAnswerKey(data);
    const asking = this.protocol ? this.phase === "waiting" : this.screenActivity.blocked;
    this.draft.input(data, now, { asking, scripted });
    const signal = this.screenActivity.input(data, now);
    if (signal !== "report") this.acknowledge();
    if (this.protocol && (this.phase === "working" || this.phase === "waiting") && signal === "interrupt") {
      this.interrupted = true;
      this.screenActivity.interrupt();
    } else if (this.protocol && this.phase === "waiting" && answer) {
      // You answered: the wait is over, whoever typed it (you, the peek's
      // answer bar, the Telegram agent's keys). Its next hook corrects this
      // either way; until then a fresh, settled prompt may end the turn.
      this.phase = "working";
      this.answered = true;
      this.screenActivity.interrupt();
    }
    return signal === "interrupt" ? "input" : signal;
  }

  /** When the terminal last printed, on the caller's monotonic clock; -Infinity if never. */
  get lastOutput(): number { return this.printed; }

  output(now: number): void {
    // Kept for every agent, hooks or not: it is how a stuck turn is noticed.
    this.printed = now;
    if (this.needsScreen) this.screenActivity.output(now);
  }
  screen(signal: AgentSignal, now: number, fingerprint?: string): void {
    if (this.needsScreen) this.screenActivity.screen(signal, now, fingerprint);
  }
  resize(): void { this.screenActivity.resize(); }

  status(previous: PaneStatus, now: number, watching: boolean): PaneStatus {
    if (!this.protocol) return this.screenActivity.status(previous, now, watching);
    // Claude does not fire Stop on user interruption, nor when you turn a
    // permission down. A local interrupt or answer may settle to cancelled
    // from a live prompt, but can never announce success.
    if ((this.interrupted || this.answered) &&
      this.screenActivity.status("working", now, true) === "idle") {
      this.phase = "cancelled";
      this.interrupted = false;
      this.answered = false;
    }
    if (this.phase === "working" || this.phase === "waiting") return this.phase;
    if (this.completion) {
      this.completion = false;
      return watching ? "idle" : "done";
    }
    if (this.failure) {
      // Like a completion: one that happens in front of you was seen.
      if (watching) this.failure = false;
      return watching ? "idle" : "failed";
    }
    return previous === "done" ? "done" : "idle";
  }
}
