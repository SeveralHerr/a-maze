// @ts-check
/**
 * A-MAZE — the WebAudio surface this engine is written against (ARCHITECTURE.md §4.6).
 *
 * Every function here tolerates a **partial implementation**: a context missing
 * `createStereoPanner`, an `AudioParam` with no `exponentialRampToValueAtTime`, a node whose `type`
 * is read-only, a `document` that refuses listeners. That tolerance is not defensive padding — it
 * is what lets the whole module be unit-tested against a fake context in Node, and what keeps a
 * locked-down or exotic browser silent-but-working instead of throwing on the first cue.
 *
 * Split out of `audio.js` because none of it knows anything about the game: it is the adapter layer
 * between a synthesis engine and whatever the platform actually implements.
 *
 * Allowed imports per §2: `src/core` only. This file needs none.
 */

/**
 * A minimal structural view of the WebAudio surface this module uses. Typed loosely on purpose:
 * the module is written to survive partial implementations (and test fakes) that are missing
 * optional pieces such as `createStereoPanner` or `exponentialRampToValueAtTime`.
 * @typedef {any} AnyNode
 * @typedef {any} AnyParam
 * @typedef {any} AnyCtx
 */

/**
 * The four node constructors the engine uses, bound to one context.
 * @typedef {Object} NodeKit
 * @property {AnyCtx} ctx                              the context they build into
 * @property {(v:number) => AnyNode} newGain
 * @property {(type:string, freq:number, q?:number) => AnyNode} newFilter
 * @property {(type:string, freq:number) => AnyNode} newOsc
 * @property {() => AnyNode} newNoise                  a looping source on the shared noise buffer
 */

/**
 * Default context factory. Kept out of `createAudio` so it can be replaced wholesale in tests.
 * @returns {AnyCtx|null} null when the platform has no WebAudio at all
 */
export function defaultContextFactory() {
  const g = /** @type {any} */ (globalThis);
  const Ctor = g.AudioContext || g.webkitAudioContext;
  if (typeof Ctor !== 'function') return null;
  // 'interactive' asks for the smallest buffer the device will give us: footsteps that lag behind
  // the head bob by 40 ms read as broken.
  try {
    return new Ctor({ latencyHint: 'interactive' });
  } catch {
    return new Ctor();
  }
}

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Routing and AudioParam scheduling
// ══════════════════════════════════════════════════════════════════════════════════════════════

/** @param {AnyNode} a @param {AnyNode} b */
export function connect(a, b) {
  if (a && b && typeof a.connect === 'function') a.connect(b);
}

/** @param {AnyParam} p @param {number} v @param {number} t */
export function pSet(p, v, t) {
  if (!p) return;
  if (typeof p.setValueAtTime === 'function') p.setValueAtTime(v, t);
  else p.value = v;
}

/** Linear ramp with an implicit anchor — callers always `pSet` first. */
export function pLin(p, v, t) {
  if (!p) return;
  if (typeof p.linearRampToValueAtTime === 'function') p.linearRampToValueAtTime(v, t);
  else p.value = v;
}

/**
 * Exponential ramp. WebAudio forbids 0 (and sign changes), so the target is floored at a value
 * that is inaudible anyway; envelopes therefore end with a tiny DC offset which the following
 * `stop()` removes.
 */
export function pExp(p, v, t) {
  if (!p) return;
  const safe = v > 1e-4 ? v : 1e-4;
  if (typeof p.exponentialRampToValueAtTime === 'function') {
    p.exponentialRampToValueAtTime(safe, t);
  } else p.value = safe;
}

/** @param {AnyParam} p @param {number} v @param {number} t @param {number} tc */
export function pTarget(p, v, t, tc) {
  if (!p) return;
  if (typeof p.setTargetAtTime === 'function') p.setTargetAtTime(v, t, tc);
  else p.value = v;
}

/** @param {AnyNode} node @param {number} t */
export function startNode(node, t) {
  if (typeof node.start === 'function') node.start(t);
}

/**
 * Bind the node constructors to one context.
 *
 * WHY a kit built at unlock rather than four closures reading a mutable `ctx`: the context is
 * created exactly once and every node in the engine is built while it is live, so binding it here
 * removes a null check from four functions on the hot path and makes the dependency explicit for
 * the three modules (`voices`, `graph`, `cues`) that need to build nodes.
 *
 * @param {AnyCtx} ctx
 * @param {() => number} now       earliest safe scheduling time on the ctx clock
 * @param {() => AnyNode} noise    the shared white-noise AudioBuffer (built after the kit exists)
 * @returns {NodeKit}
 */
export function createNodeKit(ctx, now, noise) {
  return {
    ctx,

    /**
     * @param {number} v initial gain
     * @returns {AnyNode}
     */
    newGain(v) {
      const g = ctx.createGain();
      pSet(g.gain, v, now());
      return g;
    },

    /**
     * @param {string} type biquad type
     * @param {number} freq Hz
     * @param {number} [q]
     * @returns {AnyNode}
     */
    newFilter(type, freq, q) {
      const f = ctx.createBiquadFilter();
      try {
        f.type = type;
      } catch {
        /* some fakes expose `type` as read-only — the routing is what matters */
      }
      pSet(f.frequency, freq, now());
      if (q !== undefined) pSet(f.Q, q, now());
      return f;
    },

    /**
     * @param {string} type oscillator type
     * @param {number} freq Hz
     * @returns {AnyNode}
     */
    newOsc(type, freq) {
      const o = ctx.createOscillator();
      try {
        o.type = type;
      } catch {
        /* ignore — see newFilter */
      }
      pSet(o.frequency, freq, now());
      return o;
    },

    /**
     * A looping white-noise source. One shared buffer, random read offset per voice so repeated
     * bursts never sound identical.
     * @returns {AnyNode}
     */
    newNoise() {
      const s = ctx.createBufferSource();
      s.buffer = noise();
      s.loop = true;
      return s;
    },
  };
}

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Host-environment helpers (no engine state)
// ══════════════════════════════════════════════════════════════════════════════════════════════

export function noop() {}

/**
 * @param {unknown} v
 * @param {number} fallback
 * @returns {number}
 */
export function numberOr(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * @param {unknown} d explicit document option
 * @returns {any|null} an object with add/removeEventListener, or null
 */
export function resolveDoc(d) {
  if (d === null) return null;
  const candidate =
    d === undefined ? /** @type {any} */ (globalThis).document : /** @type {any} */ (d);
  if (!candidate || typeof candidate.addEventListener !== 'function') return null;
  return candidate;
}

/** @param {any} target @param {string} type @param {Function} fn */
export function addListener(target, type, fn) {
  try {
    target.addEventListener(type, fn, { passive: true });
  } catch {
    try {
      target.addEventListener(type, fn);
    } catch {
      /* a document that refuses listeners just means no auto-unlock / no auto-suspend */
    }
  }
}

/** @param {any} target @param {string} type @param {Function} fn */
export function removeListener(target, type, fn) {
  try {
    if (typeof target.removeEventListener === 'function') target.removeEventListener(type, fn);
  } catch {
    /* ignore */
  }
}

/**
 * Call an optional context method (`resume`/`suspend`/`close`) without caring whether it exists,
 * throws, or returns a promise that rejects. WHY the rejection handler lives here: every one of
 * these can reject in normal operation (resume without a gesture, suspend/close on a closed
 * context), and an unhandled rejection is console output production must not print.
 * @param {any} obj
 * @param {string} method
 * @returns {any} whatever the method returned (with its rejection already handled), or undefined
 */
export function callSafe(obj, method) {
  try {
    if (obj && typeof obj[method] === 'function') {
      const p = obj[method]();
      if (p && typeof p.catch === 'function') p.catch(noop);
      return p;
    }
  } catch {
    /* suspend() on an already-closed context throws — harmless */
  }
  return undefined;
}
