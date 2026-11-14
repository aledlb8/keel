import assert from "node:assert/strict";
import { it } from "node:test";
import { ChimePlayer } from "./chime.ts";

function audio() {
  const starts: number[] = [];
  const oscillators: { onended: (() => void) | null; disconnected: boolean }[] = [];
  let gainDisconnected = 0;
  let resumes = 0;
  let resume: (() => void) | undefined;
  const param = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
  const context = {
    state: "suspended", currentTime: 0, destination: {},
    resume() {
      resumes++;
      return new Promise<void>((resolve) => {
        resume = () => { context.state = "running"; context.currentTime = 12; resolve(); };
      });
    },
    createGain() {
      return { gain: param, connect() {}, disconnect() { gainDisconnected++; } };
    },
    createOscillator() {
      const oscillator = {
        type: "sine", frequency: param, onended: null as (() => void) | null,
        disconnected: false, connect() {},
        disconnect() { oscillator.disconnected = true; },
        start(at: number) { starts.push(at); }, stop() {},
      };
      oscillators.push(oscillator);
      return oscillator;
    },
  };
  let created = 0;
  const player = new ChimePlayer(() => { created++; return context as unknown as AudioContext; });
  return {
    player, context, starts, oscillators,
    resume: () => resume?.(),
    counts: () => ({ created, resumes, gainDisconnected }),
  };
}

it("waits for a suspended audio clock before scheduling either note", async () => {
  const a = audio();
  const playing = a.player.play();
  await Promise.resolve();
  assert.deepEqual(a.starts, []);
  a.resume();
  await playing;
  assert.deepEqual(a.starts, [12, 12.12]);
  for (const oscillator of a.oscillators) oscillator.onended?.();
  assert.equal(a.counts().gainDisconnected, 1);
  assert.ok(a.oscillators.every((oscillator) => oscillator.disconnected));
  assert.equal(a.context.state, "running");
});

it("silently unlocks on interaction and reuses that context for later alerts", async () => {
  const a = audio();
  const unlock = a.player.unlock();
  a.resume();
  await unlock;
  assert.deepEqual(a.starts, []);
  await a.player.play();
  await a.player.play();
  assert.equal(a.starts.length, 4);
  assert.deepEqual(a.counts(), { created: 1, resumes: 1, gainDisconnected: 0 });
  a.context.state = "suspended";
  const playing = a.player.play();
  assert.equal(a.starts.length, 4);
  a.resume();
  await playing;
  assert.equal(a.starts.length, 6);
});

it("plays a different, short shape for a question and for a failure", async () => {
  const shapes = new Map<string, { starts: number[]; pitches: number[]; ends: number }>();
  for (const tone of ["done", "waiting", "failed"] as const) {
    const starts: number[] = [];
    const pitches: number[] = [];
    let ends = 0;
    const context = {
      state: "running", currentTime: 0, destination: {},
      resume: async () => {},
      createGain() {
        return {
          gain: { setValueAtTime() {}, exponentialRampToValueAtTime(_: number, at: number) { ends = Math.max(ends, at); } },
          connect() {}, disconnect() {},
        };
      },
      createOscillator() {
        return {
          type: "sine", onended: null, connect() {}, disconnect() {},
          frequency: { setValueAtTime(hz: number) { pitches.push(hz); } },
          start(at: number) { starts.push(at); },
          stop(at: number) { ends = Math.max(ends, at); },
        };
      },
    };
    await new ChimePlayer(() => context as unknown as AudioContext).play(tone);
    shapes.set(tone, { starts, pitches, ends });
  }
  const done = shapes.get("done")!;
  const waiting = shapes.get("waiting")!;
  const failed = shapes.get("failed")!;
  assert.deepEqual(done.starts, [0, 0.12]);
  // Two separate taps, rising.
  assert.equal(waiting.starts.length, 2);
  assert.ok(waiting.starts[1]! > done.starts[1]!);
  assert.ok(waiting.pitches[1]! > waiting.pitches[0]!);
  // Falling, and lower than either.
  assert.ok(failed.pitches[1]! < failed.pitches[0]!);
  assert.ok(Math.max(...failed.pitches) < Math.min(...done.pitches, ...waiting.pitches));
  for (const shape of shapes.values()) assert.ok(shape.ends <= 0.5);
});

it("scales the peaks with the volume and leaves the fade to silence alone", async () => {
  const peaks = async (volume: number) => {
    const targets: number[] = [];
    const context = {
      state: "running", currentTime: 0, destination: {},
      resume: async () => {},
      createGain() {
        return {
          gain: { setValueAtTime() {}, exponentialRampToValueAtTime(value: number) { targets.push(value); } },
          connect() {}, disconnect() {},
        };
      },
      createOscillator() {
        return {
          type: "sine", onended: null, connect() {}, disconnect() {},
          frequency: { setValueAtTime() {} }, start() {}, stop() {},
        };
      },
    };
    await new ChimePlayer(() => context as unknown as AudioContext).play("done", volume);
    return targets;
  };
  const normal = await peaks(1);
  const loud = await peaks(2);
  assert.equal(loud[0], normal[0]! * 2);
  assert.equal(loud[loud.length - 1], normal[normal.length - 1]);
});

it("tolerates missing audio and retries creating the context", async () => {
  let attempts = 0;
  const player = new ChimePlayer(() => { attempts++; throw new Error("No audio device"); });
  await player.unlock();
  await player.play();
  assert.equal(attempts, 2);
});
