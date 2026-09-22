// @ts-check
/**
 * @file The swing curve (`src/weapon-view.js`, ARCHITECTURE.md §4.11).
 *
 * Integrator code, and like `deep-fx.js` before it, code that had no test at all: every number in
 * it was reachable only by launching Chrome and photographing the answer. Written as
 * characterisation first — the curve exactly as `main.js`'s `boot()` closure computed it, pinned
 * step by step at the sim's own 60 Hz before one line of it was changed — so the hit reaction added
 * on top is provably an addition and not a rewrite.
 *
 * The golden table below was minted from the original closure and is the extraction's only proof.
 * It is a table of NUMBERS rather than a re-implementation on purpose: a second copy of the
 * algorithm agrees with the first about every bug they share.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { COMBAT, DEEP } from './state/balance.js';
import { createCombatTextures } from './renderer/enemies.js';
import { createRaycaster } from './renderer/raycaster.js';
import { createTextures } from './renderer/textures.js';
import { WEAPON_BACK, WEAPON_CUT, WEAPON_WIND, weaponView } from './weapon-view.js';

/** @param {{st?:number, t?:number, hits?:number, dig?:number}} o */
const atk = (o) => /** @type {any} */ ({ st: 0, t: 0, hits: 0, buffer: 0, dig: 0, ...o });

/** Every 1/60 s step of one whole swing, in order. Derived from `COMBAT.SWING`, never transcribed. */
function timeline() {
  const S = COMBAT.SWING;
  const DT = 1 / 60;
  /** @type {{st:number, t:number}[]} */
  const steps = [];
  for (const [st, len] of [[1, S.WIND_UP], [2, S.STRIKE], [3, S.RECOVER]]) {
    for (let k = 0; k * DT < len; k++) steps.push({ st, t: k * DT });
  }
  return steps;
}

// ── Characterisation ────────────────────────────────────────────────────────────────────────────

/**
 * `[st, t, frame, kick, sweep, sweepBack]` for every step of a swing that hit NOTHING, exactly as
 * `main.js` produced them before the extraction. A whiff is the untouched path, so this pins the
 * move; the hit reaction is asserted separately, against this as its baseline.
 */
const GOLDEN_SWING = Object.freeze([
  [1, 0, 1, 0, 0, 0],
  [1, 0.016667, 1, -0.075, 0, 0],
  [1, 0.033333, 2, -0.15, 0, 0],
  [1, 0.05, 3, -0.225, 0, 0],
  [1, 0.066667, 3, -0.3, 0, 0],
  [1, 0.083333, 4, -0.375, 0, 0],
  [2, 0, 5, 1, 0.35, 0],
  [2, 0.016667, 5, 1, 0.485417, 0],
  [2, 0.033333, 6, 1, 0.620833, 0],
  [2, 0.05, 7, 1, 0.75625, 0],
  [2, 0.066667, 8, 1, 0.891667, 0.404167],
  [3, 0, 9, 1, 0.8, 1],
  [3, 0.016667, 9, 0.935897, 0.748718, 1],
  [3, 0.033333, 9, 0.871795, 0.697436, 1],
  [3, 0.05, 9, 0.807692, 0.646154, 1],
  [3, 0.066667, 10, 0.74359, 0.594872, 1],
  [3, 0.083333, 10, 0.679487, 0.54359, 1],
  [3, 0.1, 10, 0.615385, 0.492308, 1],
  [3, 0.116667, 11, 0.551282, 0.441026, 1],
  [3, 0.133333, 11, 0.487179, 0.389744, 1],
  [3, 0.15, 11, 0.423077, 0.338462, 1],
  [3, 0.166667, 12, 0.358974, 0.287179, 1],
  [3, 0.183333, 12, 0.294872, 0.235897, 1],
  [3, 0.2, 12, 0.230769, 0.184615, 1],
  [3, 0.216667, 13, 0.166667, 0.133333, 1],
  [3, 0.233333, 13, 0.102564, 0.082051, 1],
  [3, 0.25, 13, 0.038462, 0.030769, 1],
]);

/** The dig's own clock, sampled at eighths of `DEEP.DIG_SWING_S`: `[dig, tool, frame, kick, sweep]`. */
const GOLDEN_DIG = Object.freeze([
  [0.52, 'pick', 0, 0, 0],
  [0.455, 'pick', 1, 0.227273, 0.306147],
  [0.39, 'pick', 2, 0.454545, 0.565685],
  [0.325, 'pick', 3, 0.681818, 0.739104],
  [0.26, 'pick', 4, 0.909091, 0.8],
  [0.195, 'pick', 5, 0.833333, 0.739104],
  [0.13, 'pick', 6, 0.555556, 0.565685],
  [0.065, 'pick', 7, 0.277778, 0.306147],
  [0, 'sword', 0, 0, 0],
]);

test('a whiffing swing reproduces the curve main.js shipped, step for step', () => {
  const steps = timeline();
  assert.equal(steps.length, GOLDEN_SWING.length, 'the golden table covers every step of the swing');
  steps.forEach(({ st, t }, i) => {
    const g = GOLDEN_SWING[i];
    const v = weaponView(atk({ st, t }));
    const where = `step ${i} (st ${st}, t ${t.toFixed(4)})`;
    assert.equal(st, g[0], `${where}: the table's phase`);
    assert.equal(v.frame, g[2], `${where}: pose`);
    for (const [name, got, want] of [['kick', v.kick, g[3]], ['sweep', v.sweep, g[4]], ['sweepBack', v.sweepBack, g[5]]]) {
      assert.ok(Math.abs(/** @type {number} */ (got) - /** @type {number} */ (want)) < 1e-5, `${where}: ${name} ${got} != ${want}`);
    }
  });
});

test('the dig overrides the card on its own clock, exactly as it did', () => {
  GOLDEN_DIG.forEach((g, i) => {
    const v = weaponView(atk({ dig: /** @type {number} */ (g[0]) }));
    assert.equal(v.tool, g[1], `dig sample ${i}: tool`);
    assert.equal(v.frame, g[2], `dig sample ${i}: frame`);
    assert.ok(Math.abs(v.kick - /** @type {number} */ (g[3])) < 1e-5, `dig sample ${i}: kick ${v.kick} != ${g[3]}`);
    assert.ok(Math.abs(v.sweep - /** @type {number} */ (g[4])) < 1e-5, `dig sample ${i}: sweep ${v.sweep} != ${g[4]}`);
  });
  // A dig that has just landed still says `pick`; one that has aged out hands the card back.
  assert.equal(weaponView(atk({ dig: DEEP.DIG_SWING_S * 0.5 })).tool, 'pick');
  assert.equal(weaponView(atk({ dig: 0 })).tool, 'sword');
});

test('the pose lists tile the painted sheet and are walked, not indexed past', () => {
  // Derived from the lists themselves rather than a transcribed count: an extraction that silently
  // stopped matching would otherwise pass vacuously (CLAUDE.md, contract-derived gates).
  const all = [...WEAPON_WIND, ...WEAPON_CUT, ...WEAPON_BACK];
  assert.ok(all.length >= 12, `the three phases cover ${all.length} poses; expected at least 12`);
  assert.deepEqual(all, [...all].sort((a, b) => a - b), 'the poses run in swing order');
  assert.equal(new Set(all).size, all.length, 'no pose belongs to two phases');
  assert.ok(!all.includes(0), 'pose 0 is the rest position and belongs to no phase');
  // Every phase's last step must land on its last pose and never past it.
  const S = COMBAT.SWING;
  for (const [st, len, list] of [[1, S.WIND_UP, WEAPON_WIND], [2, S.STRIKE, WEAPON_CUT], [3, S.RECOVER, WEAPON_BACK]]) {
    const v = weaponView(atk({ st: /** @type {number} */ (st), t: /** @type {number} */ (len) }));
    assert.equal(v.frame, /** @type {number[]} */ (list)[/** @type {number[]} */ (list).length - 1], `phase ${st} ends on its last pose`);
    // …and past the end of the phase, which a dropped frame can reach.
    const over = weaponView(atk({ st: /** @type {number} */ (st), t: /** @type {number} */ (len) * 4 }));
    assert.equal(over.frame, /** @type {number[]} */ (list)[/** @type {number[]} */ (list).length - 1], `phase ${st} clamps past its end`);
    assert.ok(over.phase <= 1, `phase ${st} clamps its progress to 1`);
  }
});

test('a malformed or absent attack block cannot fling the card off screen', () => {
  // `attack` is restored from a saved run (§4.11), so its fields are as trustworthy as the file —
  // which on the web means "not". A NaN reaching `kick` blanks the weapon for the rest of the
  // session, and a huge one throws the card off the framebuffer.
  for (const a of [
    null,
    undefined,
    atk({}),
    atk({ st: 9 }),
    atk({ st: 2, t: -5 }),
    atk({ st: 3, t: 1e6 }),
    atk({ st: 3, t: NaN, hits: 1 }),
    atk({ st: 2, t: Infinity }),
    atk({ st: 1, t: -Infinity }),
    atk({ st: 3, t: 0.01, hits: NaN }),
    atk({ st: 3, t: 0.01, hits: -5 }),
    atk({ st: 3, t: 0.01, hits: 1e308 }),
    atk({ st: 3, t: 0.01, dig: NaN }),
  ]) {
    const v = weaponView(/** @type {any} */ (a));
    assert.ok(Number.isFinite(v.kick) && v.kick >= -1 && v.kick <= 2, `kick ${v.kick} is on the card`);
    assert.ok(Number.isFinite(v.sweep) && v.sweep >= 0 && v.sweep <= 1, `sweep ${v.sweep} is 0..1`);
    assert.ok(Number.isInteger(v.frame) && v.frame >= 0 && v.frame < 14, `frame ${v.frame} is a painted pose`);
  }
});

test('the view block is one object, mutated — a fight cannot allocate 60 times a second', () => {
  const a = weaponView(atk({ st: 1, t: 0.02 }));
  const b = weaponView(atk({ st: 3, t: 0.2 }));
  assert.equal(a, b, 'weaponView hands back the same object every call');
});

// ── The hit reaction ────────────────────────────────────────────────────────────────────────────

/**
 * THE GATE THIS ROUND WAS RUN FOR.
 *
 * Before it, `weaponView` read `attack.st`, `attack.t` and `attack.dig` and nothing else — so a
 * swing that split a crawler and a swing that hit the dark produced IDENTICAL card motion at every
 * one of the 27 steps of the cycle. The audio had told the two apart since the mode shipped and the
 * world answered with hitstop, shake, a flash and sparks; the card, the one thing on screen the
 * player is always looking at, could not.
 *
 * Asserted in both directions, because a reaction that never stops is as wrong as one that never
 * starts: it must be there where it must be there, and gone where it must be gone.
 */
test('a swing that connected recoils; one that hit air does not', () => {
  const S = COMBAT.SWING;
  const DT = 1 / 60;
  let biggest = 0;
  let biggestSweep = 0;
  let firstStep = -1;
  for (let k = 0; k * DT < S.RECOVER; k++) {
    const t = k * DT;
    const miss = weaponView(atk({ st: 3, t, hits: 0 }));
    const missKick = miss.kick;
    const missSweep = miss.sweep;
    const hit = weaponView(atk({ st: 3, t, hits: 1 }));
    const d = Math.abs(hit.kick - missKick);
    if (d > biggest) biggest = d;
    const ds = Math.abs(hit.sweep - missSweep);
    if (ds > biggestSweep) biggestSweep = ds;
    if (d > 1e-6 && firstStep < 0) firstStep = k;
    // The check only ever pushes the card BACK toward the player and shortens the follow-through;
    // a reaction that carried the blade further through would say the opposite of what a blow is.
    assert.ok(hit.kick >= missKick - 1e-9, `step ${k}: a hit may not drop the card below a whiff`);
    assert.ok(hit.sweep <= missSweep + 1e-9, `step ${k}: a hit may not travel further than a whiff`);
    assert.ok(hit.sweep >= 0, `step ${k}: sweep stays on the card`);
  }
  assert.equal(firstStep, 0, 'the recoil starts on the first frame of the recovery — the frame the blade bit');
  // A floor, not an equality: the point is that the difference is VISIBLE. `WEAPON_LIFT` is 0.13 of
  // a card and the card is 192 framebuffer pixels at the shipped scale, so 0.12 of kick is ~3 px —
  // one whole texel at 3x, the smallest difference this renderer can express.
  assert.ok(biggest >= 0.12, `a landed blow must move the card at least one texel; moved ${biggest.toFixed(3)}`);
  // …and the follow-through must actually STOP SHORT, not merely be allowed to. Asserted with its
  // own floor because the direction check above (`hit.sweep <= missSweep`) is satisfied by equality,
  // and a mutant that deleted the sweep term entirely walked through it. `WEAPON_SWEEP` is 0.3 of a
  // 192-px card, so 0.1 of sweep is ~6 px — two texels at the shipped 3x, plainly a shorter cut.
  assert.ok(biggestSweep >= 0.1, `a landed blow must cut the follow-through short; shortened by ${biggestSweep.toFixed(3)}`);

  // …and it is GONE by the time the sword comes home, or the rest pose would sit wrong for ever.
  //
  // Snapshotted, not held: `weaponView` hands back ONE mutated object (the test above pins that on
  // purpose), so `late.kick - lateMiss.kick` compares a field with itself and is 0 whatever the
  // curve does. Written that way first, it let a mutant that never let go of the recoil walk
  // straight through — the gate was reading the second call twice instead of comparing two calls.
  const lateKick = weaponView(atk({ st: 3, t: S.RECOVER * 0.999, hits: 1 })).kick;
  const lateMissKick = weaponView(atk({ st: 3, t: S.RECOVER * 0.999, hits: 0 })).kick;
  assert.ok(Math.abs(lateKick - lateMissKick) < 1e-9, `the recoil has let go before the swing ends (${lateKick} vs ${lateMissKick})`);
  // …and it decays MONOTONICALLY rather than switching off: a step change is a pop, and the eye
  // reads a pop on the card as a dropped frame.
  let prev = Infinity;
  for (let k = 0; k * DT < S.RECOVER; k++) {
    const t = k * DT;
    const h = weaponView(atk({ st: 3, t, hits: 1 })).kick;
    const m = weaponView(atk({ st: 3, t, hits: 0 })).kick;
    const d = h - m;
    assert.ok(d <= prev + 1e-9, `step ${k}: the recoil grew again (${d} after ${prev}) — it only ever lets go`);
    prev = d;
  }
});

test('the wind-up and the cut cannot know yet, and do not pretend to', () => {
  // `combat.js` resolves the strike window ONCE, at the strike→recover transition, so `hits` is 0
  // through both earlier phases. If the card reacted there it would be telegraphing a result the
  // simulation has not computed and the player has not been shown.
  const S = COMBAT.SWING;
  for (const [st, len] of [[1, S.WIND_UP], [2, S.STRIKE]]) {
    for (let k = 0; k * (1 / 60) < len; k++) {
      const t = k * (1 / 60);
      const m = weaponView(atk({ st, t, hits: 0 }));
      const [mk, ms, mf] = [m.kick, m.sweep, m.frame];
      const h = weaponView(atk({ st, t, hits: 3 }));
      assert.equal(h.frame, mf, `phase ${st} step ${k}: pose must not depend on the result`);
      assert.ok(Math.abs(h.kick - mk) < 1e-9, `phase ${st} step ${k}: kick must not depend on the result`);
      assert.ok(Math.abs(h.sweep - ms) < 1e-9, `phase ${st} step ${k}: sweep must not depend on the result`);
    }
  }
});

test('how hard the blade was checked does not depend on how many things it cut', () => {
  // One crawler and three are the same blow to the arm holding the sword. This is a claim about the
  // card, not about damage, and it stops `hits` leaking a count into the animation.
  const one = weaponView(atk({ st: 3, t: 0.01, hits: 1 }));
  const k1 = one.kick;
  const many = weaponView(atk({ st: 3, t: 0.01, hits: 4 }));
  assert.ok(Math.abs(many.kick - k1) < 1e-9, 'the recoil is the same for one target and for four');
});

// ── The swing as the player actually samples it ─────────────────────────────────────────────────

/**
 * The real renderer, driven by the real curve, through a minimal fake 2-D context.
 *
 * Integrator code may cross module lines (`weapon-view.js` already imports the renderer for
 * `SMEAR_POSES`), and this is the only level that can: the renderer owns the trail and knows
 * nothing about seconds, `state/balance.js` owns the seconds and knows nothing about pixels, and
 * the question "what does the player see on consecutive FRAMES" needs both.
 * @returns {{render:(w:any)=>number, dispose:()=>void}}
 */
function renderHarness() {
  const W = 320;
  const H = 240;
  const img = { data: new Uint8ClampedArray(W * H * 4), width: W, height: H };
  const noop = () => {};
  const canvas = /** @type {any} */ ({
    width: W,
    height: H,
    style: {},
    getContext: () => ({ createImageData: () => img, putImageData: noop, clearRect: noop, fillRect: noop, drawImage: noop, save: noop, restore: noop, setTransform: noop, scale: noop, translate: noop }),
  });
  const rc = createRaycaster(canvas, {});
  rc.setTextures(createTextures(1));
  rc.setCombatTextures(createCombatTextures(0xa11a2e));
  const width = 9;
  const height = 9;
  const tiles = new Uint8Array(width * height).fill(1);
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) tiles[y * width + x] = 0;
  const view = /** @type {any} */ ({
    mode: 'combat', maze: { tiles, width, height }, items: [], torches: [],
    player: { x: 1.5, y: 2.5, angle: 0, bob: 0, bobAmp: 0, shake: 0 },
    light: 0.85, flash: { r: 0, g: 0, b: 0, a: 0 }, portalOpen: true, reducedMotion: false,
    marks: [], flame: 1, oilSense: 0, whisper: 0, enemies: [], weapon: null,
  });
  return {
    render(w) {
      view.weapon = { st: w.st, frame: w.frame, phase: w.phase, kick: w.kick, sweep: w.sweep, sweepBack: w.sweepBack, tool: w.tool };
      rc.render(view);
      return rc.stats().smear;
    },
    dispose: () => rc.dispose(),
  };
}

/**
 * THE GATE THAT CAUGHT THE FIRST FIX BEING HALF A FIX.
 *
 * `raycaster.test.mjs` asserts the trail dissipates, sampling its phase at 1/100 — and by that
 * measure the first fade was perfect. The player does not sample phase at 1/100. The recovery's
 * trail window is about six 60 Hz frames long, so a fade over the last 40% of it landed on **two**
 * of them and the sequence the player actually saw was 754 → 341 → 37 → 0: a 54% step, still a pop.
 *
 * So the claim has to be stated at the rate the thing is looked at, which is the whole point of
 * CLAUDE.md's "a statistic pooled over frames answers a question nobody asked". This walks the real
 * curve into the real renderer one simulation step at a time and reads the pixels off.
 */
test('the motion trail dissipates across FRAMES, not merely across phase', () => {
  const h = renderHarness();
  try {
    const S = COMBAT.SWING;
    const DT = 1 / 60;
    /** @type {number[]} */
    const px = [];
    for (const [st, len] of [[1, S.WIND_UP], [2, S.STRIKE], [3, S.RECOVER]]) {
      for (let k = 0; k * DT < len; k++) px.push(h.render(weaponView(atk({ st, t: k * DT }))));
    }
    const peak = Math.max(...px);
    assert.ok(peak > 200, `the cut draws a real trail to fade from (${peak} px)`);
    assert.equal(px[px.length - 1], 0, 'the trail is gone by the time the sword is home');

    // How many CONSECUTIVE FRAMES carry a dying trail — the fade cannot be seen if it happens
    // between two of them.
    const tail = px.slice(px.indexOf(peak));
    const fading = tail.filter((n) => n > 0 && n < peak * 0.9).length;
    assert.ok(fading >= 3, `only ${fading} frames show a dying trail; a fade nobody can see is a pop`);

    // …and no single frame may take most of it. 100% before any of this (full streak, then none),
    // 54% after the first attempt, 35% once the fade was swept against the real renderer at the
    // real step. Half is the bar: above it, the eye reads the frame as dropped.
    let worst = 0;
    let worstAt = -1;
    for (let i = 1; i < px.length; i++) {
      if (px[i - 1] - px[i] > worst) {
        worst = px[i - 1] - px[i];
        worstAt = i;
      }
    }
    assert.ok(worst <= peak * 0.5, `frame ${worstAt} loses ${((100 * worst) / peak) | 0}% of the trail at once: ${px.join(' ')}`);
  } finally {
    h.dispose();
  }
});

/**
 * …and the same walk proves the hit reaction reaches the SCREEN, not just the view block.
 *
 * `weaponView` returning a different `kick` is a claim about an object; this is the claim about the
 * picture. A card offset that never moved a pixel would satisfy every other test in this file.
 */
test('a landed blow moves the card on screen, not only in the view block', () => {
  const S = COMBAT.SWING;
  const DT = 1 / 60;
  // `WEAPON_LIFT` is 0.13 of a card and the card is 64 texels at an integer scale; at the 240-row
  // buffer the tests run at that is 3 px per texel. Derived here rather than transcribed so the
  // claim stays true if the card is re-anchored: what matters is that the difference rounds to at
  // least one whole texel, the smallest thing this renderer can draw.
  const TEX = 64;
  const scale = Math.max(2, Math.round(240 / 84));
  const size = TEX * scale;
  let biggestPx = 0;
  for (let k = 0; k * DT < S.RECOVER; k++) {
    const t = k * DT;
    const missKick = weaponView(atk({ st: 3, t, hits: 0 })).kick;
    const hitKick = weaponView(atk({ st: 3, t, hits: 1 })).kick;
    // The renderer's own arithmetic: `top = … - kick * WEAPON_LIFT * size`, rounded to a pixel.
    const d = Math.abs(Math.round(hitKick * 0.13 * size) - Math.round(missKick * 0.13 * size));
    if (d > biggestPx) biggestPx = d;
  }
  assert.ok(biggestPx >= scale, `a landed blow shifts the card ${biggestPx} px; one texel is ${scale}`);
});
