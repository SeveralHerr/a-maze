// @ts-check
/**
 * @file The swing curve (New Descent, ARCHITECTURE.md §4.11): the simulation's attack state turned
 * into the card the renderer blits — which pose, how much recoil, how far across the view.
 *
 * Integrator code, like `deep-fx.js`, and extracted from `main.js`'s `boot()` closure for the same
 * reason that one was: the animation is a pure function of `AttackState` and a handful of balance
 * numbers, and while it lived inside a 1,700-line closure the only way to ask it a question was to
 * launch Chrome and photograph the answer. The quantities it produces — the pose held for three
 * steps, the card's travel per frame, the difference between a swing that bit and one that did not
 * — are exactly the quantities an animation is judged on, so they belong somewhere a test can read
 * them at 60 Hz without a browser.
 *
 * Node-safe: no DOM at import time, no allocation per call (the same object is mutated and handed
 * back, like the render view itself).
 */

import { clamp01 } from './core/math.js';
import { COMBAT, DEEP } from './state/balance.js';
import { SMEAR_POSES } from './renderer/raycaster.js';

/** @typedef {import('./core/types.js').AttackState} AttackState */

/**
 * Which painted sword pose belongs to each phase of the swing (`renderer/enemies.js`).
 *
 * Spelled out rather than computed from a range, because the three phases are different lengths in
 * both frames and seconds: the wind-up gets four poses over 0.10 s, the cut four over 0.08 s, and
 * the recovery five over 0.26 s. Pose 0 is the rest position and belongs to no phase.
 */
export const WEAPON_WIND = Object.freeze([1, 2, 3, 4]);
export const WEAPON_CUT = Object.freeze([5, 6, 7, 8]);
export const WEAPON_BACK = Object.freeze([9, 10, 11, 12, 13]);

/**
 * How hard a landed blow checks the blade, as a fraction of the strike's own lift and travel.
 *
 * THE CARD IS THE ONE PART OF A FIGHT THE PLAYER IS ALWAYS LOOKING AT, and until this constant it
 * was the one part that could not tell them anything. `weaponView` read `attack.st`, `attack.t` and
 * `attack.dig` and nothing else, so a swing that split a crawler's shell and a swing that hit the
 * dark produced byte-identical card motion at every one of the 27 steps of the cycle — while the
 * audio has voiced the two differently since the mode shipped (`cues-combat.js` `playSwing(hit)`),
 * and the world has answered with hitstop, shake, a white flash and sparks. The eyes were the last
 * sense told.
 *
 * It lands in the RECOVERY and only there, which is not a compromise but the correct moment:
 * `combat.js` resolves the strike window once, at the strike→recover transition, so `attack.hits`
 * is 0 for the whole wind-up and the whole cut and true from the first frame of the recovery. The
 * player finds out that the blade bit at exactly the frame the blade does.
 */
const BITE_RECOIL = 0.55;

/**
 * Seconds of the recovery the rebound is spread over.
 *
 * Short: a check is a bounce, not a second animation. Over the 0.26 s recovery this is the first
 * ~31%, which is also the slice the motion trail is drawn across, so the rebound and the streak
 * describe the same moment instead of arguing about it.
 */
const BITE_SECONDS = 0.08;

/**
 * The card's live view block, mutated in place and handed back — the render view is mutated in
 * place too, and a swing that allocated would allocate 60 times a second inside a fight.
 * @type {{st:number, frame:number, phase:number, kick:number, sweep:number, sweepBack:number, tool:string}}
 */
const weaponState = { st: 0, frame: 0, phase: 0, kick: 0, sweep: 0, sweepBack: 0, tool: 'sword' };

/**
 * Pick the pose for a phase's progress: `poses` spread evenly over 0…1, last one held at the end.
 * @param {ReadonlyArray<number>} poses
 * @param {number} phase 0…1
 * @returns {number}
 */
function poseAt(poses, phase) {
  const i = (phase * poses.length) | 0;
  return poses[i < poses.length ? i : poses.length - 1];
}

/**
 * Which sword frame this moment of the swing shows, and how much recoil goes with it.
 *
 * The painted poses are laid over the attack state machine rather than run on their own clock, so
 * the frame on screen is always the frame the simulation is actually in — a wind-up the player can
 * read is only a fair telegraph if it lasts exactly as long as the wind-up does. Each phase owns a
 * contiguous slice of the pose list, walked by its own 0…1 progress.
 *
 * `kick` is SIGNED: negative drops the weapon back out of the way, positive drives it up into the
 * view. The first pass made it 0…1 and the renderer always pushed DOWN, so the strike — the one
 * frame the player is looking at — shoved the blade off the bottom of the screen.
 *
 * @param {AttackState|null|undefined} atk the simulation's attack block
 * @param {number} [maxFrame] poses available; the result is clamped below it
 * @param {number} [pickFrames] poses in the pickaxe's dig swing
 * @returns {{st:number, frame:number, phase:number, kick:number, sweep:number, sweepBack:number, tool:string}}
 */
export function weaponView(atk, maxFrame = 14, pickFrames = 8) {
  const st = atk ? atk.st | 0 : 0;
  const t = atk ? atk.t : 0;
  const S = COMBAT.SWING;
  let phase = 0;
  let frame = 0;
  let kick = 0;
  // How far across the screen the cut travels, 0…1. The painted poses cannot carry this on their
  // own: the blade is already at the edge of its 64-texel card at full roll, so sweeping it further
  // inside the card clips the point off. Sliding the whole card left is what turns a raised blade
  // into a cut that crosses the view.
  let sweep = 0;
  // …and where that slide was `SMEAR_POSES` poses ago. The renderer strokes the blade's trail along
  // the tip's path in CARD space, but the card itself has moved across the screen since the tail of
  // that path was drawn — by ~28 px over a strike. Without this the trail is stroked as though the
  // card had stood still, and what reaches the screen is a white cloud floating beside the blade
  // instead of a streak coming off its point. This module owns the curve, so this is the only place
  // the figure can come from.
  let sweepBack = 0;

  if (st === 1) {
    // Wind-up: poses 1→4, the blade drawn back and up over the shoulder. This is the telegraph, and
    // it earns the strike that follows by getting out of the way first.
    phase = S.WIND_UP > 0 ? clamp01(t / S.WIND_UP) : 1;
    frame = poseAt(WEAPON_WIND, phase);
    kick = -0.45 * phase;
  } else if (st === 2) {
    // Strike: poses 5→8, the four fast frames, the ones that carry the motion smear.
    phase = S.STRIKE > 0 ? clamp01(t / S.STRIKE) : 1;
    frame = poseAt(WEAPON_CUT, phase);
    kick = 1;
    sweep = 0.35 + 0.65 * phase;
    // Three poses back is three quarters of the strike; before that the card had not begun to slide
    // at all, so the tail of the smear belongs at sweep 0.
    const backAt = SMEAR_POSES / WEAPON_CUT.length;
    sweepBack = phase < backAt ? 0 : 0.35 + 0.65 * (phase - backAt);
  } else if (st === 3) {
    // Recover: poses 9→13 settling back to rest, and the lift decays with them.
    phase = S.RECOVER > 0 ? clamp01(t / S.RECOVER) : 1;
    frame = poseAt(WEAPON_BACK, phase);
    kick = 1 - phase;
    sweep = (1 - phase) * 0.8;
    // The recovery only smears through its first third, and over that the card is still near the
    // end of the cut, so the tail belongs where the strike left it.
    sweepBack = 1;

    // …and this is where the blade finds out. A swing that connected is CHECKED: the follow-through
    // stops short and the card rebounds toward the player instead of coasting home. A whiff keeps
    // the long, unopposed travel it has always had, so the two now differ in the one place the
    // player's eyes already are. The rebound decays over `BITE_SECONDS` and is gone well before the
    // recovery is, so it reads as an impact rather than as a second animation.
    if (atk && (atk.hits | 0) > 0 && BITE_SECONDS > 0) {
      const bite = clamp01(1 - t / BITE_SECONDS);
      // Squared, so the check is hardest on the frame the blow lands and lets go quickly — a linear
      // decay spreads the same energy over the whole window and reads as the sword being heavy
      // rather than as something stopping it.
      const b = bite * bite;
      kick += BITE_RECOIL * b;
      sweep -= BITE_RECOIL * b * 0.8;
      if (sweep < 0) sweep = 0;
    }
  }

  weaponState.st = st;
  weaponState.frame = frame < maxFrame ? frame : maxFrame - 1;
  weaponState.phase = phase;
  weaponState.kick = kick;
  weaponState.sweep = sweep;
  weaponState.sweepBack = sweepBack;
  weaponState.tool = 'sword';

  // A dig overrides the card: the pickaxe is in the hand for `DEEP.DIG_SWING_S` after a wall falls,
  // and it is what the player has to see, because the wall is already gone. It runs its own eight
  // frames on its own timer rather than borrowing the sword's state machine — the sword may be
  // mid-swing at the same moment, and a dig is not a cut.
  const dig = atk ? atk.dig : 0;
  if (dig > 0) {
    const done = clamp01(1 - dig / DEEP.DIG_SWING_S);
    weaponState.tool = 'pick';
    weaponState.st = 2;
    weaponState.phase = done;
    weaponState.frame = Math.min(pickFrames - 1, (done * pickFrames) | 0);
    // The card drives forward into the blow and settles back out of it: the same signed kick the
    // sword uses, so the two tools share one language of recoil.
    weaponState.kick = done < 0.55 ? done / 0.55 : (1 - done) / 0.45;
    // …and the card slides ACROSS the view and back, peaking on the blow. The wall a dig breaks is
    // dead ahead, at the middle of the screen; with the card parked where it rests, the head came
    // down at 82% of the screen's width and the hole opened at 50%, so the tool and its effect were
    // in two different places. Out and back, because a pick is swung and recovered, not carried
    // through like a cut.
    weaponState.sweep = Math.sin(Math.PI * done) * 0.8;
    weaponState.sweepBack = weaponState.sweep;
  }
  return weaponState;
}
