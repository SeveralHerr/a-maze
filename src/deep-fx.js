// @ts-check
/**
 * @file What the Deep wave's events LOOK like (ARCHITECTURE.md §4.13): the dust off a struck wall,
 * the rubble of a broken one, the notices that say why a pickaxe did nothing or where the torch
 * went, and the dread pulling the edges of the screen in.
 *
 * Integrator code, split out of `main.js` so the composition root grows by a call and not by a
 * page. It owns no state beyond the eased "how dark is it" value, and it is handed everything it
 * touches — particles, HUD, flashes — rather than importing a subsystem's internals.
 */

import { PARTICLE, PARTICLE_COLORS } from './renderer/particles.js';
import { DEEP } from './state/balance.js';

export const NOTICE_TORCH_STOLEN = 'Your Torch Is Taken - Hunt It Down';
export const NOTICE_TORCH_BACK = 'The Torch Is Yours Again';
export const NOTICE_PICK_KEY = 'Pickaxe - R Breaks a Wall';
export const NOTICE_PICK_TOUCH = 'Pickaxe - PICK Breaks a Wall';
export const NOTICE_NO_PICK = 'No Pickaxe';
export const NOTICE_DIG_REACH = 'No Wall Within Reach';
export const NOTICE_DIG_EDGE = 'The Outer Wall Holds';
export const NOTICE_SECRET = 'A Hidden Chamber';
export const NOTICE_FULL_PICKS = 'You Can Carry No More';

/** Seconds for the light to fall when the torch is taken, and to return when it comes back. */
const DARK_FALL_S = 0.35;
const DARK_RISE_S = 0.9;

/**
 * @typedef {Object} DeepFxDeps
 * @property {{burst:Function}} particles  the raycaster's particle system
 * @property {{notice:(text:string)=>void}} hud
 * @property {() => number} rand          0..1, the effects RNG
 * @property {{r:number, g:number, b:number, a:number}} worldFlash  the in-world tint (pickups)
 * @property {() => boolean} isTouch
 */

/**
 * @param {DeepFxDeps} deps
 */
export function createDeepFx(deps) {
  const { particles, hud, rand, worldFlash, isTouch } = deps;
  /** 1 = the player holds the torch, `DARK_LIGHT` = it is gone; eased so the dark ARRIVES. */
  let lightK = 1;

  /**
   * Route one event. Returns true when it was one of this wave's.
   * @param {any} ev
   * @param {any} state
   * @returns {boolean}
   */
  function route(ev, state) {
    switch (ev.type) {
      case 'wallHit':
        // Stone dust off the fracture: the wall answered, so hit it again.
        particles.burst(PARTICLE.DUST, ev.x, ev.y, 0.5, 16, 1.4, 0.7, PARTICLE_COLORS.dust, rand);
        particles.burst(PARTICLE.SPARK, ev.x, ev.y, 0.5, 8, 2.2, 0.35, PARTICLE_COLORS.sparkPale, rand);
        return true;
      case 'wallBreak':
        // Rubble thrown out of the gap, and a slow pall of dust hanging where the wall was.
        particles.burst(PARTICLE.SPARK, ev.x, ev.y, 0.45, 40, 3.2, 0.8, PARTICLE_COLORS.dust, rand);
        particles.burst(PARTICLE.DUST, ev.x, ev.y, 0.55, 34, 1.1, 1.6, PARTICLE_COLORS.dust, rand);
        if (ev.secret) hud.notice(NOTICE_SECRET);
        return true;
      case 'dig':
        if (!ev.ok) hud.notice(ev.why === 'empty' ? NOTICE_NO_PICK : ev.why === 'edge' ? NOTICE_DIG_EDGE : NOTICE_DIG_REACH);
        return true;
      case 'torchStolen':
        hud.notice(NOTICE_TORCH_STOLEN);
        particles.burst(PARTICLE.EMBER, ev.x, ev.y, 0.6, 18, 1.6, 0.9, PARTICLE_COLORS.emberHot, rand);
        return true;
      case 'torchBack':
        hud.notice(NOTICE_TORCH_BACK);
        worldFlash.r = 255;
        worldFlash.g = 190;
        worldFlash.b = 110;
        worldFlash.a = Math.min(0.55, worldFlash.a + 0.42);
        return true;
      case 'predation':
        // Seen only if the player happens to be looking: a dark spatter where something died.
        particles.burst(PARTICLE.SPARK, ev.x, ev.y, 0.4, 22, 2.4, 0.7, PARTICLE_COLORS.ember, rand);
        return true;
      case 'pickup':
        if (ev.kind !== 'pick') return false;
        hud.notice(state.run.picks >= DEEP.MAX_PICKS ? NOTICE_FULL_PICKS : isTouch() ? NOTICE_PICK_TOUCH : NOTICE_PICK_KEY);
        return false; // the ordinary pickup burst still plays
      default:
        return false;
    }
  }

  /**
   * The multiplier on `view.light` this frame: 1 with the torch in hand, easing down to
   * `DEEP.THIEF.DARK_LIGHT` while a Pilferer has it. Never zero — a black screen is not darkness.
   * @param {any} state
   * @param {number} frameDt
   * @returns {number}
   */
  function lightScale(state, frameDt) {
    const target = state.run && state.run.torchStolen === true ? DEEP.THIEF.DARK_LIGHT : 1;
    if (lightK === target) return lightK;
    const span = 1 - DEEP.THIEF.DARK_LIGHT;
    const rate = (span / (target < lightK ? DARK_FALL_S : DARK_RISE_S)) * frameDt;
    lightK = Math.abs(target - lightK) <= rate ? target : lightK + Math.sign(target - lightK) * rate;
    return lightK;
  }

  /**
   * Extra vignette from `derived.dread`: a slow lub-dub that tightens the edges of the view as a
   * Gorger nears, so the warning exists with the sound off. Steady (no throb) under Reduced Motion.
   * @param {any} state
   * @param {boolean} reduced
   * @returns {number} 0..~0.3, added to the post stack's vignette
   */
  function dreadVignette(state, reduced) {
    const dread = state.derived && state.derived.dread > 0 ? state.derived.dread : 0;
    if (dread <= 0 || state.phase !== 'playing') return 0;
    if (reduced) return dread * 0.16;
    // Heart rate rises with dread: 50 → 110 bpm. Two thumps per beat, the second softer.
    const bps = (50 + 60 * dread) / 60;
    const ph = (state.time * bps) % 1;
    const thump = Math.exp(-ph * 9) + 0.6 * Math.exp(-Math.abs(ph - 0.28) * 14);
    return dread * (0.1 + 0.2 * Math.min(1, thump));
  }

  return { route, lightScale, dreadVignette };
}
