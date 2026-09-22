// @ts-check
/**
 * A-MAZE — the Deep wave cues (ARCHITECTURE.md §4.13).
 *
 * Seven additions to New Descent, and the ear has to carry most of them: a wall that can be broken
 * sounds different under the sword before it looks different, the Pilferer is a thing you *hear*
 * leaving with your light, and the Gorger is — by design — a creature the player hears long before
 * they see it. Three families live here:
 *
 * - **Stone and steel** — `playWallHit`, `playWallBreak`, `playDigDeny`, `playPick`, and
 *   `spikeStab` — which is NOT in the public cue set: `cues.js` destructures it out because it
 *   is the steel half of `playPlayerHit` (wiring), not a thing that happens in the game
 *   (vocabulary). It used to be listed here as `playSpikes`, a name nothing in the repo ever
 *   had, so a reader grepping for it found nothing at all.
 * - **The torch changing hands** — `playTorchStolen`, `playTorchBack` (the second is a relative of
 *   the Ember Reserve rekindle: the same intake, catch and rising fifth, shorter, because the flame
 *   is coming back rather than being born).
 * - **The two new creatures** — `hit/wake/wind` for `'gorger'` (much lower, slower and heavier than
 *   a wraith: nothing in it above a few hundred hertz) and `'thief'` (high, quick chitter: nothing
 *   in it below a kilohertz), which `cues-combat.js` looks up by kind — plus `playPredation`, the
 *   Gorger feeding somewhere out in the dark, and `scheduleDreadBeat`, the heart of the dread layer.
 *
 * Kept apart from `cues-combat.js` for the reason that file is kept apart from `cues.js`: it is one
 * wave's vocabulary, Classic Descent never emits any of it, and "what does the Deep sound like" is
 * a question that should have one file for an answer.
 *
 * Both invariants of `cues.js` hold here. *Small speakers*: every low body (the wall thud, the
 * rumble, the growl, the dread beat) carries a harmonic or a transient above 150 Hz. *In key*: the
 * only pitched material that sustains over the drone (the secret chamber's opening tone, the
 * rekindle fifth) is derived from the level key.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { clamp01, lerp } from '../../core/math.js';

import { AUDIO, PRI } from './constants.js';

/** @typedef {import('./music.js').Music} Music */
/** @typedef {import('../../core/types.js').Rng} Rng */
/** @typedef {import('./cues.js').SfxTone} SfxTone */
/** @typedef {import('./cues.js').SfxNoise} SfxNoise */

/**
 * One creature kind's three combat voices, in the shape `cues-combat.js` keys its tables by.
 * @typedef {Object} KindVoice
 * @property {(t:number, pan:number) => void} hit   the sword landing on it
 * @property {(t:number, pan:number, bend:number) => void} wake  it noticed the player
 * @property {(t:number, pan:number) => void} wind  it is about to strike
 */

/**
 * Build the Deep wave cue vocabulary.
 *
 * @param {Object} deps
 * @param {() => number} deps.now
 * @param {Rng} deps.rng
 * @param {Music} deps.music
 * @param {SfxTone} deps.sfx
 * @param {SfxNoise} deps.sfxNoise
 */
export function createDeepCues({ now, rng, music, sfx, sfxNoise }) {
  // ── Stone and steel ─────────────────────────────────────────────────────────────────────────

  /**
   * The sword meeting a cracked wall (the first blow, §4.13 `strikeWall`): a short hard clack, the
   * blade ringing for a moment, and a low thud in the stone. Deliberately NOT the swing-and-miss
   * whoosh and not the bump: this is the sound that tells the player "that wall is different, hit
   * it again".
   * @param {number} [pan]
   */
  function playWallHit(pan = 0) {
    const t = now();
    const r = rng.range(0.93, 1.07);
    sfxNoise('bandpass', 2300 * r, 1400, 3, t, 0.001, 0.05, 0.3, PRI.CUE, 0.14, pan);
    // 2.76 is the inharmonic bell partial: steel, not a note.
    sfx('triangle', 1480 * r, 1440 * r, t, 0.001, 0.16, 0.05, PRI.CUE, 0.2, 2.76, 0.3, pan);
    // The thud carries a 2.3× knock partial (253 Hz) so the weight survives a phone speaker.
    sfx('sine', 110, 52, t, 0.003, 0.16, 0.22, PRI.CUE, 0.08, 2.3, 0.35, pan);
  }

  /**
   * A wall coming down: the crack, a crumbling rumble, the body of the fall, and debris skittering
   * to rest. A **secret** seal is bigger in every dimension — longer rumble, more debris — and adds
   * what an ordinary dig does not have: stale air leaving a sealed room, and a low tone in the
   * level key opening underneath it. That tone is the reward, heard before the room is seen.
   * @param {boolean} secret
   * @param {number} [pan]
   */
  function playWallBreak(secret, pan = 0) {
    const t = now();
    const spec = secret ? AUDIO.BREAK.secret : AUDIO.BREAK.plain;
    sfxNoise('bandpass', 1800 * rng.range(0.9, 1.1), 500, 1.2, t, 0.001, 0.12, 0.34, PRI.STING, 0.2, pan);
    sfxNoise('lowpass', 520, 90, 0.8, t, 0.02, spec.rumble, spec.amp, PRI.STING, 0.3, pan);
    sfx('sine', 84, 38, t, 0.004, spec.rumble * 0.5, 0.3, PRI.CUE, 0.1, 2.3, 0.4, pan);
    // Debris: each piece later, lower and quieter than the last — things coming to rest.
    for (let i = 0; i < spec.debris; i++) {
      const k = i / spec.debris;
      const f = lerp(2600, 800, k) * rng.range(0.8, 1.2);
      const at = t + 0.09 + k * spec.rumble * 0.8 + rng.range(0, 0.05);
      sfxNoise('bandpass', f, f * 0.6, 2.6, at, 0.001, rng.range(0.03, 0.06), lerp(0.22, 0.07, k), PRI.CUE, 0.2, pan);
    }
    if (secret) {
      sfxNoise('highpass', 1200, 3200, 0.7, t + 0.2, 0.3, 0.9, 0.06, PRI.CUE, 0.4, pan);
      sfx('triangle', music.degreeHz(0), music.degreeHz(2), t + 0.35, 0.12, 1.1, 0.08, PRI.STING, 0.5, 2, 0.2, pan);
    }
  }

  /**
   * A pickaxe swing that found nothing to break (`dig` with `ok:false`): one dull tick and the haft
   * jarring in the hand. Dry, short and centred — a refusal, not an event in the world. A dig that
   * works needs no voice of its own: the `wallBreak` that follows it is the sound.
   */
  function playDigDeny() {
    const t = now();
    sfxNoise('lowpass', 520, 300, 0.8, t, 0.002, 0.07, 0.16, PRI.CUE, 0.04);
    sfx('sine', 140, 110, t, 0.002, 0.06, 0.08, PRI.CUE, 0, 2.3, 0.4);
  }

  /**
   * Picking up a pickaxe: steel on stone, a two-strike clink with the inharmonic partials of a bar
   * rather than the tuned triangle arpeggio of a gem. It does not touch the gem combo ladder.
   * @param {number} [pan]
   */
  function playPick(pan = 0) {
    const t = now();
    const r = rng.range(0.96, 1.04);
    sfxNoise('bandpass', 4000, 3000, 2.4, t, 0.001, 0.03, 0.2, PRI.CUE, 0.1, pan);
    sfx('sine', 2100 * r, 2100 * r, t, 0.001, 0.22, 0.12, PRI.CUE, 0.3, 2.76, 0.4, pan);
    sfx('sine', 3150 * r, 3150 * r, t + 0.05, 0.001, 0.3, 0.09, PRI.CUE, 0.35, 2.76, 0.3, pan);
  }

  /**
   * The steel half of running into a spiked wall. `cues-combat.js`'s `playPlayerHit` supplies the
   * body blow and the minor second every hurt shares (so "the run is in danger" keeps one sound);
   * this is what says it was *spikes*: a hard, narrow, high stab and a scrape.
   * @param {number} t @param {number} pan
   */
  function spikeStab(t, pan) {
    sfxNoise('bandpass', 3400 * rng.range(0.94, 1.06), 2600, 4, t, 0.001, 0.06, 0.3, PRI.STING, 0.12, pan);
    sfx('triangle', 1900, 1750, t, 0.001, 0.12, 0.05, PRI.CUE, 0.18, 2.76, 0.35, pan);
  }

  // ── The torch changing hands ────────────────────────────────────────────────────────────────

  /**
   * The Pilferer takes the torch: a rising chitter of glee from where it struck, and the flame
   * leaving — a band of noise **falling** (the oil refill's whoosh rises; this is its opposite, and
   * is meant to be heard as one) over a low tone that sags as the light drops. The sag is centred:
   * the creature is somewhere, the dark is everywhere.
   * @param {number} [pan]
   */
  function playTorchStolen(pan = 0) {
    const t = now();
    for (let i = 0; i < 6; i++) {
      const f = 900 * (1 + i * 0.16) * rng.range(0.95, 1.06);
      sfx('triangle', f, f * 1.25, t + i * 0.055 + rng.range(0, 0.01), 0.003, 0.05, 0.07, PRI.CUE, 0.15, 0, 0, pan);
    }
    sfxNoise('bandpass', 2400, 300, 0.9, t + 0.05, 0.03, 0.6, 0.26, PRI.STING, 0.3, pan);
    sfx('sawtooth', 196, 110, t + 0.08, 0.02, 0.7, 0.09, PRI.STING, 0.4);
  }

  /**
   * The torch comes back. A close relative of the Ember Reserve rekindle (`cues.js` `playEmber`):
   * the same breath drawn in, the same catching wick, the same rising fifth in the level key —
   * shorter and brighter, because this flame was never out, only somewhere else.
   * @param {number} [pan]
   */
  function playTorchBack(pan = 0) {
    const t = now();
    sfxNoise('lowpass', 300, 1800, 0.7, t, 0.12, 0.45, 0.2, PRI.STING, 0.2, pan);
    for (let i = 0; i < 3; i++) {
      const f = 2200 * rng.range(0.8, 1.3);
      sfxNoise('bandpass', f, f, 2.5, t + 0.14 + i * 0.06 + rng.range(0, 0.03), 0.002, 0.04, 0.18, PRI.CUE, 0.1, pan);
    }
    sfx('triangle', music.degreeHz(3), music.degreeHz(7), t + 0.12, 0.05, 0.6, 0.12, PRI.STING, 0.4, 0, 0, pan);
  }

  // ── The Gorger feeding ──────────────────────────────────────────────────────────────────────

  /**
   * The Gorger killing something, somewhere out in the dark: three wet crunches, a low growl under
   * them and the short falling cry of whatever it caught.
   *
   * This is the one cue built to be heard from FAR away, so distance does three things rather than
   * one: it gets quieter (but never silent — `AUDIO.PREDATION.floor`), it gets duller (stone eats
   * the top of a sound first) and it gets wetter (more of what arrives is the corridor). At the far
   * end it is a smear of low reverb from a direction, which is exactly the information the player
   * is supposed to have: something ate something, over there.
   * @param {number} pan
   * @param {number} near 1 = on top of the player, 0 = at or beyond `AUDIO.PREDATION.range`
   */
  function playPredation(pan, near) {
    const t = now();
    const n = clamp01(near);
    const g = lerp(AUDIO.PREDATION.floor, 1, n);
    const send = lerp(0.6, 0.25, n);
    const bright = lerp(0.45, 1, n);
    for (let i = 0; i < 3; i++) {
      const at = t + i * 0.13 + rng.range(0, 0.03);
      // A resonant low-pass sweeping down is the "wet" in a wet crunch.
      sfxNoise('lowpass', 1400 * bright * rng.range(0.85, 1.15), 300, 3.5, at, 0.004, 0.09, 0.3 * g, PRI.CUE, send, pan);
    }
    // 3rd harmonic at 186 → 132 Hz: the growl exists on a laptop speaker as well as a subwoofer.
    sfx('sawtooth', 62, 44, t + 0.05, 0.08, 1.1, 0.2 * g, PRI.CUE, send, 3, 0.3, pan);
    sfx('triangle', 880 * bright, 300 * bright, t, 0.005, 0.25, 0.05 * g, PRI.CUE, send, 0, 0, pan);
  }

  /**
   * One beat of the dread (§4.13): the heart of someone who can hear the Gorger and cannot see it.
   *
   * A lub-dub like the low-fuel heartbeat, and deliberately NOT the same one — the two can be true
   * on the same floor and mean different things. This one is lower (56/50 Hz against 68/62), its
   * valve tick is a dull 520 Hz knock instead of a 1 kHz click, and its level rides `dread` rather
   * than the tank. Each thud carries a 3rd harmonic (168/150 Hz) for small speakers.
   * @param {number} t
   * @param {number} period current beat period, seconds — the lub-dub split scales with it
   * @param {number} dread 0..1
   */
  function scheduleDreadBeat(t, period, dread) {
    const amp = lerp(AUDIO.DREAD.beatMin, AUDIO.DREAD.beatMax, clamp01(dread));
    const split = period * AUDIO.DREAD.split;
    sfx('sine', 56, 34, t, 0.008, 0.22, amp, PRI.CUE, 0, 3, 0.45);
    sfx('sine', 50, 31, t + split, 0.008, 0.19, amp * 0.62, PRI.CUE, 0, 3, 0.45);
    sfxNoise('bandpass', 520, 360, 0.8, t, 0.002, 0.035, amp * 1.6, PRI.STEP);
  }

  // ── The two new creatures ───────────────────────────────────────────────────────────────────

  /**
   * The Gorger: huge, slow, heavy. Everything about it is below a few hundred hertz and takes its
   * time — a wake that is a second-long groan where a crawler's is 200 ms of ticks.
   * @type {KindVoice}
   */
  const gorger = {
    hit(t, pan) {
      // A blade into a slab of meat: no crack, no sigh — a dull give and a grunt under it.
      sfxNoise('lowpass', 300, 90, 1, t, 0.003, 0.28, 0.34, PRI.STING, 0.2, pan);
      sfx('sine', 70, 42, t, 0.004, 0.3, 0.26, PRI.CUE, 0.1, 3, 0.4, pan);
      sfx('sawtooth', 92, 70, t + 0.02, 0.02, 0.34, 0.09, PRI.CUE, 0.2, 0, 0, pan);
    },
    wake(t, pan, bend) {
      sfx('sawtooth', 48 * bend, 66 * bend, t, 0.3, 1.4, 0.16, PRI.CUE, 0.45, 3, 0.35, pan);
      sfxNoise('lowpass', 180, 420, 1.2, t, 0.35, 1.3, 0.2, PRI.CUE, 0.4, pan);
    },
    wind(t, pan) {
      // A long heavy intake: the biggest telegraph in the game for the biggest blow in it.
      sfx('sawtooth', 55, 98, t, 0.1, 0.7, 0.14, PRI.CUE, 0.25, 2, 0.3, pan);
      sfxNoise('lowpass', 200, 700, 1, t, 0.12, 0.7, 0.16, PRI.CUE, 0.2, pan);
    },
  };

  /**
   * The Pilferer: small and quick. Everything about it is above a kilohertz and over at once.
   * @type {KindVoice}
   */
  const thief = {
    hit(t, pan) {
      sfxNoise('bandpass', 3800 * rng.range(0.92, 1.08), 2600, 3, t, 0.001, 0.04, 0.16, PRI.STING, 0.08, pan);
      sfx('square', 1500, 2100, t, 0.002, 0.07, 0.06, PRI.CUE, 0.12, 0, 0, pan); // a yelp
    },
    wake(t, pan, bend) {
      for (let i = 0; i < 5; i++) {
        const f = (i % 2 === 0 ? 1900 : 2600) * bend * rng.range(0.95, 1.05);
        sfx('triangle', f, f * 1.12, t + i * 0.04 + rng.range(0, 0.008), 0.002, 0.035, 0.06, PRI.CUE, 0.14, 0, 0, pan);
      }
      sfxNoise('highpass', 4200, 5200, 0.8, t, 0.01, 0.2, 0.04, PRI.CUE, 0.15, pan);
    },
    wind(t, pan) {
      for (let i = 0; i < 3; i++) {
        const f = 2200 + i * 500;
        sfx('triangle', f, f * 1.2, t + i * 0.035, 0.002, 0.03, 0.07, PRI.CUE, 0.08, 0, 0, pan);
      }
    },
  };

  return {
    playWallHit,
    playWallBreak,
    playDigDeny,
    playPick,
    playTorchStolen,
    playTorchBack,
    playPredation,
    scheduleDreadBeat,
    spikeStab,
    /** The kind-keyed creature voices `cues-combat.js` adds to its own tables. */
    kinds: { gorger, thief },
  };
}
