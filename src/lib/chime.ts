export type ChimeTone = "done" | "waiting" | "failed";

interface Tone {
  /** Each note: pitch in Hz, then when it starts and stops, in seconds. */
  notes: [hz: number, start: number, stop: number][];
  /** Gain targets after the 0.001 start, each reached by an exponential ramp. */
  envelope: [gain: number, at: number][];
}

/**
 * Three short tones you can tell apart without looking. Done is a rising
 * fifth whose notes overlap. Waiting is two separate taps, the second a minor
 * third higher, like a question. Failed falls a tritone, lower and a little
 * longer. All three are quiet sines that end within half a second.
 */
const TONES: Record<ChimeTone, Tone> = {
  done: {
    notes: [[880, 0, 0.16], [1318.5, 0.12, 0.34]],
    envelope: [[0.1, 0.018], [0.001, 0.34]],
  },
  waiting: {
    notes: [[1174.66, 0, 0.09], [1396.91, 0.15, 0.3]],
    envelope: [[0.1, 0.012], [0.003, 0.1], [0.1, 0.162], [0.001, 0.3]],
  },
  failed: {
    notes: [[659.25, 0, 0.18], [466.16, 0.14, 0.44]],
    envelope: [[0.11, 0.018], [0.001, 0.44]],
  },
};

/** Reuse audio unlocked by a user gesture, including for background alerts. */
export class ChimePlayer {
  private context: AudioContext | undefined;
  private readonly createContext: () => AudioContext;

  constructor(createContext: () => AudioContext) {
    this.createContext = createContext;
  }

  private async ready(): Promise<AudioContext> {
    if (!this.context || this.context.state === "closed") this.context = this.createContext();
    const ctx = this.context;
    if (ctx.state !== "running") await ctx.resume();
    return ctx;
  }

  async unlock(): Promise<void> {
    try {
      await this.ready();
    } catch {
      // A later gesture can retry if no device is currently available.
    }
  }

  /** `volume` scales the tone's loudness; 1 is the level it was tuned at. */
  async play(tone: ChimeTone = "done", volume = 1): Promise<void> {
    try {
      const ctx = await this.ready();
      if (ctx.state !== "running") return;
      // Schedule only after resume. A wall-clock timeout must not close a
      // suspended context before its audio clock has even started.
      const t = ctx.currentTime;
      const { notes, envelope } = TONES[tone];
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, t);
      // The floor stays where it is, so every tone still fades out to silence;
      // only the peaks move. Exponential ramps need a target above zero.
      for (const [value, at] of envelope) {
        const scaled = value <= 0.003 ? value : value * Math.max(0.05, volume);
        gain.gain.exponentialRampToValueAtTime(scaled, t + at);
      }
      gain.connect(ctx.destination);

      let remaining = notes.length;
      const ping = (hz: number, start: number, stop: number) => {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(hz, start);
        osc.connect(gain);
        osc.onended = () => {
          osc.disconnect();
          if (--remaining === 0) gain.disconnect();
        };
        osc.start(start);
        osc.stop(stop);
      };
      for (const [hz, start, stop] of notes) ping(hz, t + start, t + stop);
    } catch {
      // Audio failure must never interrupt activity tracking or OS toasts.
    }
  }
}

const player = new ChimePlayer(() => new window.AudioContext());

/** Install at startup so the first background completion can already play. */
export function startChimeAudio(): () => void {
  const unlock = () => { void player.unlock(); };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
  return () => {
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("keydown", unlock, true);
  };
}

export function playChime(tone: ChimeTone = "done", volume = 1): void {
  void player.play(tone, volume);
}
