// @ts-check
/**
 * A-MAZE — audio tuning tables and note material (ARCHITECTURE.md §4.6).
 *
 * Every number the synthesis is tuned by, and every fixed note table it draws on. Separated from
 * `audio.js` so the engine reads as wiring and the tuning reads as tuning: these are the values a
 * sound designer edits, and they are the values a reviewer wants to see without scrolling past a
 * voice pool to reach them.
 *
 * WHY these live here and not in `src/state/balance.js`: ARCHITECTURE.md §2 forbids `src/ui` from
 * importing `src/state` at runtime. They are audio-internal constants, not gameplay balance — with
 * exactly two exceptions, `HEART.lowFraction` and `STEP_SPEED.max`, which are **mirrors** of
 * `FUEL.LOW_FRACTION` and `PLAYER.WALK_SPEED` and are asserted equal to them in `audio.test.mjs`.
 *
 * Allowed imports per §2: `src/core` only. This file needs none.
 */

/**
 * Synthesis tuning. These live here rather than in `src/state/balance.js` because `src/ui` may not
 * import `src/state` (§2); they are audio-internal constants, not gameplay balance.
 */
export const AUDIO = Object.freeze({
  /** Length of the shared white-noise buffer, seconds. Long enough that loops are inaudible. */
  NOISE_SECONDS: 2,
  /** Scheduling safety margin: never schedule exactly at `currentTime` (causes clicks). */
  LEAD: 0.008,
  /**
   * Resting gain of the ambient drone, and how much of itself the nearest awake creature adds to it
   * (New Descent, §4.11). 1.4 is loud enough to be felt under a fight and quiet enough that it is
   * never mistaken for a cue with a meaning of its own.
   */
  DRONE_GAIN: 0.11,
  THREAT_SWELL: 1.4,
  /** Minimum seconds between two creatures' wake cues, so a pack is a sound and not a click. */
  WAKE_GAP: 0.18,
  /** Look-ahead window for the generative scheduler, seconds. */
  LOOKAHEAD: 0.3,
  /** Master compressor. Transparent until cues stack up. */
  COMP: Object.freeze({ threshold: -16, knee: 22, ratio: 3.5, attack: 0.004, release: 0.22 }),
  /**
   * Soft-clip knee of the final limiter: `y = tanh(k·x)/k`. Unity gain for quiet signals, hard
   * ceiling at `tanh(k)/k` (≈0.70 at k=1.2) for anything the compressor's 4 ms attack lets through.
   */
  LIMIT_K: 1.2,
  /** Perceptual curve applied to the 0..1 volume sliders (equal-ish loudness steps). */
  VOLUME_EXP: 1.7,
  /**
   * Footstep gain at a crawl vs. at a full stride. Pre-filter amplitudes: a band-pass on white
   * noise throws most of the energy away, so these sit higher than they look.
   */
  STEP_GAIN: Object.freeze({ min: 0.22, max: 0.46 }),
  /**
   * Speeds (tiles/s) that map to STEP_GAIN.min / max. The top mirrors balance.js
   * `PLAYER.WALK_SPEED` (3.2): there is no sprint any more (§1), so a full stride is the loudest
   * step. Asserted equal in `audio.test.mjs` — an unenforced mirror is a comment, and a retune to
   * 2.5 would silently cap every footstep at 0.83 of its designed gain with every test still green.
   */
  STEP_SPEED: Object.freeze({ min: 1, max: 3.2 }),
  /** Seconds between gems that still counts as a combo (audio-side, purely cosmetic). */
  COMBO_WINDOW: 1.6,
  /** Highest combo step that still raises the arpeggio (one pentatonic scale step per combo). */
  COMBO_MAX: 7,
  /**
   * Heartbeat period (seconds) at the low-fuel threshold and at empty, plus the fuel fraction the
   * urgency curve is measured against.
   *
   * `lowFraction` **mirrors `balance.js` FUEL.LOW_FRACTION** (§2 forbids `src/ui` importing
   * `src/state` at runtime). The mirror is no longer a promise in a comment: `audio.test.mjs`
   * imports `FUEL` and asserts the two are equal, because this constant had **already drifted** —
   * `FUEL.LOW_FRACTION` was retuned 0.25 → 0.35 and this copy stayed at 0.25, so `derived.lowFuel`
   * armed the beat at 35 % of the tank while the urgency curve still measured against 25 % and sat
   * pinned at its slowest for the first third of the warning. Retune both together.
   */
  HEART: Object.freeze({ slow: 1.15, fast: 0.44, split: 0.26, lowFraction: 0.35 }),
  /** Portal hum: gain and filter cutoff at `nearExit` 0 → 1, and how far it pans off-centre. */
  PORTAL: Object.freeze({ gain: 0.21, cutMin: 170, cutMax: 1500, pan: 0.8 }),
  /**
   * The dread (§4.13): the fearful twin of the portal hum, riding `derived.dread` (0..1, the nearest
   * living Gorger's proximity, awake or not). Two halves: a sub-bass **growl** that is always
   * running with its gain parked at 0 (`gain` at dread 1, low-pass `cutMin` → `cutMax` as it nears,
   * amplitude-modulated at `roughHz` by `rough` — the roughness is what makes a low saw a growl
   * instead of a drone), and a **heartbeat** scheduled over it from `bpmMin` to `bpmMax`
   * (`beatMin`/`beatMax` thud amplitude, `split` the lub-dub gap as a fraction of the period).
   * `floor` is the dread below which no beat is scheduled: the growl fades in from nothing, but a
   * heart either beats or it does not. `hzRatio` is the growl's fundamental against the music
   * drone — 3:4, a just fourth below, so the two sustained lows fuse instead of beating as mud
   * (the portal hum's 2:1 is there for the same reason; see `graph.js`).
   */
  DREAD: Object.freeze({
    gain: 0.3,
    cutMin: 90,
    cutMax: 260,
    hzRatio: 0.75,
    roughHz: 5.5,
    rough: 0.35,
    bpmMin: 50,
    bpmMax: 110,
    beatMin: 0.12,
    beatMax: 0.36,
    split: 0.28,
    floor: 0.02,
  }),
  /**
   * The Gorger feeding (§4.13 `predation`): tiles at which the cue has fallen to its quietest, and
   * the fraction of its full level it keeps there. Never 0 — it is *meant* to be heard from the far
   * side of the floor. Not a mirror of a gameplay constant: being a few tiles out changes how
   * loud a distant crunch is, not whether the player hears it.
   */
  PREDATION: Object.freeze({ range: 24, floor: 0.3 }),
  /**
   * A wall coming down (§4.13 `wallBreak`): rumble length (seconds), rumble level and how many
   * pieces of debris skitter to rest. A secret seal is bigger in every dimension.
   */
  BREAK: Object.freeze({
    plain: Object.freeze({ rumble: 0.75, amp: 0.26, debris: 5 }),
    secret: Object.freeze({ rumble: 1.3, amp: 0.36, debris: 7 }),
  }),
  /** Torch fire bed: constant hiss level and the gap between crackle pops, seconds. */
  TORCH: Object.freeze({ bed: 0.016, gapMin: 0.07, gapMax: 0.5 }),
  /**
   * Generative music. `root`/`droneHz` are the level-1 key (A); deeper levels transpose both by
   * `MUSIC_KEYS` and scale the phrase gaps (see `PHRASE`) toward `gapFloor`, reaching the floor at
   * `depthSpan`. `depthSpan` is approximately the level the maze stops growing — being a level out
   * changes nothing audible, so it is deliberately NOT a mirror of a gameplay constant.
   */
  MUSIC: Object.freeze({
    root: 220,
    droneHz: 55,
    depthSpan: 15,
    gapFloor: 0.55,
    droneCut: 320,
    droneCutFloor: 0.65,
  }),
  /**
   * Phrase engine for the generative line. `pulse` is the slow grid every onset sits on; a phrase
   * is a `motifMin..motifMax`-note motif moving by scale steps, notes 1..`noteMaxPulses` pulses
   * apart (the cadence note held `noteMaxPulses`), then a rest of `restMin..restMax` pulses scaled
   * by depth. Every `evolveEvery` phrases the motif itself mutates, so a 13-minute deep level is
   * never one loop. Degrees index the extended pentatonic above `root/2` (degree 5 = `root`).
   */
  PHRASE: Object.freeze({
    pulse: 0.75,
    motifMin: 4,
    motifMax: 7,
    noteMaxPulses: 3,
    restMin: 4,
    restMax: 8,
    evolveEvery: 4,
    degreeLo: 2,
    degreeHi: 13,
  }),
  /**
   * Synthetic reverb impulse responses: tail length (RT60-ish, seconds), a one-pole damping
   * coefficient that closes further as the tail decays (0..1, higher = darker), the pre-delay and
   * the energy the IR is normalised to (≈ the old echo loop's gain, so wet levels stay put).
   */
  REVERB: Object.freeze({
    sfx: Object.freeze({ seconds: 1.3, damp: 0.35, dampEnd: 0.8, pre: 0.011, energy: 1.0 }),
    music: Object.freeze({ seconds: 2.2, damp: 0.5, dampEnd: 0.88, pre: 0.02, energy: 1.25 }),
  }),
  /**
   * Error budget: audio switches itself off only if `burst` internal errors land within `window`
   * seconds. Isolated failures spread over a long run decay instead of adding up to a silent game.
   */
  FAIL: Object.freeze({ burst: 12, window: 10 }),
  /** How far a stolen voice is faded before it is cut, seconds (see `fadeSteal`). */
  STEAL_FADE: 0.008,
  /**
   * A UI blip inside this window counts as "the menus already answered that action", so the phase
   * handler stays quiet instead of flamming a second identical square figure on top of it.
   */
  UI_ECHO: 0.25,
  /**
   * Map-scroll cue (§4.8): parchment crackles in the rustle, when the chime enters after the cue
   * starts (seconds), and the shortest gap between two map cues (seconds).
   */
  MAP: Object.freeze({ crackles: 4, chimeAt: 0.2, minGap: 0.5 }),
  /** Smoothing time constants for the continuously-driven parameters. */
  TC: Object.freeze({ mix: 0.05, portal: 0.14, music: 0.6, key: 0.45, dread: 0.35 }),
});

/** One octave of the minor pentatonic, in semitones. Degrees above 4 wrap into higher octaves. */
export const PENTATONIC = Object.freeze([0, 3, 5, 7, 10]);

/**
 * Semitones above the scale origin for a (possibly negative) pentatonic degree.
 * @param {number} degree integer
 * @returns {number}
 */
export function degreeSemis(degree) {
  const oct = Math.floor(degree / 5);
  return PENTATONIC[degree - oct * 5] + 12 * oct;
}

/**
 * The key each depth is played in, semitones from the level-1 root (A). One 10-note bag in one
 * register for the ~13 minutes a deep level runs is the length at which any generative line starts
 * to sound like a loop, so the whole ambience — drone, portal, plucks and the descent bell —
 * transposes every level: A → G → C → E → A… Level 1 keeps the shipped A so the game still opens
 * on the sound it was tuned with, and the rotation is bounded (never a running descent) so the
 * drone cannot walk off the bottom of the spectrum over a 30-level run.
 */
export const MUSIC_KEYS = Object.freeze([0, -2, 3, -5]);

/** Level-start bell, Hz: A5 · E5 · C5 · A4 — a minor triad falling into the dark (key at level 1). */
export const BELL_NOTES = Object.freeze([880, 659.25, 523.25, 440]);
/** Level-complete run-up, Hz: C5 · E5 · G5 · C6. */
export const FANFARE_ARP = Object.freeze([523.25, 659.25, 783.99, 1046.5]);
/** …resolving onto a held C-major triad. */
export const FANFARE_CHORD = Object.freeze([523.25, 659.25, 783.99]);
/**
 * The "you beat your own record" chord that follows the game-over snuff: C5 · E5 · G5, rising —
 * the relative major of the level-1 key, transposed with the key like the fanfare.
 */
export const NEW_BEST_TRIAD = Object.freeze([523.25, 659.25, 783.99]);

/**
 * Voice priorities. A new sound may only steal a voice of equal or lower priority, and at *equal*
 * priority only one that finishes sooner than the newcomer (see `acquireVoice`).
 * `AMBIENT` exists so the torch crackle — scheduled several times a second by `update()` — sits
 * below the music plucks it used to share a rank with and can never truncate a 2.6 s note.
 */
export const PRI = Object.freeze({ AMBIENT: 0, MUSIC: 1, STEP: 2, UI: 3, CUE: 4, STING: 5 });

/** Max WebAudio nodes a single voice may own. Keeps the pool's backing arrays fixed-size. */
export const MAX_NODES = 8;

/** Semitone ratio helper — `2^(n/12)` without a `Math.pow` string table. */
export function semitone(n) {
  return Math.pow(2, n / 12);
}
