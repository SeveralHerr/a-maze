// @ts-check
/**
 * A-MAZE — the voice pool and the two synthesis primitives (ARCHITECTURE.md §4.6).
 *
 * ## The pool
 * At most `maxVoices` one-shot voices exist at once. Voices are **pre-allocated**: a fixed array of
 * fixed-length node slots, a fixed ring of retiring slots, and a pre-bound `onended` per voice, so
 * playing a sound allocates nothing. A new sound that cannot find a free slot steals the voice
 * closest to finishing — and only from a *lower* priority, or from an equal one that would have
 * finished first, so a 30 ms torch crackle can never truncate a 2.6 s music pluck. A stolen voice
 * is **faded** over ~8 ms rather than cut, because cutting a waveform mid-envelope is a click.
 *
 * The two primitives that build voices live next door in `synth.js`; the contract between them and
 * this file is that **`nodes[0]` is by convention the voice's head gain** — the one node every
 * voice owns and the one `fadeSteal` ramps.
 *
 * Split out of `audio.js` so that "how a sound gets a slot and gives it back" is one file with one
 * invariant — every node a voice owns is stopped and disconnected exactly once — instead of a
 * region of a 2 800-line closure.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { createLogger } from '../../core/log.js';

import { AUDIO, MAX_NODES } from './constants.js';
import { noop, pExp, pSet } from './webaudio.js';

/** @typedef {import('./webaudio.js').AnyNode} AnyNode */
/** @typedef {import('./webaudio.js').NodeKit} NodeKit */
/** @typedef {import('../../core/types.js').Rng} Rng */

const log = createLogger('audio');

/**
 * @typedef {Object} Voice
 * @property {boolean} active
 * @property {number} pri   PRI.*
 * @property {number} end   ctx time when the voice is finished and may be released
 * @property {number} n     nodes in use
 * @property {AnyNode[]} nodes fixed-length MAX_NODES backing store
 * @property {() => void} onended pre-bound release callback (no per-voice closure at runtime)
 */

/**
 * @typedef {Object} VoicePool
 * @property {(pri:number, end:number) => Voice|null} acquire
 * @property {<T>(v:Voice, node:T) => T} own
 * @property {(v:Voice, fadeAt?:number) => void} release
 * @property {(t:number) => void} reap
 * @property {(v:Voice, src:AnyNode, t:number, stopAt:number, offset?:number) => void} fire
 * @property {() => void} releaseAll   teardown: every voice and every retiring tail, disposed now
 * @property {() => number} live
 * @property {() => number} stolen
 * @property {() => number} dropped
 * @property {number} capacity
 */

/**
 * Build the voice pool. Called once per engine, at construction — the arrays exist before the
 * `AudioContext` does, which is what keeps the first cue after unlock allocation-free.
 *
 * @param {Object} deps
 * @param {number} deps.maxVoices    pool capacity (4..64)
 * @param {() => number} deps.now    earliest safe scheduling time on the ctx clock
 * @returns {VoicePool}
 */
export function createVoicePool({ maxVoices, now }) {
  /** @type {Voice[]} */
  const voices = new Array(maxVoices);
  for (let i = 0; i < maxVoices; i++) {
    /** @type {Voice} */
    const v = {
      active: false,
      pri: 0,
      end: 0,
      n: 0,
      nodes: new Array(MAX_NODES).fill(null),
      onended: noop,
    };
    v.onended = () => releaseVoice(v);
    voices[i] = v;
  }
  let liveVoices = 0;
  let stolen = 0;
  let dropped = 0;
  /**
   * Nodes of stolen voices, still connected while their few-millisecond fade plays out. A fixed
   * ring of `maxVoices` slots (the first `retireCount` are in use), each with its own MAX_NODES
   * backing array, so a steal copies references instead of allocating; `reap` swap-removes.
   * @typedef {{nodes: AnyNode[], n: number, at: number}} RetireSlot
   * @type {RetireSlot[]}
   */
  const retiring = new Array(maxVoices);
  for (let i = 0; i < maxVoices; i++) {
    retiring[i] = { nodes: new Array(MAX_NODES).fill(null), n: 0, at: 0 };
  }
  let retireCount = 0;

  /**
   * Reserve a voice.
   *
   * WHY stealing by *soonest end* rather than oldest start: the voice closest to silence is the
   * one whose truncation is least audible, so the engine degrades gracefully under load instead
   * of chopping the sound the player is currently listening to.
   *
   * WHY the equal-priority guard: "soonest end" alone compares the candidates with each other but
   * never with the newcomer, so a 0.03 s torch crackle could evict a 2.6 s music pluck of the same
   * rank and cut two seconds of tail. At equal priority a sound may only displace one that would
   * have finished *before it does*; anything longer is left alone and the request is dropped.
   *
   * @param {number} pri PRI.*
   * @param {number} end ctx time the sound is done
   * @returns {Voice|null} null when the request must be dropped
   */
  function acquireVoice(pri, end) {
    for (let i = 0; i < maxVoices; i++) {
      const v = voices[i];
      if (!v.active) return startVoice(v, pri, end);
    }
    /** @type {Voice|null} */
    let victim = null;
    for (let i = 0; i < maxVoices; i++) {
      const v = voices[i];
      if (v.pri > pri) continue;
      if (v.pri === pri && v.end > end) continue; // never trade a long note for a short one
      if (victim === null || v.end < victim.end) victim = v;
    }
    if (victim === null) {
      dropped++;
      return null;
    }
    stolen++;
    releaseVoice(victim, now());
    return startVoice(victim, pri, end);
  }

  /** @param {Voice} v @param {number} pri @param {number} end @returns {Voice} */
  function startVoice(v, pri, end) {
    v.active = true;
    v.pri = pri;
    v.end = end;
    v.n = 0;
    liveVoices++;
    return v;
  }

  /**
   * Hand a node to the voice so it is stopped and disconnected on release.
   *
   * `nodes[0]` is by convention the voice's **head gain** — the one node every cue owns and the one
   * `fadeSteal` ramps. Both primitives create it first; a future cue must do the same.
   * @template T
   * @param {Voice} v
   * @param {T} node
   * @returns {T} the same node, for chaining
   */
  function own(v, node) {
    if (v.n < MAX_NODES) {
      v.nodes[v.n++] = node;
    } else {
      // A dropped node is never stopped or disconnected — i.e. exactly the leak this module
      // promises not to have. Unreachable with the shipped cues (the widest uses 6 of 8); it is
      // recorded loudly so that *adding* a partial or a panner cannot leak silently.
      log.error('voice node overflow: a cue needs more than MAX_NODES nodes');
    }
    return node;
  }

  /**
   * Stop and disconnect everything the voice owns. Idempotent: `onended` and the per-frame reap
   * both call it, and a stolen voice is released before it is reused.
   * @param {Voice} v
   * @param {number} [fadeAt] set only when the voice is being **stolen**: instead of cutting the
   *   waveform dead (a click, because the sample jumps to 0 from wherever the envelope was), the
   *   head gain is ramped to silence over ~8 ms and the nodes are handed to `retiring` for the
   *   reap a few milliseconds later.
   */
  function releaseVoice(v, fadeAt) {
    if (!v.active) return;
    v.active = false;
    liveVoices--;
    if (fadeAt !== undefined && v.n > 0 && fadeSteal(v, fadeAt)) {
      v.n = 0;
      return;
    }
    disposeNodes(v.nodes, v.n);
    v.n = 0;
  }

  /**
   * Stop, unhook and disconnect a run of nodes. The array slots are nulled so a pooled voice never
   * keeps a WebAudio node alive after it is done with it.
   * @param {AnyNode[]} arr
   * @param {number} n how many entries are in use
   * @param {number} [stopAt] explicit stop time; omitted = stop immediately
   */
  function disposeNodes(arr, n, stopAt) {
    for (let i = 0; i < n; i++) {
      const node = arr[i];
      arr[i] = null;
      if (!node) continue;
      try {
        if (typeof node.stop === 'function') {
          if (stopAt === undefined) node.stop();
          else node.stop(stopAt);
        }
      } catch {
        /* already stopped, or never started — both are fine */
      }
      try {
        node.onended = null;
      } catch {
        /* read-only onended on an exotic implementation */
      }
      try {
        if (typeof node.disconnect === 'function') node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
  }

  /**
   * Fade a stolen voice out instead of cutting it. The nodes must stay connected for the length of
   * the ramp, so they cannot be disconnected here — they move to `retiring` and the next `reap`
   * (or teardown) disposes them once their stop time has passed.
   * @param {Voice} v
   * @param {number} t ctx time the steal happens
   * @returns {boolean} false when the voice has no head gain to ramp (caller cuts it instead)
   */
  function fadeSteal(v, t) {
    const head = v.nodes[0];
    const g = head ? head.gain : null;
    if (!g) return false;
    const stopAt = t + AUDIO.STEAL_FADE;
    try {
      // Hold whatever the envelope had reached, then slide to silence. `cancelAndHold` is the
      // exact tool; older implementations get cancel + an explicit anchor at the current value.
      if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t);
      else {
        if (typeof g.cancelScheduledValues === 'function') g.cancelScheduledValues(t);
        pSet(g, typeof g.value === 'number' && g.value > 1e-4 ? g.value : 1e-4, t);
      }
      pExp(g, 1e-4, t + AUDIO.STEAL_FADE * 0.75);
    } catch {
      return false; // a param that refuses ramps: the hard cut is still correct, just clickier
    }
    // Bounded by construction: a steal storm cannot hold more than one pool's worth of tails. When
    // the ring is full the tail closest to done (its fade is ~8 ms long, so all of them are nearly
    // silent) is disposed to make room.
    if (retireCount === maxVoices) {
      let oldest = 0;
      for (let i = 1; i < retireCount; i++) {
        if (retiring[i].at < retiring[oldest].at) oldest = i;
      }
      retireOne(oldest);
    }
    const slot = retiring[retireCount++];
    slot.at = stopAt;
    slot.n = v.n;
    for (let i = 0; i < v.n; i++) {
      const node = v.nodes[i];
      slot.nodes[i] = node;
      v.nodes[i] = null;
      try {
        if (node) node.onended = null; // the voice is about to be reused: no late release
      } catch {
        /* read-only onended */
      }
      try {
        if (node && typeof node.stop === 'function') node.stop(stopAt);
      } catch {
        /* never started */
      }
    }
    return true;
  }

  /**
   * Dispose one retiring slot and swap-remove it (the last in-use slot takes its place), so the
   * ring never shifts or allocates.
   * @param {number} i index into `retiring`, < retireCount
   */
  function retireOne(i) {
    const slot = retiring[i];
    disposeNodes(slot.nodes, slot.n);
    slot.n = 0;
    const last = retireCount - 1;
    if (i !== last) {
      retiring[i] = retiring[last];
      retiring[last] = slot;
    }
    retireCount = last;
  }

  /**
   * Release voices whose scheduled end has passed. Required because `onended` does not fire while
   * the context is suspended (tab hidden) — without this a backgrounded tab would leak nodes.
   * @param {number} t ctx time
   */
  function reap(t) {
    // Walking down is safe with swap-remove: the slot moved into `i` was already visited.
    for (let i = retireCount - 1; i >= 0; i--) {
      if (retiring[i].at <= t) retireOne(i);
    }
    if (liveVoices === 0) return;
    for (let i = 0; i < maxVoices; i++) {
      const v = voices[i];
      if (v.active && v.end <= t) releaseVoice(v);
    }
  }

  /**
   * Start a source and wire its lifetime to the voice.
   * @param {Voice} v
   * @param {AnyNode} src an OscillatorNode or AudioBufferSourceNode
   * @param {number} t start time
   * @param {number} stopAt stop time
   * @param {number} [offset] buffer read offset (noise only)
   */
  function fire(v, src, t, stopAt, offset) {
    try {
      src.onended = v.onended;
    } catch {
      /* ignore */
    }
    if (typeof src.start === 'function') {
      if (offset !== undefined) src.start(t, offset);
      else src.start(t);
    }
    if (typeof src.stop === 'function') src.stop(stopAt);
  }

  /** Teardown: cut every live voice and dispose every fading tail, now rather than on a clock. */
  function releaseAll() {
    for (let i = 0; i < maxVoices; i++) releaseVoice(voices[i]);
    while (retireCount > 0) retireOne(retireCount - 1);
  }

  return {
    acquire: acquireVoice,
    own,
    release: releaseVoice,
    reap,
    fire,
    releaseAll,
    live: () => liveVoices,
    stolen: () => stolen,
    dropped: () => dropped,
    capacity: maxVoices,
  };
}

