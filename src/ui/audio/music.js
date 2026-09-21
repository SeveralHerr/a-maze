// @ts-check
/**
 * A-MAZE — the key, the depth ramp and the generative phrase engine (ARCHITECTURE.md §4.6).
 *
 * Two pieces of state that are really one idea: **what key the dungeon is in right now**, and
 * **what the line is playing in it**.
 *
 * - *The key.* One 10-note bag in one register for the ~13 minutes a deep level runs is the length
 *   at which any generative line starts to sound like a loop, so the whole ambience transposes
 *   every level: A → G → C → E → A… `key()` is the multiplier every pitched thing in the engine
 *   scales by — drone, portal hum, descent bell, fanfare, gem ladder, plucks — which is what the
 *   module's "In key" invariant means in practice.
 * - *The line.* A motif is a short random **walk** through the pentatonic that ends on the root or
 *   the fifth; a phrase is a pass over it, stated then varied; every `evolveEvery` phrases the
 *   motif itself mutates. The walk follows the two oldest rules of melody writing — move mostly by
 *   step, and allow at most one leap per motif, immediately answered by a gap-fill step the other
 *   way — which is the difference between a tune and a random-note generator.
 *
 * Everything here is **allocation-free**: the motif, its rhythm and the phrase being played live in
 * three fixed typed arrays, so composing, varying and evolving a motif allocates nothing at all.
 *
 * Split out of `audio.js` because none of it touches WebAudio: it decides *which note, when*, and
 * hands the note to a callback. That also makes it the one part of the engine that is directly
 * unit-testable without a context.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { clamp01, lerp } from '../../core/math.js';

import { AUDIO, MUSIC_KEYS, degreeSemis, semitone } from './constants.js';

/** @typedef {import('../../core/types.js').Rng} Rng */

/**
 * @typedef {Object} Music
 * @property {(level:number) => boolean} setDepth  true when the depth actually changed, so the
 *   caller knows to push the new key into the sustained layers
 * @property {() => number} depthLevel   the level the ambience is keyed to (0 = never set)
 * @property {() => number} depth01      how far down the depth ramp that level sits, 0..1
 * @property {() => number} key          frequency multiplier for the current level's key
 * @property {(degree:number) => number} degreeHz
 * @property {(t:number, audible:boolean, schedule:(t:number, degree:number, cadence:boolean) => void) => number} nextPluck
 */

/**
 * Create the key/phrase engine.
 * @param {Rng} rng the engine's RNG stream (deterministic per seed)
 * @returns {Music}
 */
export function createMusic(rng) {
  let depthLevel = 0; //   level the ambience is currently keyed to (0 = never set)
  let musicKey = 1; //     frequency multiplier for that level's key
  let gapScale = 1; //     pluck-gap multiplier: deeper levels are denser

  /**
   * The level's motif (scale degrees) and its rhythm (pulses to the next note), plus the phrase
   * currently being played — a copy of the motif with this pass's variation applied. All fixed-size
   * typed arrays: generating or varying a phrase allocates nothing.
   */
  const MOTIF_CAP = 8;
  const motif = new Int8Array(MOTIF_CAP);
  const motifPulses = new Uint8Array(MOTIF_CAP);
  let motifLen = 0; //      0 = no motif yet (generated lazily on the first note)
  const phrase = new Int8Array(MOTIF_CAP);
  let phraseStep = 0; //    index of the next note in `phrase`
  let phraseCount = 0; //   phrases played since the motif was (re)generated
  let lastDegree = 7; //    previous note, so a new motif starts near where the line left off

  /**
   * Key the ambience to a depth: pick the level's key, tighten the pluck gaps and start a fresh
   * motif. Called from the `levelStart` event and from `update()` (whichever notices the new level
   * first); a repeat call for the same level does nothing and returns false.
   *
   * The caller is what glides the sustained layers into the new key — see `applyKey` in audio.js.
   * @param {number} level 1-based
   * @returns {boolean} true when the depth changed
   */
  function setDepth(level) {
    const lv = Number.isFinite(level) && level >= 1 ? Math.floor(level) : 1;
    if (lv === depthLevel) return false;
    depthLevel = lv;
    musicKey = semitone(MUSIC_KEYS[(lv - 1) % MUSIC_KEYS.length]);
    // Deeper levels run longer, so the line has to arrive more often to cover the same minutes.
    gapScale = lerp(1, AUDIO.MUSIC.gapFloor, depth01());
    // A new depth gets a new motif (composed lazily on its first note, so no RNG is spent here).
    motifLen = 0;
    phraseStep = 0;
    return true;
  }

  /** How far down the depth ramp the current level sits, 0..1. @returns {number} */
  function depth01() {
    return clamp01((depthLevel - 1) / Math.max(1, AUDIO.MUSIC.depthSpan - 1));
  }

  /**
   * Frequency of a pentatonic degree in the current level key. Degree 0 is `root/2` (A3 at level 1),
   * degree 5 is `root`, degree 10 is `root·2`.
   * @param {number} degree integer, may be negative
   * @returns {number} Hz
   */
  function degreeHz(degree) {
    return AUDIO.MUSIC.root * 0.5 * musicKey * semitone(degreeSemis(degree));
  }

  /**
   * The home degree (the root or the fifth, in any octave) a phrase whose penultimate note is `d`
   * resolves to. Phrases cadence there, which is what makes a run of notes sound like a sentence
   * ending. The nearest home *other than `d` itself* — a phrase that simply repeats its last note
   * does not land, it stalls — preferring the one below on a tie, because falling cadences settle.
   * @param {number} d
   * @returns {number}
   */
  function cadenceNear(d) {
    let best = AUDIO.PHRASE.degreeLo;
    let bestDist = Infinity;
    for (let c = AUDIO.PHRASE.degreeLo; c <= AUDIO.PHRASE.degreeHi; c++) {
      const pc = ((c % 5) + 5) % 5;
      if (c === d || (pc !== 0 && pc !== 3)) continue; // degree 0 = root, degree 3 = fifth
      const dist = Math.abs(c - d);
      if (dist < bestDist || (dist === bestDist && c < d)) {
        best = c;
        bestDist = dist;
      }
    }
    return best;
  }

  /** @param {number} d @returns {number} */
  function clampDegree(d) {
    return d < AUDIO.PHRASE.degreeLo
      ? AUDIO.PHRASE.degreeLo
      : d > AUDIO.PHRASE.degreeHi
        ? AUDIO.PHRASE.degreeHi
        : d;
  }

  /**
   * Move one inner note of `arr` a scale step, in whichever direction keeps it a *step* from both
   * neighbours: different from each (a repeated note sounds like a stuck key, not a new idea) and
   * no more than two degrees away (so variations accumulated over a long level can never drift the
   * motif into leaps). When neither direction qualifies the note is left alone.
   * @param {Int8Array} arr
   * @param {number} i 1..motifLen-2
   */
  function nudge(arr, i) {
    const dir = rng.chance(0.5) ? 1 : -1;
    for (let k = 0; k < 2; k++) {
      const cand = clampDegree(arr[i] + (k === 0 ? dir : -dir));
      const a = cand - arr[i - 1];
      const b = cand - arr[i + 1];
      if (cand !== arr[i] && a !== 0 && b !== 0 && a <= 2 && a >= -2 && b <= 2 && b >= -2) {
        arr[i] = cand;
        return;
      }
    }
  }

  /**
   * Compose (or, with `evolve`, mutate) the level's motif: a short random *walk* through the scale
   * that ends on the root or the fifth, with a rhythm on the pulse grid whose final note is held
   * longest. Writes the pre-allocated arrays only.
   *
   * The walk follows the two oldest rules of melody writing: move mostly by step (one degree two
   * times in three, two degrees most of the rest), and allow at most **one leap** per motif, which
   * is immediately answered by a step the other way (gap fill). It never repeats a note in place.
   * @param {boolean} evolve keep the shape of the current motif, change its interior
   */
  function composeMotif(evolve) {
    const P = AUDIO.PHRASE;
    if (evolve && motifLen > 0) {
      // Nudge one or two inner notes and maybe shift the whole figure a degree: the listener
      // still recognises the idea, but it has moved on.
      const moves = 1 + rng.int(2);
      for (let m = 0; m < moves; m++) nudge(motif, 1 + rng.int(Math.max(1, motifLen - 2)));
      if (rng.chance(0.4)) {
        const shift = rng.chance(0.5) ? 1 : -1;
        let fits = true;
        for (let i = 0; i < motifLen; i++) {
          const moved = motif[i] + shift;
          if (moved < P.degreeLo || moved > P.degreeHi) fits = false;
        }
        if (fits) for (let i = 0; i < motifLen; i++) motif[i] += shift;
      }
      motif[motifLen - 1] = cadenceNear(motif[motifLen - 2]);
      return;
    }
    motifLen = P.motifMin + rng.int(P.motifMax - P.motifMin + 1);
    const mid = (P.degreeLo + P.degreeHi) * 0.5;
    let d = clampDegree(lastDegree + rng.int(5) - 2);
    let leapt = false;
    let fill = 0; // direction the next note must step in after a leap (0 = free)
    for (let i = 0; i < motifLen; i++) {
      motif[i] = d;
      motifPulses[i] = 1 + rng.int(P.noteMaxPulses - 1); // 1..noteMaxPulses-1 inside the phrase
      let size;
      let up;
      if (fill !== 0) {
        size = 1;
        up = fill > 0;
        fill = 0;
      } else {
        const r = rng.next();
        size = r < 0.66 ? 1 : r < 0.95 || leapt ? 2 : 3;
        // Lean back toward the middle of the range so the walk does not pin itself to an edge.
        up = rng.next() < 0.5 + (mid - d) * 0.06;
        if (size === 3) {
          leapt = true;
          fill = up ? -1 : 1;
        }
      }
      let next = clampDegree(d + (up ? size : -size));
      if (next === d) next = clampDegree(d + (up ? -size : size)); // bounced off an edge
      d = next;
    }
    motif[motifLen - 1] = cadenceNear(motif[motifLen - 2]);
    motifPulses[motifLen - 1] = P.noteMaxPulses; // the cadence note is held longest
    phraseCount = 0;
  }

  /**
   * Load the next pass of the motif into `phrase`. Even passes state the motif; odd passes vary it
   * (a sequence one degree up or down, or one inner note answered a step away), always keeping the
   * cadence on a home degree. Every `evolveEvery` passes the motif itself evolves.
   */
  function beginPhrase() {
    if (motifLen === 0) composeMotif(false);
    else if (phraseCount > 0 && phraseCount % AUDIO.PHRASE.evolveEvery === 0) composeMotif(true);
    for (let i = 0; i < motifLen; i++) phrase[i] = motif[i];
    if (phraseCount % 2 === 1) {
      if (rng.chance(0.5)) {
        // A sequence: the same shape a degree higher or lower (only if it fits the range intact).
        const shift = rng.chance(0.5) ? 1 : -1;
        let fits = true;
        for (let i = 0; i < motifLen - 1; i++) {
          const moved = phrase[i] + shift;
          if (moved < AUDIO.PHRASE.degreeLo || moved > AUDIO.PHRASE.degreeHi) fits = false;
        }
        if (fits) for (let i = 0; i < motifLen - 1; i++) phrase[i] += shift;
      } else {
        nudge(phrase, 1 + rng.int(Math.max(1, motifLen - 2)));
      }
      phrase[motifLen - 1] = cadenceNear(phrase[motifLen - 2]);
    }
    phraseCount++;
    phraseStep = 0;
  }

  /**
   * Advance the phrase engine by one note: hand it to `schedule` at `t` (unless `audible` is false
   * — the line keeps its place while music is muted) and return the gap to the next onset, in
   * seconds, on the pulse grid.
   * @param {number} t
   * @param {boolean} audible
   * @param {(t:number, degree:number, cadence:boolean) => void} schedule
   * @returns {number}
   */
  function nextPluck(t, audible, schedule) {
    if (motifLen === 0 || phraseStep >= motifLen) beginPhrase();
    const i = phraseStep++;
    const degree = phrase[i];
    lastDegree = degree;
    const cadence = i === motifLen - 1;
    if (audible) schedule(t, degree, cadence);
    const P = AUDIO.PHRASE;
    let pulses = motifPulses[i];
    // Deeper levels shorten the *rests between phrases* (gapScale < 1) — the phrase itself keeps
    // its rhythm, so the line gets more frequent without turning into a stream of eighth notes.
    if (cadence) {
      const rest = P.restMin + rng.int(P.restMax - P.restMin + 1);
      pulses += Math.max(1, Math.round(rest * gapScale));
    }
    return P.pulse * pulses;
  }

  return {
    setDepth,
    depthLevel: () => depthLevel,
    depth01,
    key: () => musicKey,
    degreeHz,
    nextPluck,
  };
}
