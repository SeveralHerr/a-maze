// @ts-check
/**
 * A-MAZE — the two synthesis primitives (ARCHITECTURE.md §4.6).
 *
 * `tone()` and `noiseBurst()` are the only two things in the whole engine that ever build a voice.
 * Every cue in the game — footstep, bell, chime, whoosh, crack, heartbeat, fanfare — is a handful
 * of calls to one or the other, which is why the cue file reads as a score rather than as graph
 * wiring.
 *
 * They honour the voice pool's one structural contract: **`nodes[0]` is the voice's head gain**,
 * the single node every voice owns and the one `fadeSteal` ramps when the voice is stolen. Both
 * primitives create it first, and a future primitive must do the same.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { clamp } from '../../core/math.js';

import { AUDIO } from './constants.js';
import { connect, pExp, pLin, pSet } from './webaudio.js';

/** @typedef {import('./webaudio.js').AnyNode} AnyNode */
/** @typedef {import('./webaudio.js').NodeKit} NodeKit */
/** @typedef {import('./voices.js').Voice} Voice */
/** @typedef {import('./voices.js').VoicePool} VoicePool */
/** @typedef {import('../../core/types.js').Rng} Rng */

/**
 * @typedef {Object} Synth
 * @property {(v:Voice, bus:AnyNode, pan:number, t:number) => AnyNode} panned
 * @property {(type:string, f0:number, f1:number, t:number, attack:number, dur:number, amp:number,
 *   bus:AnyNode, send:AnyNode|null, sendAmt:number, pri:number, partial?:number,
 *   partialAmp?:number, pan?:number) => boolean} tone
 * @property {(filterType:string, f0:number, f1:number, q:number, t:number, attack:number,
 *   dur:number, amp:number, bus:AnyNode, send:AnyNode|null, sendAmt:number, pri:number,
 *   pan?:number) => boolean} noiseBurst
 */

/**
 * The two primitives every cue is built from, bound to a pool, a node kit and an RNG stream.
 * Created at unlock, when the context (and therefore the node kit) exists.
 *
 * @param {VoicePool} pool
 * @param {NodeKit} nodes
 * @param {Rng} rng
 * @returns {Synth}
 */
export function createSynth(pool, nodes, rng) {
  /**
   * Insert a per-voice stereo panner in front of `bus`, or return the bus unchanged when the sound
   * is centred (the overwhelming majority) or the context has no `createStereoPanner`. One node,
   * owned by the voice, so it is disconnected with the rest of it.
   * @param {Voice} v
   * @param {AnyNode} bus
   * @param {number} pan -1..1
   * @param {number} t ctx time
   * @returns {AnyNode} what the voice's head gain should connect to
   */
  function panned(v, bus, pan, t) {
    if (!pan || !Number.isFinite(pan) || typeof nodes.ctx.createStereoPanner !== 'function') {
      return bus;
    }
    const p = pool.own(v, nodes.ctx.createStereoPanner());
    pSet(p.pan, clamp(pan, -1, 1), t);
    connect(p, bus);
    return p;
  }

  /**
   * One synthesised tone with an attack/exponential-decay envelope and an optional pitch glide.
   * The workhorse behind bells, plucks, arpeggios and falling game-over tones.
   *
   * @param {string} type oscillator waveform
   * @param {number} f0 start frequency, Hz
   * @param {number} f1 end frequency, Hz (=== f0 for no glide)
   * @param {number} t start time (ctx clock)
   * @param {number} attack seconds to peak
   * @param {number} dur total seconds
   * @param {number} amp peak linear amplitude (pre-master)
   * @param {AnyNode} bus destination bus
   * @param {AnyNode|null} send reverb send for this bus, or null
   * @param {number} sendAmt 0..1 send level
   * @param {number} pri PRI.*
   * @param {number} [partial] extra partial as a frequency ratio (0 = none), e.g. 2.76 for a bell
   * @param {number} [partialAmp] amplitude of that partial relative to `amp`
   * @param {number} [pan] stereo position -1..1 (0 = centred, no panner node is created)
   * @returns {boolean} false when the sound was dropped (no voice available)
   */
  function tone(
    type,
    f0,
    f1,
    t,
    attack,
    dur,
    amp,
    bus,
    send,
    sendAmt,
    pri,
    partial = 0,
    partialAmp = 0.3,
    pan = 0,
  ) {
    const v = pool.acquire(pri, t + dur + 0.02);
    if (!v) return false;
    const g = pool.own(v, nodes.newGain(0));
    connect(g, panned(v, bus, pan, t));
    if (send && sendAmt > 0) {
      const s = pool.own(v, nodes.newGain(sendAmt));
      connect(g, s);
      connect(s, send);
    }
    const o = pool.own(v, nodes.newOsc(type, f0));
    connect(o, g);
    if (f1 !== f0) {
      pSet(o.frequency, f0, t);
      pExp(o.frequency, f1, t + dur * 0.92);
    }
    if (partial > 0) {
      const o2 = pool.own(v, nodes.newOsc('sine', f0 * partial));
      const g2 = pool.own(v, nodes.newGain(partialAmp));
      connect(o2, g2);
      connect(g2, g);
      if (f1 !== f0) {
        pSet(o2.frequency, f0 * partial, t);
        pExp(o2.frequency, f1 * partial, t + dur * 0.92);
      }
      pool.fire(v, o2, t, t + dur);
    }
    pSet(g.gain, 0, t);
    pLin(g.gain, amp, t + attack);
    pExp(g.gain, 0.0004, t + dur);
    pool.fire(v, o, t, t + dur);
    return true;
  }

  /**
   * One filtered noise burst — footstep grit, whooshes, thuds, the torch snuff.
   *
   * @param {string} filterType 'bandpass' | 'lowpass' | 'highpass'
   * @param {number} f0 filter cutoff at the start, Hz
   * @param {number} f1 filter cutoff at the end, Hz
   * @param {number} q filter Q
   * @param {number} t start time
   * @param {number} attack seconds to peak
   * @param {number} dur total seconds
   * @param {number} amp peak amplitude
   * @param {AnyNode} bus
   * @param {AnyNode|null} send
   * @param {number} sendAmt
   * @param {number} pri
   * @param {number} [pan] stereo position -1..1 (0 = centred, no panner node is created)
   * @returns {boolean}
   */
  function noiseBurst(filterType, f0, f1, q, t, attack, dur, amp, bus, send, sendAmt, pri, pan = 0) {
    const v = pool.acquire(pri, t + dur + 0.02);
    if (!v) return false;
    const g = pool.own(v, nodes.newGain(0));
    connect(g, panned(v, bus, pan, t));
    if (send && sendAmt > 0) {
      const s = pool.own(v, nodes.newGain(sendAmt));
      connect(g, s);
      connect(s, send);
    }
    const f = pool.own(v, nodes.newFilter(filterType, f0, q));
    connect(f, g);
    if (f1 !== f0) {
      pSet(f.frequency, f0, t);
      pExp(f.frequency, f1, t + dur * 0.9);
    }
    const src = pool.own(v, nodes.newNoise());
    connect(src, f);
    pSet(g.gain, 0, t);
    pLin(g.gain, amp, t + attack);
    pExp(g.gain, 0.0004, t + dur);
    // Random read offset keeps repeated bursts from phasing into an obvious loop.
    pool.fire(v, src, t, t + dur, rng.range(0, AUDIO.NOISE_SECONDS * 0.5));
    return true;
  }

  return { panned, tone, noiseBurst };
}
