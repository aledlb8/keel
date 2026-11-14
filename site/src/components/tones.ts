/**
 * The app's three alert tones (src/lib/chime.ts), note for note. Done is a
 * rising fifth whose notes overlap; waiting is two separate taps, the second
 * a minor third higher, like a question; failed falls a tritone, lower and a
 * little longer. Quiet sines that end within half a second.
 */

export type Tone = "done" | "waiting" | "failed";

const TONES: Record<Tone, { notes: [number, number, number][]; envelope: [number, number][] }> = {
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

let audio: AudioContext | null = null;

export function playTone(tone: Tone) {
  try {
    audio ??= new AudioContext();
    const ctx = audio;
    void ctx.resume().then(() => {
      const t = ctx.currentTime;
      const { notes, envelope } = TONES[tone];
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, t);
      for (const [value, at] of envelope) gain.gain.exponentialRampToValueAtTime(value, t + at);
      gain.connect(ctx.destination);
      for (const [hz, start, stop] of notes) {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(hz, t + start);
        osc.connect(gain);
        osc.start(t + start);
        osc.stop(t + stop);
      }
    });
  } catch {
    /* no audio, no tone */
  }
}
