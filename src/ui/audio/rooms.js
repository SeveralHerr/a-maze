// @ts-check
/**
 * A-MAZE — the generated rooms and the generated limiter curve (ARCHITECTURE.md §4.6).
 *
 * Three pure buffers-and-curves functions. They take a context only because that is where an
 * `AudioBuffer` has to be allocated; nothing here reads or writes engine state, which makes this
 * the most directly reviewable part of the synthesis — and the part whose defects are silent.
 *
 * - `buildImpulse` is a **synthesised stereo room**, not a delay line. A single feedback delay is
 *   an echo (discrete repeats every 120 ms read as flutter on a bell); real diffusion needs a bank
 *   of combs and allpasses or an impulse response, and an IR the game generates at unlock keeps
 *   the promise that there is not a single audio file in this repository.
 * - `buildLimiter` is the tanh transfer curve that makes a sample above 1.0 **arithmetically**
 *   impossible instead of merely unlikely.
 * - `buildNoiseBuffer` is the one white-noise buffer every noise voice reads from, at a random
 *   offset, so repeated bursts never phase into an audible loop.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { lerp } from '../../core/math.js';
import { createRng } from '../../core/rng.js';

import { AUDIO } from './constants.js';

/** @typedef {import('./webaudio.js').AnyNode} AnyNode */
/** @typedef {import('./webaudio.js').AnyCtx} AnyCtx */
/** @typedef {import('../../core/types.js').Rng} Rng */

/**
 * Build the tanh soft-clipper. The curve is generated once (2049 points, odd so that 0 maps
 * exactly to 0 and no DC offset is introduced).
 * @returns {AnyNode|null} null when the context has no WaveShaper
 */
export function buildLimiter(ctx) {
  if (typeof ctx.createWaveShaper !== 'function') return null;
  const ws = ctx.createWaveShaper();
  const n = 2049;
  const curveData = new Float32Array(n);
  const k = AUDIO.LIMIT_K;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1; // -1 … 1
    curveData[i] = Math.tanh(k * x) / k;
  }
  ws.curve = curveData;
  try {
    ws.oversample = '4x'; // the knee generates harmonics; oversampling keeps them from aliasing
  } catch {
    /* optional property */
  }
  return ws;
}

/**
 * Synthesise a stereo room impulse response.
 *
 * - **Pre-delay** of a few ms of silence, so the dry hit stays distinct from its room.
 * - **Early reflections:** six sparse taps at mutually prime millisecond offsets, alternating
 *   sides — the "walls close by" cue a stone corridor has and a smooth noise tail lacks.
 * - **Diffuse tail:** independent white noise per channel (decorrelated L/R is what makes it
 *   wide), under an exponential envelope reaching -60 dB at `seconds`, through a one-pole low-pass
 *   whose coefficient slides from `damp` to `dampEnd`: stone absorbs highs faster than lows, so the
 *   tail darkens as it decays instead of hissing out.
 * - Scaled so the IR's total energy (per channel) is `energy`: the wet level is a tuning number,
 *   independent of length and sample rate.
 *
 * Uses its own RNG stream (seeded from the module seed) so building the IR does not shift the
 * sequence the music and noise draw from.
 * @param {{seconds:number, damp:number, dampEnd:number, pre:number, energy:number}} spec
 * @returns {AnyNode} an AudioBuffer
 */
export function buildImpulse(ctx, spec, seed) {
  const sr = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 44100;
  const len = Math.max(2, Math.floor(sr * spec.seconds));
  const buf = ctx.createBuffer(2, len, sr);
  const irRng = createRng((seed ^ 0x5eed1e55) >>> 0);
  const pre = Math.min(len - 1, Math.floor(sr * spec.pre));
  // ln(1000) = 6.9: amplitude reaches 1/1000 (-60 dB) at the end of the buffer.
  const decay = 6.907755 / Math.max(1, len - pre);
  /** Early reflection offsets (ms after the pre-delay) and gains. */
  const ER_MS = [7, 11, 17, 23, 31, 41];
  for (let c = 0; c < 2; c++) {
    const data = buf.getChannelData(c);
    let lp = 0;
    let energy = 0;
    for (let i = pre; i < len; i++) {
      const k = (i - pre) / (len - pre);
      const a = lerp(spec.damp, spec.dampEnd, k);
      lp = lp * a + (irRng.next() * 2 - 1) * (1 - a);
      // The tail swells in over ~25 ms behind the early reflections instead of starting at full.
      const onset = Math.min(1, (i - pre) / (sr * 0.025));
      const v = lp * Math.exp(-decay * (i - pre)) * onset;
      data[i] = v;
      energy += v * v;
    }
    // A single-sample tap carries almost no energy next to a 50 000-sample tail, so the taps are
    // sized against the tail's RMS-over-its-effective-length rather than as absolute numbers:
    // each one stands a few times above the noise around it, which is what makes it read as a wall.
    const tailRms = Math.sqrt(energy * 2 * decay);
    for (let e = 0; e < ER_MS.length; e++) {
      const at = pre + Math.floor((ER_MS[e] * sr) / 1000) + c * Math.floor(sr * 0.0013);
      if (at >= len) continue;
      const sign = (e + c) % 2 === 0 ? 1 : -1;
      const tap = sign * (4 - e * 0.5) * tailRms;
      const before = data[at];
      data[at] = before + tap;
      energy += data[at] * data[at] - before * before;
    }
    const scale = energy > 0 ? Math.sqrt(spec.energy / energy) : 0;
    for (let i = 0; i < len; i++) data[i] *= scale;
  }
  return buf;
}

/**
 * Shared white noise. Deterministic from the module seed so a seeded run is byte-identical —
 * useful when comparing recordings between machines.
 * @returns {AnyNode}
 */
export function buildNoiseBuffer(ctx, rng) {
  const sr = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 44100;
  const len = Math.max(1, Math.floor(sr * AUDIO.NOISE_SECONDS));
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = rng.next() * 2 - 1;
  return buf;
}
