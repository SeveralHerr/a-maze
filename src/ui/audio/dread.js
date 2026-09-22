// @ts-check
/**
 * A-MAZE — the dread (ARCHITECTURE.md §4.13).
 *
 * `derived.dread` is 0..1: the proximity of the nearest living Gorger, **awake or not** — a thing
 * that hunts the other creatures and that the player is meant to hear long before they see it. This
 * is the layer that makes that true: the fearful twin of the portal hum.
 *
 * | | portal hum (`derived.nearExit`) | the dread (`derived.dread`) |
 * |---|---|---|
 * | what it says | the way out is close | something is close |
 * | sustained | two saws an octave **above** the drone | two saws a fourth **below** it, growling |
 * | curve | squared — a reward that blooms at the end | linear — a warning that must arrive early |
 * | on top | — | a heartbeat, 50 → 110 bpm |
 * | panned | yes: it is somewhere | no: it is a state, not a place |
 *
 * The lifecycle is the hum's, deliberately: the growl's nodes are built once with the graph and run
 * for the life of the engine with their gain parked at 0 (`graph.js` `buildDread`), so there is no
 * start/stop state machine to click; it is silent at dread 0, outside `playing` and while muted; it
 * sits on the SFX bus, so the master slider rules it; and it is torn down with the rest of the
 * graph. Nothing here allocates per frame: two numbers of state, and parameter writes only when the
 * value actually moved.
 *
 * Split out of `audio.js`'s `update()` because that file is the composition root and was already
 * twice the project's length gate: a continuous layer with its own state and its own tuning block
 * is a unit, and this is what one looks like.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { clamp01, lerp } from '../../core/math.js';

import { AUDIO } from './constants.js';
import { pTarget } from './webaudio.js';

/**
 * @typedef {Object} DreadLayer
 * @property {(t:number, dread:unknown, audible:boolean, heartBusy:boolean) => void} update
 *   once per frame. `dread` is `derived.dread` as found (anything but a finite number is 0);
 *   `audible` is "playing and not muted"; `heartBusy` is "the low-fuel heartbeat is running".
 * @property {() => number} level  the growl gain as last written, 0..`AUDIO.DREAD.gain`
 */

/**
 * Build the layer over a live graph.
 *
 * @param {Object} deps
 * @param {import('./graph.js').Graph} deps.graph   built (or about to be): read at call time
 * @param {{scheduleDreadBeat:(t:number, period:number, dread:number) => void}} deps.cues
 * @returns {DreadLayer}
 */
export function createDreadLayer({ graph, cues }) {
  /** Last written dread amount, -1 = never written (so the first frame always writes). */
  let target = -1;
  /** The growl gain actually WRITTEN to the graph — what `level()` reports, never a recomputation. */
  let written = 0;
  /** Next beat on the ctx clock; 0 = the heart is not beating. */
  let next = 0;

  /**
   * @param {number} t ctx time
   * @param {unknown} dread
   * @param {boolean} audible
   * @param {boolean} heartBusy
   */
  function update(t, dread, audible, heartBusy) {
    const want = audible && typeof dread === 'number' && Number.isFinite(dread) ? clamp01(dread) : 0;
    if (Math.abs(want - target) > 0.004 || (want === 0 && target > 0)) {
      target = want;
      // Linear, not squared like the hum: the hum is a reward that blooms in the last few tiles,
      // this is a warning that has to arrive early.
      written = want * AUDIO.DREAD.gain;
      pTarget(graph.dreadGain.gain, written, t, AUDIO.TC.dread);
      pTarget(
        graph.dreadFilter.frequency,
        lerp(AUDIO.DREAD.cutMin, AUDIO.DREAD.cutMax, want),
        t,
        AUDIO.TC.dread,
      );
    }
    // One heart at a time. While the low-fuel heartbeat is running it IS the player's pulse, and a
    // second lub-dub phasing against it is noise rather than fear — the growl goes on carrying the
    // dread underneath it.
    if (want <= AUDIO.DREAD.floor || heartBusy) {
      next = 0;
      return;
    }
    if (next === 0) next = t + 0.15;
    else if (next < t) next = t; // after a stall: pick up from now, never a backlog burst
    const period = 60 / lerp(AUDIO.DREAD.bpmMin, AUDIO.DREAD.bpmMax, want);
    while (next < t + AUDIO.LOOKAHEAD) {
      cues.scheduleDreadBeat(next, period, want);
      next += period;
    }
  }

  return {
    update,
    level: () => written,
  };
}
