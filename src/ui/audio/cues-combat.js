// @ts-check
/**
 * A-MAZE — the New Descent combat cues (ARCHITECTURE.md §4.11).
 *
 * The mode's whole read is **telling the two creatures apart**, and in a torch-lit corridor the ear
 * gets there before the eye does. So the split is carried by material, not by volume: a crawler is
 * a dry shell that cracks and ticks; a wraith is cloth and cold air that gives with a low sigh and
 * never cracks at all. Every one of these is panned, because the one behind you is the one that
 * matters and the side is the only thing stereo can honestly tell you.
 *
 * The Deep wave (§4.13) added two more creatures, so "which one" is no longer `wraith ? a : b`:
 * every per-kind cue is a lookup in a **kind-keyed table** (`KINDS`), the two original voices live
 * here, the Gorger's and the Pilferer's arrive from `cues-deep.js`, and a kind nobody has voiced
 * yet falls back to the crawler instead of throwing — a creature with the wrong voice is a bug
 * report, a creature that silences the fight is a broken game.
 *
 * Kept apart from `cues.js` because this is one mode's vocabulary: `'classic'` never emits any of
 * these events, and a reviewer asking "what does combat sound like" should get one file.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { AUDIO, PRI } from './constants.js';

/** @typedef {import('./music.js').Music} Music */
/** @typedef {import('../../core/types.js').Rng} Rng */
/** @typedef {import('./cues.js').SfxTone} SfxTone */
/** @typedef {import('./cues.js').SfxNoise} SfxNoise */
/** @typedef {import('./cues-deep.js').KindVoice} KindVoice */

/**
 * Build the combat cue vocabulary.
 *
 * @param {Object} deps
 * @param {() => number} deps.now
 * @param {Rng} deps.rng
 * @param {Music} deps.music   the level key — a kill resolves in it
 * @param {SfxTone} deps.sfx
 * @param {SfxNoise} deps.sfxNoise
 * @param {Record<string, KindVoice>} [deps.kinds]  more creature voices, keyed by `EnemyKind`
 * @param {(t:number, pan:number) => void} [deps.spikeStab]  the steel half of a spiked wall
 */
export function createCombatCues({ now, rng, music, sfx, sfxNoise, kinds, spikeStab }) {
  /**
   * Audio-clock time of the last wake cue, for the pack rate limit (see `playWake`). Six creatures
   * noticing the player in the same second played six identical cues on top of each other, which
   * is a click rather than six things.
   */
  let lastWakeAt = -1e9;

  /**
   * A crawler: a dry shell. It CRACKS when hit, rattles when it wakes, ticks faster as it winds up.
   * @type {KindVoice}
   */
  const crawler = {
    hit(t, pan) {
      // The crack: a hard, short, high burst over a dry body thump.
      sfxNoise('bandpass', 3100 * rng.range(0.9, 1.1), 900, 2.4, t, 0.001, 0.07, 0.24, PRI.STING, 0.08, pan);
      sfxNoise('lowpass', 420, 180, 0.9, t, 0.002, 0.13, 0.2, PRI.CUE, 0.06, pan);
    },
    wake(t, pan, bend) {
      // Six fast dry ticks: legs finding purchase on stone.
      for (let i = 0; i < 6; i++) {
        const f = 1900 * bend * rng.range(0.85, 1.2);
        sfxNoise('bandpass', f, f * 0.7, 3.4, t + i * 0.035 + rng.range(0, 0.012), 0.001, 0.035, 0.12, PRI.CUE, 0.12, pan);
      }
      sfxNoise('lowpass', 300, 200, 0.9, t, 0.01, 0.2, 0.07, PRI.CUE, 0.2, pan);
    },
    wind(t, pan) {
      for (let i = 0; i < 4; i++) {
        // Accelerating: the gaps shorten, which is what "about to" sounds like.
        const at = t + i * (0.075 - i * 0.012);
        sfxNoise('bandpass', 2400 + i * 260, 1500, 3.6, at, 0.001, 0.03, 0.1, PRI.CUE, 0.06, pan);
      }
    },
  };

  /**
   * A wraith: cloth and cold air. It gives with a low sigh, wakes as a rising breath, and winds up
   * as one cold tone bending upward.
   * @type {KindVoice}
   */
  const wraith = {
    hit(t, pan) {
      sfxNoise('lowpass', 900, 260, 0.9, t, 0.004, 0.2, 0.2, PRI.STING, 0.16, pan);
      sfx('sine', 190, 120, t, 0.006, 0.22, 0.1, PRI.CUE, 0.2, 0, 0, pan);
    },
    wake(t, pan, bend) {
      // A rising, breathy band of noise — air moving where there is no mouth.
      sfxNoise('bandpass', 420 * bend, 1450 * bend, 1.6, t, 0.16, 0.62, 0.15, PRI.CUE, 0.34, pan);
      sfx('sine', music.degreeHz(1) * bend, music.degreeHz(6) * bend, t + 0.04, 0.12, 0.5, 0.055, PRI.CUE, 0.4, 0, 0, pan);
    },
    wind(t, pan) {
      sfx('triangle', music.degreeHz(2), music.degreeHz(8), t, 0.03, 0.5, 0.075, PRI.CUE, 0.22, 0, 0, pan);
      sfxNoise('highpass', 2600, 4200, 0.8, t + 0.12, 0.1, 0.34, 0.05, PRI.CUE, 0.18, pan);
    },
  };

  /**
   * Every creature's voice, keyed by `EnemyKind`. A `Map`, not an object literal: the key comes off
   * an event, and `table['constructor']` on a plain object is a function that is not a voice.
   * @type {Map<string, KindVoice>}
   */
  const KINDS = new Map([
    ['crawler', crawler],
    ['wraith', wraith],
  ]);
  if (kinds) for (const k of Object.keys(kinds)) KINDS.set(k, kinds[k]);

  /**
   * The voice for a kind; the crawler's for one nobody has voiced. Never throws, never allocates.
   * @param {string} kind
   * @returns {KindVoice}
   */
  function voiceOf(kind) {
    return KINDS.get(kind) || crawler;
  }

  /**
   * The sword cutting air: one short band-passed noise sweep falling in pitch, which is what a
   * swung blade actually is. Deliberately quiet and dry — it fires several times a second in a
   * fight, so anything with a tail or a tone in it becomes a machine gun inside two exchanges.
   * A swing that connects is not voiced here; the impact speaks for it.
   * @param {boolean} hit
   */
  function playSwing(hit) {
    const t = now();
    const top = 2600 * rng.range(0.92, 1.08);
    sfxNoise('bandpass', top, top * 0.3, 1.1, t, 0.006, hit ? 0.09 : 0.15, hit ? 0.1 : 0.14, PRI.CUE, 0.03);
  }

  /**
   * The sword landing. Two different impacts, because the two creatures are two different
   * materials and the mode's whole read is telling them apart: a crawler is a dry shell that
   * CRACKS, a wraith is cloth and cold air that gives with a low sigh and no crack at all.
   * A kill adds a longer, lower tail underneath so a death is audibly a death and not a fourth hit.
   * @param {string} kind an `EnemyKind`; an unknown one is voiced as a crawler
   * @param {boolean} killed
   * @param {number} [pan]
   */
  function playEnemyHit(kind, killed, pan = 0) {
    const t = now();
    voiceOf(kind).hit(t, pan);
    if (killed) {
      // A falling minor third into the reverb, in the level's key, so a kill reads as resolved.
      sfx('triangle', music.degreeHz(3), music.degreeHz(0), t + 0.03, 0.01, 0.55, 0.13, PRI.STING, 0.42, 0, 0, pan);
      sfxNoise('lowpass', 500, 120, 0.7, t + 0.02, 0.01, 0.42, 0.16, PRI.CUE, 0.24, pan);
    }
  }

  /**
   * A creature noticing the player, from wherever it is standing.
   *
   * The most important sound in the mode and the quietest: it is the only warning that something
   * outside the torchlight has started coming, and it has to carry from across a corridor without
   * telling the player what or exactly where. A crawler's is a dry chitinous rattle; a wraith's is
   * a cold intake of breath that rises. Both are panned, so at least the SIDE is knowable.
   *
   * The Gorger is exempt from the pack limit: there are one or two on a floor, its wake is the one
   * the player most needs, and it must never be the cue a crawler 100 ms earlier swallowed.
   * @param {string} kind an `EnemyKind`; an unknown one is voiced as a crawler
   * @param {number} [pan]
   */
  function playWake(kind, pan = 0) {
    const t = now();
    if (kind === 'gorger') {
      voiceOf(kind).wake(t, pan, rng.range(0.94, 1.06));
      return;
    }
    // Six creatures noticing the player in the same second played six identical cues on top of each
    // other, which is a click rather than six things. Rate-limited, and every one is pitched a
    // little differently, so a pack sounds like a pack.
    if (t - lastWakeAt < AUDIO.WAKE_GAP) return;
    lastWakeAt = t;
    voiceOf(kind).wake(t, pan, rng.range(0.86, 1.18));
  }

  /**
   * A creature winding up to strike — the telegraph, in sound.
   *
   * Short, rising and unmistakably ABOUT to happen, so it can be answered by stepping back rather
   * than only by seeing it. Pitched apart from every other combat voice: a crawler's is a fast dry
   * tick-tick-tick that accelerates, a wraith's a single cold tone bending upward over its longer
   * wind-up. Both are panned, because the one behind you is the one that matters.
   * @param {string} kind an `EnemyKind`; an unknown one is voiced as a crawler
   * @param {number} [pan]
   */
  function playWind(kind, pan = 0) {
    voiceOf(kind).wind(now(), pan);
  }

  /**
   * Something landing a blow on the PLAYER. The one cue in the mode that must never be missed, so
   * it is the loudest thing in it and sits where nothing else does: a hard low thud with a detuned
   * minor second over it — the same interval the low-fuel warning uses, because both mean the same
   * thing to a player, which is that the run is in danger.
   *
   * A spiked wall (§4.13, `kind:'spikes'`) hurts through the same `hurtPlayer` a creature does, so it
   * keeps the whole of this cue — the danger must sound like the danger — and adds the steel.
   * @param {number} [pan]
   * @param {boolean} [spikes] the blow came from a spiked wall, not a creature
   */
  function playPlayerHit(pan = 0, spikes = false) {
    const t = now();
    if (spikes && spikeStab) spikeStab(t, pan);
    sfxNoise('lowpass', 260, 90, 1.1, t, 0.001, 0.26, 0.42, PRI.STING, 0.12, pan);
    sfx('sawtooth', 124, 96, t, 0.002, 0.3, 0.16, PRI.STING, 0.3, 0, 0, pan);
    sfx('sawtooth', 131, 101, t + 0.01, 0.002, 0.28, 0.12, PRI.STING, 0.3, 0, 0, pan);
  }

  return {
    playSwing,
    playEnemyHit,
    playWake,
    playWind,
    playPlayerHit,
    /** The kinds that have a voice of their own (the rest borrow the crawler's) — for the gate. */
    voicedKinds: () => [...KINDS.keys()],
  };
}
