// @ts-check
/**
 * A-MAZE — the fixed mixer graph and the synthetic rooms (ARCHITECTURE.md §4.6).
 *
 * ```
 *   one-shot voices ─┬─► sfxBus ──────────────────────► master ─► compressor ─► limiter ─► destination
 *   portal hum ──────┤     ▲
 *   dread growl ─────┤     │
 *   torch flame ─────┘     └── [convolver: 1.3 s synthetic stone-room IR] ◄─ sfxSend ◄─ voice sends
 *   music plucks ────┬─► musicBus ────────────────────►
 *   dungeon drone ───┘     ▲
 *                          └── [convolver: 2.2 s darker hall IR] ◄─ musicSend ◄─ pluck sends
 * ```
 *
 * Built once, at the first successful `unlock()`, and torn down as a unit. Everything in here is
 * **always on**: the buses, the two convolvers, the portal hum, the dread growl (§4.13), the torch
 * flame bed and the music drone all exist for the life of the engine with their gains parked at 0, because starting and
 * stopping a sustained oscillator clicks and would need a state machine of its own.
 *
 * Two pieces of real synthesis live here rather than in a cue:
 *
 * - `buildImpulse` — a **generated** stereo room impulse response (pre-delay, six mutually-prime
 *   early reflections sized against the tail's RMS, decorrelated L/R noise under a -60 dB envelope
 *   through a one-pole low-pass that closes as the tail decays, energy-normalised). A single
 *   feedback delay is an echo; this is a room, and it is still not an audio file.
 * - `buildLimiter` — a tanh soft-clipper built at 2049 odd points, so a sample above 1.0 is
 *   arithmetically impossible rather than merely unlikely.
 *
 * Split out of `audio.js` because "what the signal path is" and "when sound happens" are two
 * different questions, and the graph is the one that is fixed for the whole run.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { lerp } from '../../core/math.js';

import { AUDIO } from './constants.js';
import { buildImpulse, buildLimiter, buildNoiseBuffer } from './rooms.js';
import { connect, pSet, pTarget, startNode } from './webaudio.js';

/** @typedef {import('./webaudio.js').AnyNode} AnyNode */
/** @typedef {import('./webaudio.js').AnyParam} AnyParam */
/** @typedef {import('./webaudio.js').NodeKit} NodeKit */
/** @typedef {import('../../core/types.js').Rng} Rng */

/**
 * @typedef {Object} Graph
 * @property {() => boolean} build              build it; false when it could not be built
 * @property {(key:number, depth01:number, t:number) => void} applyKey  glide the sustained layers
 *   into a level's key. Safe before `build()` (it walks an empty list).
 * @property {() => void} teardown              disconnect every always-on node and forget them
 * @property {() => AnyNode} noiseBuffer        the shared white-noise buffer (null before build)
 * @property {AnyNode} master @property {AnyNode} sfxBus @property {AnyNode} musicBus
 * @property {AnyNode} sfxSend @property {AnyNode} musicSend
 * @property {AnyNode} portalGain @property {AnyNode} portalFilter @property {AnyNode} portalPan
 * @property {AnyNode} droneGain @property {AnyNode} torchGain
 * @property {AnyNode} dreadGain @property {AnyNode} dreadFilter  the dread growl (§4.13)
 */

/**
 * Build the graph object. Nothing is constructed until `build()` is called.
 *
 * @param {Object} deps
 * @param {NodeKit} deps.nodes       node constructors bound to the live context
 * @param {() => number} deps.now    earliest safe scheduling time on the ctx clock
 * @param {Rng} deps.rng             the engine's RNG stream (the shared noise buffer draws from it)
 * @param {number} deps.seed         the engine seed (the IR uses its own stream off this)
 * @param {() => number} deps.key    the current level key, for the `build()`-time `applyKey`
 * @param {() => number} deps.depth01
 * @returns {Graph}
 */
export function createGraph({ nodes, now, rng, seed, key, depth01 }) {
  /** @type {AnyNode} */ let master = null;
  /** @type {AnyNode} */ let sfxBus = null;
  /** @type {AnyNode} */ let musicBus = null;
  /** @type {AnyNode} */ let sfxSend = null;
  /** @type {AnyNode} */ let musicSend = null;
  /** @type {AnyNode} */ let noiseBuffer = null;
  /** @type {AnyNode} */ let portalGain = null;
  /** @type {AnyNode} */ let portalFilter = null;
  /** @type {AnyNode} */ let portalPan = null;
  /** @type {AnyNode} */ let droneGain = null;
  /** @type {AnyNode} */ let droneTone = null;
  /** @type {AnyNode} */ let torchGain = null;
  /** @type {AnyNode} */ let dreadGain = null;
  /** @type {AnyNode} */ let dreadFilter = null;
  /**
   * Frequency params that follow the level key, and their level-1 frequency in Hz (two parallel
   * flat arrays so `setDepth` retunes them without walking objects). The portal is in here too:
   * its fundamental is locked to the drone, so the two sustained lows can never drift into a beat.
   * @type {AnyParam[]}
   */
  const keyedParams = [];
  /** @type {number[]} */
  const keyedHz = [];
  /**
   * Always-on nodes (buses, hum, drone, fire bed). They live outside the voice pool, so teardown
   * has to disconnect them explicitly.
   * @type {AnyNode[]}
   */
  const persistent = [];

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Graph construction
  // ════════════════════════════════════════════════════════════════════════════════════════════

  /**
   * Build the fixed mixer graph plus the three always-on generators (portal hum, torch flame,
   * music drone). Called once, from the first successful `unlock()`.
   * @returns {boolean} false when the graph could not be built
   */
  function buildGraph() {
    // The output chain: master → [compressor] → [limiter] → destination, with BOTH middle stages
    // optional.
    //
    // WHY the compressor is guarded: it is the first node this function builds, and on a context
    // that does not implement `createDynamicsCompressor` the `TypeError` used to propagate out of
    // `buildGraph()` into `unlock()`'s catch — which marks the engine dead with reason `'failed'`
    // and tears the graph down for the rest of the session. A locked-down or exotic browser was
    // therefore reported as a bug in this module and went silent permanently, which is precisely
    // what the "never throws / degrades to a silent no-op" invariant (`audio.js`) promises not to
    // happen. The other three optional constructors in this module — `createWaveShaper`
    // (`rooms.js`), `createConvolver` and `createStereoPanner` (below) — were already guarded;
    // this was the last one that was not. Losing it costs the level-riding, not the safety: the
    // limiter below is what makes a sample above 1.0 arithmetically impossible.
    const comp =
      typeof nodes.ctx.createDynamicsCompressor === 'function'
        ? keep(nodes.ctx.createDynamicsCompressor())
        : null;
    if (comp) {
      pSet(comp.threshold, AUDIO.COMP.threshold, 0);
      pSet(comp.knee, AUDIO.COMP.knee, 0);
      pSet(comp.ratio, AUDIO.COMP.ratio, 0);
      pSet(comp.attack, AUDIO.COMP.attack, 0);
      pSet(comp.release, AUDIO.COMP.release, 0);
    }

    // Final safety net. The compressor's 4 ms attack lets a transient through when a dozen cues
    // land on the same frame (measured: 1.32 peak on a 60-event stress burst), and a sample above
    // 1.0 is a hard digital click on the way out. tanh soft-clips it with no audible effect below
    // the knee. Optional: a context without createWaveShaper simply keeps the compressor's output.
    const limiter = buildLimiter(nodes.ctx);
    if (limiter) keep(limiter);

    // Whatever stages exist, in order, always ending at the destination: a missing stage drops out
    // of the chain rather than breaking it, so `master` is audible on every context that can make
    // a GainNode at all.
    const afterComp = limiter || nodes.ctx.destination;
    if (comp) connect(comp, afterComp);
    if (limiter) connect(limiter, nodes.ctx.destination);

    master = keep(nodes.newGain(0));
    connect(master, comp || afterComp);

    sfxBus = keep(nodes.newGain(1));
    connect(sfxBus, master);
    musicBus = keep(nodes.newGain(0));
    connect(musicBus, master);

    // One reverb per bus, so muting music also mutes its tails. The SFX room is short and fairly
    // bright (stone corridor); the music hall is longer and darker so the plucks bloom behind it.
    sfxSend = buildReverb(sfxBus, AUDIO.REVERB.sfx);
    musicSend = buildReverb(musicBus, AUDIO.REVERB.music);

    noiseBuffer = buildNoiseBuffer(nodes.ctx, rng);

    buildPortal();
    buildTorch();
    // After the torch, not before: the torch bed is the FIRST plain gain feeding the SFX bus and
    // the test harness finds it by that. The dread growl is the second.
    buildDread();
    buildDrone();
    // The graph is keyable from here: apply whatever depth the game has already reached. Normally
    // a no-op (`depthLevel` is 0 until the first `levelStart`), but it is what makes a `setDepth`
    // that arrived before the first gesture land instead of being lost — see `applyKey`.
    applyKey(key(), depth01(), now());
    return true;
  }


  /**
   * A diffuse room: one `ConvolverNode` fed a synthetic impulse response (see `buildImpulse`).
   * A few hundred thousand floats built once at unlock; the convolver then runs on the browser's
   * own optimised (and, for long tails, background-threaded) path.
   *
   * Fallback for a context with no `createConvolver`: a damped feedback delay. It is an echo rather
   * than a room, but a dry game would be worse, and no shipping browser takes this path.
   * @param {AnyNode} bus destination bus (the return lands here, so the bus gain rules the tail)
   * @param {{seconds:number, damp:number, dampEnd:number, pre:number, energy:number}} spec
   * @returns {AnyNode} the send node callers connect voices into
   */
  function buildReverb(bus, spec) {
    const send = keep(nodes.newGain(1));
    if (typeof nodes.ctx.createConvolver === 'function' && typeof nodes.ctx.createBuffer === 'function') {
      const conv = keep(nodes.ctx.createConvolver());
      try {
        conv.normalize = false; // the IR carries its own calibrated energy; must precede `buffer`
      } catch {
        /* optional property */
      }
      conv.buffer = buildImpulse(nodes.ctx, spec, seed);
      connect(send, conv);
      connect(conv, bus);
      return send;
    }
    const delay = keep(nodes.ctx.createDelay(1));
    pSet(delay.delayTime, spec.seconds * 0.12, 0);
    const fb = keep(nodes.newGain(0.4));
    const tone = keep(nodes.newFilter('lowpass', 2200, 0.7));
    connect(send, delay);
    connect(delay, tone);
    connect(tone, fb);
    connect(fb, delay); // the loop
    connect(tone, bus); // the return
    return send;
  }



  /**
   * The exit portal hum: two detuned saws plus an octave, through a low-pass that opens as the
   * player approaches. Always running (three oscillators cost ~nothing) with the gain parked at 0,
   * because starting/stopping it would click and would need its own state machine.
   *
   * WHY the fundamental is an octave above the music drone: the hum and the drone are the only two
   * *sustained* lows in the mix and they overlap at the loudest moment of the game (`nearExit` 1).
   * Anything but a simple ratio between them beats — the shipped 61.7 Hz sat 6.7 Hz above the
   * 55 Hz drone, which is not the "tritone-ish" unease its comment claimed but a slow throb inside
   * one critical band, i.e. mud. At 2:1 the hum fuses with the drone instead, and the unease is
   * carried by what it is actually made of: a detuned saw pair beating against *itself* at 0.66 Hz,
   * a filter that only opens as you close in, and the slow LFO wobble below.
   */
  function buildPortal() {
    portalGain = keep(nodes.newGain(0));
    portalFilter = keep(nodes.newFilter('lowpass', AUDIO.PORTAL.cutMin, 6));
    connect(portalFilter, portalGain);
    // Panning the hum gives it a direction: near the exit the player hears which side it is on.
    // It is the straight-line bearing *through walls* (the sim exposes no path), i.e. "where is it",
    // not "which corridor leads there" — honest for a portal you can hear through stone, and the
    // hum only blooms inside NEAR_EXIT_RANGE where the two rarely disagree for long.
    // Optional node — a context without StereoPanner just gets a centred hum.
    portalPan = typeof nodes.ctx.createStereoPanner === 'function' ? keep(nodes.ctx.createStereoPanner()) : null;
    if (portalPan) {
      connect(portalGain, portalPan);
      connect(portalPan, sfxBus);
    } else {
      connect(portalGain, sfxBus);
    }
    const mix = keep(nodes.newGain(0.34));
    connect(mix, portalFilter);

    const t = now();
    const base = AUDIO.MUSIC.droneHz * 2; // 110 Hz (A2) at level 1, and it follows the level key
    const a = keyed(keep(nodes.newOsc('sawtooth', base)), base);
    const b = keyed(keep(nodes.newOsc('sawtooth', base * 1.006)), base * 1.006); // beats at ~0.66 Hz
    const c = keyed(keep(nodes.newOsc('triangle', base * 2)), base * 2);
    connect(a, mix);
    connect(b, mix);
    connect(c, mix);
    startNode(a, t);
    startNode(b, t);
    startNode(c, t);

    // Slow filter wobble so a stationary player still hears the portal breathe.
    const lfo = keep(nodes.newOsc('sine', 0.19));
    const lfoAmt = keep(nodes.newGain(90));
    connect(lfo, lfoAmt);
    connect(lfoAmt, portalFilter.frequency);
    startNode(lfo, t);
  }

  /**
   * The dread growl (§4.13): the fearful twin of the portal hum, and built the same way — always
   * running, gain parked at 0, opened by `update()` from `derived.dread`. Where the hum is two saws
   * an octave above the drone through a filter that opens as the exit nears, this is two saws a
   * just **fourth below** the drone (3:4 — like the hum's 2:1, a simple ratio, so the two sustained
   * lows fuse rather than beat as mud) plus a square an octave up so there is something above
   * 80 Hz for a laptop speaker to play, through a low-pass that opens as the Gorger nears.
   *
   * What makes it a growl and not a second drone is the **roughness**: an LFO at ~5.5 Hz
   * amplitude-modulates the mix. Below ~20 Hz the ear hears AM as flutter rather than as pitch,
   * and flutter on a sub-bass tone is, more or less, the definition of an animal.
   *
   * Un-panned on purpose. The Gorger's wake, wind-up and feeding cues are panned — those are
   * events, and they happen somewhere. The dread is a state: it says "near", not "there".
   */
  function buildDread() {
    dreadGain = keep(nodes.newGain(0));
    dreadFilter = keep(nodes.newFilter('lowpass', AUDIO.DREAD.cutMin, 2.5));
    connect(dreadFilter, dreadGain);
    connect(dreadGain, sfxBus);
    const mix = keep(nodes.newGain(1 - AUDIO.DREAD.rough));
    connect(mix, dreadFilter);

    const t = now();
    const base = AUDIO.MUSIC.droneHz * AUDIO.DREAD.hzRatio; // 41.25 Hz at level 1; follows the key
    const a = keyed(keep(nodes.newOsc('sawtooth', base)), base);
    const b = keyed(keep(nodes.newOsc('sawtooth', base * 1.011)), base * 1.011); // beats at ~0.45 Hz
    const c = keyed(keep(nodes.newOsc('square', base * 2)), base * 2);
    const cAmt = keep(nodes.newGain(0.4));
    connect(a, mix);
    connect(b, mix);
    connect(c, cAmt);
    connect(cAmt, mix);
    startNode(a, t);
    startNode(b, t);
    startNode(c, t);

    // The roughness: mix gain = (1 - rough) ± rough, i.e. it swings between 1 - 2·rough and 1.
    const lfo = keep(nodes.newOsc('sine', AUDIO.DREAD.roughHz));
    const lfoAmt = keep(nodes.newGain(AUDIO.DREAD.rough));
    connect(lfo, lfoAmt);
    connect(lfoAmt, mix.gain);
    startNode(lfo, t);
  }

  /**
   * The torch the player is carrying: a quiet band-passed noise bed (the flame) that the sparse
   * crackle pops in `update()` sit on top of. Level follows the fuel, so a dying torch also
   * *sounds* thin — a second channel for the information the shrinking light radius carries.
   */
  function buildTorch() {
    torchGain = keep(nodes.newGain(0));
    const body = keep(nodes.newFilter('bandpass', 760, 0.55));
    connect(body, torchGain);
    connect(torchGain, sfxBus);
    const src = keep(nodes.newNoise());
    connect(src, body);
    const t = now();
    if (typeof src.start === 'function') src.start(t, rng.range(0, AUDIO.NOISE_SECONDS * 0.5));

    // Breathing flame: slow random-ish movement of the band, two LFOs at incommensurate rates so
    // the pattern never audibly repeats.
    const lfoA = keep(nodes.newOsc('sine', 0.31));
    const ampA = keep(nodes.newGain(180));
    connect(lfoA, ampA);
    connect(ampA, body.frequency);
    startNode(lfoA, t);
    const lfoB = keep(nodes.newOsc('sine', 0.073));
    const ampB = keep(nodes.newGain(90));
    connect(lfoB, ampB);
    connect(ampB, body.frequency);
    startNode(lfoB, t);
  }

  /**
   * Register an always-on node for teardown.
   * @template T
   * @param {T} node
   * @returns {T}
   */
  function keep(node) {
    persistent.push(node);
    return node;
  }

  /**
   * Register an always-on oscillator whose pitch follows the level key.
   * @template T
   * @param {T} node an oscillator
   * @param {number} hz its frequency in the level-1 key
   * @returns {T}
   */
  function keyed(node, hz) {
    keyedParams.push(/** @type {any} */ (node).frequency);
    keyedHz.push(hz);
    return node;
  }

  /**
   * Push the current key into the sustained layers.
   *
   * Split out of `setDepth` and called again from the tail of `buildGraph()` so the key is
   * **idempotent with respect to graph construction**. `setDepth` used to commit `depthLevel` and
   * only then check whether the graph existed: a call that landed before the first gesture built it
   * latched that level forever, and the drone and portal hum would stay in the level-1 key for the
   * rest of the run while the bell, the plucks and the gem ladder transposed around them — a silent,
   * permanent breach of this file's own "In key" invariant. Applying the key wherever the graph
   * appears removes the ordering dependency instead of documenting it.
   */
  function applyKey(key, depth01, t) {
    // No liveness guard is needed: `keyedParams` is empty and `droneTone` null until the graph
    // exists, so a call from `setDepth` before unlock walks an empty list and returns.
    for (let i = 0; i < keyedParams.length; i++) {
      pTarget(keyedParams[i], keyedHz[i] * key, t, AUDIO.TC.key);
    }
    if (droneTone) {
      pTarget(
        droneTone.frequency,
        AUDIO.MUSIC.droneCut * lerp(1, AUDIO.MUSIC.droneCutFloor, depth01),
        t,
        AUDIO.TC.key,
      );
    }
  }

  /** Low sustained drone under the generative plucks. */
  function buildDrone() {
    droneGain = keep(nodes.newGain(AUDIO.DRONE_GAIN));
    const tone = keep(nodes.newFilter('lowpass', AUDIO.MUSIC.droneCut, 0.8));
    droneTone = tone;
    connect(tone, droneGain);
    connect(droneGain, musicBus);

    const t = now();
    const root = AUDIO.MUSIC.droneHz;
    const a = keyed(keep(nodes.newOsc('sawtooth', root)), root);
    const b = keyed(keep(nodes.newOsc('sawtooth', root * 1.004)), root * 1.004);
    // 3:2 exactly. The equal-tempered fifth (2^(7/12) = 1.498307) is what used to be here under a
    // comment claiming just intonation; a drone is the one place the pure ratio is free, because
    // nothing modulates and the fifth's own second harmonic then lands exactly on the saws' third.
    const fifth = keyed(keep(nodes.newOsc('sine', root * 1.5)), root * 1.5);
    const mix = keep(nodes.newGain(0.3));
    connect(a, mix);
    connect(b, mix);
    connect(fifth, mix);
    connect(mix, tone);
    startNode(a, t);
    startNode(b, t);
    startNode(fifth, t);

    const lfo = keep(nodes.newOsc('sine', 0.045));
    const lfoAmt = keep(nodes.newGain(120));
    connect(lfo, lfoAmt);
    connect(lfoAmt, tone.frequency);
    startNode(lfo, t);
  }

  /**
   * Disconnect every always-on node and forget the keyed-param tables. Best-effort by definition:
   * this runs on `pagehide` and after a fatal error, and there is nothing left to degrade to.
   */
  function teardown() {
    keyedParams.length = 0;
    keyedHz.length = 0;
    for (let i = 0; i < persistent.length; i++) {
      const node = persistent[i];
      if (!node) continue;
      try {
        if (typeof node.stop === 'function') node.stop();
      } catch {
        /* not a source */
      }
      try {
        if (typeof node.disconnect === 'function') node.disconnect();
      } catch {
        /* already gone */
      }
    }
    persistent.length = 0;
  }

  const graph = {
    build: buildGraph,
    applyKey,
    teardown,
    noiseBuffer: () => noiseBuffer,
    get master() {
      return master;
    },
    get sfxBus() {
      return sfxBus;
    },
    get musicBus() {
      return musicBus;
    },
    get sfxSend() {
      return sfxSend;
    },
    get musicSend() {
      return musicSend;
    },
    get portalGain() {
      return portalGain;
    },
    get portalFilter() {
      return portalFilter;
    },
    get portalPan() {
      return portalPan;
    },
    get droneGain() {
      return droneGain;
    },
    get torchGain() {
      return torchGain;
    },
    get dreadGain() {
      return dreadGain;
    },
    get dreadFilter() {
      return dreadFilter;
    },
  };
  return graph;
}
