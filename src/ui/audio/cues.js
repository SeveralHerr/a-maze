// @ts-check
/**
 * A-MAZE — the cue vocabulary (ARCHITECTURE.md §4.6, §4.8, §4.9).
 *
 * One function per thing that can happen in the game, each built from the two primitives in
 * `synth.js` through the bus-bound `sfx()` / `sfxNoise()` handed in below. Nothing here knows about
 * the mixer, the context lifecycle or the event queue: a cue takes what happened and schedules
 * sound for it. The New Descent vocabulary (§4.11) is one mode's own file, `cues-combat.js`, the
 * Deep wave's (§4.13) is `cues-deep.js`, and both are spread into the object this returns.
 *
 * Two invariants live in this file and nowhere else, because this is where they are actually kept:
 *
 * - **Audible on small speakers.** Phone speakers roll off below ~250 Hz and laptops below
 *   ~150 Hz, so every body cue (heartbeat, bump, footstep) pairs its low thump with a transient or
 *   harmonic above 200 Hz. A gameplay warning that only exists at 40–68 Hz does not exist on a
 *   phone.
 * - **In key.** Every pitched cue that sounds over the ambience (gem ladder, bell, fanfare, record
 *   chord, kill tail) is derived from the current level key through `music`, so nothing rubs
 *   against the drone.
 *
 * The state that lives here is per-cue memory only — combo ladders and rate limits — and every
 * piece of it exists to stop one event type from machine-gunning itself.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { clamp01, lerp } from '../../core/math.js';

import { createCombatCues } from './cues-combat.js';
import { createDeepCues } from './cues-deep.js';
import {
  AUDIO,
  BELL_NOTES,
  FANFARE_ARP,
  FANFARE_CHORD,
  NEW_BEST_TRIAD,
  PRI,
} from './constants.js';

/** @typedef {import('./music.js').Music} Music */
/** @typedef {import('../../core/types.js').Rng} Rng */

/**
 * `tone()` bound to the SFX bus and its reverb send.
 * @callback SfxTone
 * @param {string} type @param {number} f0 @param {number} f1 @param {number} t
 * @param {number} attack @param {number} dur @param {number} amp @param {number} pri
 * @param {number} [send] @param {number} [partial] @param {number} [partialAmp] @param {number} [pan]
 * @returns {boolean}
 */

/**
 * `noiseBurst()` bound to the SFX bus and its reverb send.
 * @callback SfxNoise
 * @param {string} filterType @param {number} f0 @param {number} f1 @param {number} q
 * @param {number} t @param {number} attack @param {number} dur @param {number} amp
 * @param {number} pri @param {number} [send] @param {number} [pan]
 * @returns {boolean}
 */

/**
 * @typedef {ReturnType<typeof createCues>} Cues
 */

/**
 * Build the cue vocabulary.
 *
 * @param {Object} deps
 * @param {() => number} deps.now            earliest safe scheduling time on the ctx clock
 * @param {Rng} deps.rng                     the engine's RNG stream
 * @param {Music} deps.music                 the level key (every pitched cue is derived from it)
 * @param {SfxTone} deps.sfx
 * @param {SfxNoise} deps.sfxNoise
 * @param {(v:number) => void} deps.setDuck  pull the music bus down under a sting
 * @param {(t:number) => void} deps.armHeartbeat
 */
export function createCues({ now, rng, music, sfx, sfxNoise, setDuck, armHeartbeat }) {
  let comboCount = 0;
  let comboUntil = 0; //  ctx time at which the gem combo lapses
  let lastStepAt = -1; //  rate limit so a stuck footstep event storm cannot machine-gun
  let lastMapAt = -Infinity; //  rate limit for the map-scroll cue (see `playMap`)
  let lastUiSoundAt = -1; // ctx time of the last UI blip, whatever path played it

  // The Deep wave (§4.13). Built first because the combat cues look two of their creature voices
  // and the spiked-wall stab up in it; `kinds` and `spikeStab` are wiring, not vocabulary, so they
  // are taken out of what gets spread into the public cue set below.
  const { kinds, spikeStab, ...deepCues } = createDeepCues({ now, rng, music, sfx, sfxNoise });

  /**
   * Footstep: a short band-passed grit burst plus a soft low thump for body weight.
   * Alternating feet get different centre frequencies so a walk cycle has a left/right feel, and
   * every step is detuned a few percent so a long corridor never turns into a drum machine.
   * @param {0|1} foot
   * @param {number} intensity 0 = crawl, 1 = full stride
   */
  function playFootstep(foot, intensity) {
    const t = now();
    // Hard rate limit: the sim emits one step per half bob cycle, but a pathological dt storm
    // must never turn that into a machine gun.
    if (t - lastStepAt < 0.08) return;
    lastStepAt = t;
    const amp = lerp(AUDIO.STEP_GAIN.min, AUDIO.STEP_GAIN.max, clamp01(intensity));
    const base = (foot === 0 ? 540 : 430) * rng.range(0.94, 1.07);
    const dur = lerp(0.1, 0.14, intensity);
    sfxNoise('bandpass', base, base * 0.55, 1.3, t, 0.005, dur, amp, PRI.STEP);
    // The thump carries a 2nd harmonic (164 → 108 Hz) so its weight survives a laptop speaker.
    sfx('sine', 82 * rng.range(0.95, 1.06), 54, t, 0.004, 0.1, amp * 0.5, PRI.STEP, 0, 2, 0.45);
  }

  /**
   * Wall bump: a low sine thud that sags, a dull noise body, and a short band-passed *slap* around
   * 650 Hz — the stone-contact transient, and the part of the cue a phone speaker can actually
   * play. Scales with the impact, so scraping a corner is a tap and running head-first into stone
   * is a wallop.
   * @param {number} strength 0..1 from the sim
   */
  function playBump(strength) {
    const s = clamp01(strength);
    const t = now();
    const amp = lerp(0.14, 0.46, s);
    // Inharmonic 2.3× partial: a knock on stone, not a tuned drum.
    sfx('sine', 126, 46, t, 0.004, lerp(0.18, 0.3, s), amp, PRI.CUE, 0.12, 2.3, 0.4);
    sfxNoise('lowpass', 420, 130, 0.9, t, 0.003, 0.13, amp * 0.5, PRI.CUE);
    // Band-passed white noise keeps only ~5 % of its power, hence the pre-filter gain above 1×.
    sfxNoise('bandpass', 700, 450, 0.8, t, 0.002, lerp(0.05, 0.08, s), amp * 2.2, PRI.CUE, 0.1);
  }


  /**
   * Gem pickup: a bright three-note arpeggio with an octave shimmer and a sparkle hiss, **in the
   * level key**. Degree 13 at level 1 is E5 (the chime this game shipped with); the figure is
   * `degree, degree+3, degree+5`, which from E spells C-major-over-E and from every other scale
   * step a fifth or a sixth plus the octave — always consonant, never outside the drone's scale.
   * Rapid successive pickups climb *one scale step* per combo, so sweeping a dead end plays a
   * rising pentatonic melody instead of the same chime nine times, or a whole-tone ladder that
   * leaves the key on its second rung.
   * @param {number} [pan] -1..1, where the gem was relative to the player's facing
   */
  function playGem(pan = 0) {
    const t = now();
    comboCount = t < comboUntil ? Math.min(comboCount + 1, AUDIO.COMBO_MAX) : 0;
    comboUntil = t + AUDIO.COMBO_WINDOW;
    const d = 13 + comboCount;
    const f0 = music.degreeHz(d);
    const f1 = music.degreeHz(d + 3);
    const f2 = music.degreeHz(d + 5);
    // The octave shimmer fades out as the ladder climbs, so a x7 combo does not turn to glass.
    const shimmer = lerp(0.22, 0.1, comboCount / AUDIO.COMBO_MAX);
    sfx('triangle', f0, f0, t, 0.004, 0.26, 0.17, PRI.CUE, 0.25, 2, shimmer, pan);
    sfx('triangle', f1, f1, t + 0.06, 0.004, 0.24, 0.15, PRI.CUE, 0.25, 2, shimmer * 0.9, pan);
    sfx('triangle', f2, f2, t + 0.12, 0.004, 0.34, 0.15, PRI.CUE, 0.3, 2, shimmer * 1.1, pan);
    sfxNoise('highpass', 5200, 9000, 0.7, t, 0.008, 0.22, 0.05, PRI.STEP, 0.2, pan);
  }

  /**
   * Oil flask: an upward noise sweep (the whoosh) over a warm rising tone (the refill).
   * @param {number} [pan] -1..1, where the flask was relative to the player's facing
   */
  function playOil(pan = 0) {
    const t = now();
    sfxNoise('bandpass', 320, 3600, 1.1, t, 0.09, 0.42, 0.2, PRI.CUE, 0.18, pan);
    sfx('triangle', 196, 294, t, 0.02, 0.5, 0.17, PRI.CUE, 0.22, 2, 0.18, pan);
    sfx('sine', 392, 587, t + 0.04, 0.03, 0.42, 0.08, PRI.CUE, 0, 0, 0.3, pan);
  }

  /**
   * Map scroll (§4.8): parchment unrolling, then a soft rising chime.
   *
   * The rustle is a run of short band-passed noise crackles climbing from ~1.8 to ~4.6 kHz over a
   * papery low-passed swish — the sound of dry vellum opening — and it deliberately has no tonal
   * body, which is what keeps it from being mistaken for the oil whoosh. The chime enters as the
   * scroll finishes opening: three soft sines rising through the level key (degrees 10 → 12 → 15,
   * i.e. root·2, a fourth up, an octave up) with a faint bell partial, slower and gentler than the
   * gem arpeggio and on its own register, so "the map" and "a gem" never read as the same event.
   * It does not touch the gem combo ladder. Rate-limited like the footsteps, although a level only
   * holds one scroll — a replayed event must never stack two.
   * @param {number} [pan] -1..1, where the scroll was relative to the player's facing
   */
  function playMap(pan = 0) {
    const t = now();
    if (t - lastMapAt < AUDIO.MAP.minGap) return;
    lastMapAt = t;
    // Parchment: the swish first, then the crackles, each a little later, brighter and quieter.
    sfxNoise('lowpass', 900, 2600, 0.6, t, 0.04, 0.36, 0.12, PRI.CUE, 0.12, pan);
    const n = AUDIO.MAP.crackles;
    for (let i = 0; i < n; i++) {
      const f = lerp(1800, 4600, i / (n - 1)) * rng.range(0.92, 1.08);
      const at = t + i * 0.055 + rng.range(0, 0.018);
      sfxNoise('bandpass', f, f * 0.8, 2.2, at, 0.003, 0.05, 0.3 - i * 0.04, PRI.CUE, 0.08, pan);
    }
    // The chime, once the scroll is open.
    const c = t + AUDIO.MAP.chimeAt;
    sfx('sine', music.degreeHz(10), music.degreeHz(10), c, 0.02, 0.7, 0.09, PRI.CUE, 0.4, 2.76, 0.12, pan);
    sfx('sine', music.degreeHz(12), music.degreeHz(12), c + 0.11, 0.02, 0.7, 0.085, PRI.CUE, 0.4, 2.76, 0.12, pan);
    sfx('sine', music.degreeHz(15), music.degreeHz(15), c + 0.22, 0.03, 1.1, 0.08, PRI.CUE, 0.5, 2.76, 0.1, pan);
  }

  /**
   * Chalk (§4.9): the scrape of a stick across stone — four short, bright, band-passed strokes, one
   * per stroke of the lettering, each a little higher and quieter, over a dry grit bed. No tone at
   * all, so it can never be mistaken for a pickup.
   * @param {number} [pan]
   */
  function playChalk(pan = 0) {
    const t = now();
    sfxNoise('highpass', 1800, 2400, 0.7, t, 0.004, 0.32, 0.06, PRI.CUE, 0.05, pan);
    for (let i = 0; i < 4; i++) {
      const f = (2600 + i * 420) * rng.range(0.9, 1.1);
      const at = t + i * 0.07 + rng.range(0, 0.02);
      sfxNoise('bandpass', f, f * 1.25, 3.2, at, 0.006, 0.06, 0.22 - i * 0.03, PRI.CUE, 0.06, pan);
    }
  }

  /** A chalk press that marked nothing: one dull, dry tap on stone. */
  function playChalkDeny() {
    const t = now();
    sfxNoise('lowpass', 700, 400, 0.8, t, 0.002, 0.08, 0.14, PRI.CUE, 0.04);
  }

  /**
   * Ember Reserve (§4.9): the torch was dead and catches again — a breath of air drawn in (a
   * low-passed noise swell), a crackle of catching wick, and a warm rising fifth underneath.
   */
  function playEmber() {
    const t = now();
    sfxNoise('lowpass', 300, 1800, 0.7, t, 0.25, 0.7, 0.2, PRI.STING, 0.2);
    for (let i = 0; i < 5; i++) {
      const f = 2200 * rng.range(0.8, 1.3);
      sfxNoise('bandpass', f, f, 2.5, t + 0.3 + i * 0.06 + rng.range(0, 0.03), 0.002, 0.04, 0.18, PRI.CUE, 0.1);
    }
    sfx('triangle', music.degreeHz(3), music.degreeHz(7), t + 0.25, 0.08, 0.9, 0.12, PRI.STING, 0.4);
  }

  /**
   * An unlock gained (§4.9): a bright climbing arpeggio in the level key with a bell partial — a
   * boon rings a step higher and one note longer than a Shrine purchase, because it is a gift.
   * @param {boolean} boon
   */
  function playUnlock(boon) {
    const t = now();
    const steps = boon ? [7, 9, 12, 14, 17] : [7, 10, 12, 14];
    for (let i = 0; i < steps.length; i++) {
      const last = i === steps.length - 1;
      sfx('sine', music.degreeHz(steps[i]), music.degreeHz(steps[i]), t + i * 0.075, 0.01, last ? 1.2 : 0.4, 0.1, PRI.STING, 0.45, 2.76, 0.14);
    }
    sfxNoise('highpass', 5000, 7000, 0.7, t, 0.01, 0.5, 0.05, PRI.CUE, 0.3);
  }

  /** Low fuel: a detuned minor-second swell that arrives just before the first heartbeat. */
  function playLowFuel() {
    const t = now();
    sfx('sawtooth', 146.8, 138, t, 0.12, 1.1, 0.09, PRI.STING, 0.4);
    sfx('sawtooth', 155.6, 146, t + 0.05, 0.14, 1.0, 0.07, PRI.STING, 0.4);
    armHeartbeat(t + 0.35);
  }

  /**
   * Level start: a descending reverberant bell figure — "you are deeper now". Transposed into the
   * level's key, so the bell is what *states* the new key before the first pluck arrives and level
   * 15 no longer sounds identical to level 1.
   */
  function playLevelStart() {
    const t = now();
    for (let i = 0; i < BELL_NOTES.length; i++) {
      const f = BELL_NOTES[i] * music.key();
      // 2.76 is the classic inharmonic bell partial; the long decay feeds the dungeon reverb.
      sfx(
        'sine',
        f,
        f,
        t + i * 0.17,
        0.005,
        1.5 + i * 0.25,
        0.13 - i * 0.012,
        PRI.STING,
        0.55,
        2.76,
        0.3,
      );
    }
  }

  /**
   * Level complete: a fast ascending retro arpeggio capped with a held major chord — transposed
   * with everything else, so the cadence resolves in the key the level was actually played in.
   */
  function playFanfare() {
    const t = now();
    for (let i = 0; i < FANFARE_ARP.length; i++) {
      const f = FANFARE_ARP[i] * music.key();
      sfx('square', f, f, t + i * 0.075, 0.004, 0.2, 0.1, PRI.STING, 0.25);
    }
    for (let i = 0; i < FANFARE_CHORD.length; i++) {
      const f = FANFARE_CHORD[i] * music.key();
      sfx('triangle', f, f, t + 0.32, 0.01, 1.1, 0.11, PRI.STING, 0.45, 2, 0.25);
    }
    setDuck(0.35); // let the fanfare own the mix; update() restores music over ~1 s
  }

  /**
   * Game over: two sagging detuned tones over a sinking sine — and then the thing that actually
   * killed you.
   *
   * WHY the second argument: `GameEvent.gameOver` carries `cause: EndCause` (`'torch'|'slain'`),
   * and until it was passed through, the two endings were byte-identical cues — the same 12 nodes
   * and 32 AudioParam operations. That would be merely a missed opportunity if the shared material
   * were neutral, but it is not: the cue **led** with the snuff, a broadband hiss collapsing to
   * nothing, which is the sound of a flame being pinched out. A player eaten by a Gorger with two
   * thirds of a tank left was being told their torch had gone out. `menus.js` branches its heading
   * on the same field and `src/state/sim.js` sets it; this was the last consumer that dropped it.
   *
   * So the ending-specific half is the only half that differs:
   * - `'torch'` keeps the snuff (5.2 kHz → 260 Hz), because the torch really did go out.
   * - `'slain'` gets a body instead: a low, wet, fast-closing thud (900 → 120 Hz) with the dread
   *   growl's own register under it (62 Hz sawtooth, sagging to 40). Its 3rd partial at 186 Hz is
   *   what carries the weight on a phone speaker — the small-speaker invariant applies to a death
   *   as much as to a heartbeat, and a death that only exists at 62 Hz does not exist on a phone.
   *
   * @param {boolean} [newBest] the run beat the stored record — the only moment in the game worth
   *   a major chord, and until now a record run sounded exactly like a bad one.
   * @param {boolean} [slain] the run ended in combat (`cause === 'slain'`) rather than in the dark.
   */
  function playGameOver(newBest, slain) {
    const t = now();
    sfx('sawtooth', 330, 82.4, t, 0.03, 1.5, 0.12, PRI.STING, 0.5);
    sfx('sawtooth', 392, 98, t + 0.14, 0.03, 1.45, 0.1, PRI.STING, 0.5);
    sfx('sine', 165, 41, t + 0.05, 0.02, 1.7, 0.09, PRI.STING);
    if (slain) {
      // Killed: the body hitting the floor, and the dark closing over it.
      sfxNoise('lowpass', 900, 120, 1.1, t, 0.002, 0.5, 0.3, PRI.STING, 0.25);
      sfx('sawtooth', 62, 40, t, 0.02, 1.4, 0.16, PRI.STING, 0.35, 3, 0.35);
    } else {
      // The snuff: broadband hiss collapsing to nothing, like a flame pinched out.
      sfxNoise('lowpass', 5200, 260, 0.8, t, 0.01, 0.55, 0.22, PRI.STING, 0.3);
    }
    if (newBest) {
      // Placed after the snuff, not over it: the torch dies, *then* the score speaks.
      for (let i = 0; i < NEW_BEST_TRIAD.length; i++) {
        const f = NEW_BEST_TRIAD[i] * music.key(); // relative major of the key the run ended in
        sfx('triangle', f, f, t + 1 + i * 0.1, 0.006, 0.8, 0.09, PRI.STING, 0.4, 2, 0.2);
      }
    }
    setDuck(0.25);
  }

  /**
   * UI blips. Deliberately plain square waves: a menu should read as the machine talking back,
   * not as another dungeon sound.
   * @param {'move'|'confirm'|'back'} kind
   */
  function playUiSound(kind) {
    const t = now();
    // Every path that blips — the menus through `playUi()`, a uiMove/uiConfirm event, or the phase
    // handler itself — records it here, which is what lets `onPhase` tell "nobody has answered
    // this action yet" from "the menus already did" (see `handle`).
    lastUiSoundAt = t;
    if (kind === 'confirm') {
      sfx('square', 659.25, 659.25, t, 0.003, 0.07, 0.11, PRI.UI);
      sfx('square', 987.77, 987.77, t + 0.06, 0.003, 0.12, 0.12, PRI.UI, 0.2);
    } else if (kind === 'back') {
      sfx('square', 440, 330, t, 0.003, 0.11, 0.1, PRI.UI);
    } else {
      sfx('square', 740, 700, t, 0.002, 0.05, 0.085, PRI.UI);
    }
  }

  /**
   * One lub-dub. Two sine thuds a fraction of the period apart, the second softer, with a scrap of
   * low noise for the body blow.
   *
   * WHY the harmonics and the click: the thuds live at 36–68 Hz, which a phone speaker (roll-off
   * ~250 Hz) and most laptops (~150 Hz) cannot reproduce — the low-fuel warning used to be all but
   * silent on exactly the devices the touch layout targets. Each thud therefore carries a 3rd
   * harmonic (204 / 186 Hz at 0.45×) that the ear fuses with the fundamental (the missing-
   * fundamental effect keeps it sounding low), and the lub gets a short (~10 ms audible) band-passed noise
   * transient around 1 kHz: the valve "tick" that reads as a heartbeat on any speaker at all.
   * @param {number} t
   * @param {number} period current beat period (seconds) — the split scales with it
   * @param {number} urgency 0..1 (0 = just hit the threshold, 1 = about to go dark)
   */
  function scheduleHeartbeat(t, period, urgency) {
    const amp = lerp(0.2, 0.4, urgency);
    const split = period * AUDIO.HEART.split;
    sfx('sine', 68, 40, t, 0.006, 0.19, amp, PRI.CUE, 0, 3, 0.45);
    sfx('sine', 62, 36, t + split, 0.006, 0.16, amp * 0.66, PRI.CUE, 0, 3, 0.45);
    sfxNoise('lowpass', 200, 90, 0.7, t, 0.004, 0.1, amp * 0.28, PRI.STEP);
    // The tick: brighter and a touch longer as the torch dies, so urgency is audible up top too.
    // Pre-filter gain is high because a Q 0.8 band keeps only a few percent of white noise's power.
    sfxNoise('bandpass', 1000, 650, 0.8, t, 0.001, lerp(0.02, 0.03, urgency), amp * 2.4, PRI.CUE);
  }

  /**
   * One tiny resin pop from the carried torch. Lowest priority: a crackle must never steal the
   * voice of a gem chime.
   * @param {number} t
   * @param {number} fuelFrac 0..1 — a low torch pops lower and softer
   */
  function scheduleCrackle(t, fuelFrac) {
    const f = rng.range(1400, 4200) * lerp(0.6, 1, fuelFrac);
    const amp = rng.range(0.02, 0.07) * lerp(0.5, 1, fuelFrac);
    sfxNoise('bandpass', f, f * 0.6, 2.6, t, 0.002, rng.range(0.02, 0.06), amp, PRI.AMBIENT);
  }

  /** A new level (or a return to the title) starts the gem ladder over. */
  function resetCombo() {
    comboCount = 0;
    comboUntil = 0;
  }

  return {
    playFootstep,
    playBump,
    playGem,
    playOil,
    playMap,
    playChalk,
    playChalkDeny,
    playEmber,
    // New Descent (§4.11) — one mode's vocabulary, in its own file.
    ...createCombatCues({ now, rng, music, sfx, sfxNoise, kinds, spikeStab }),
    // The Deep wave (§4.13) — likewise.
    ...deepCues,
    playUnlock,
    playLowFuel,
    playLevelStart,
    playFanfare,
    playGameOver,
    playUiSound,
    scheduleHeartbeat,
    scheduleCrackle,
    resetCombo,
    /** ctx time of the last UI blip, whatever path played it (see `handle`'s `uiAnswered`). */
    lastUiAt: () => lastUiSoundAt,
  };
}
