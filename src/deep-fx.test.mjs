// @ts-check
/**
 * @file The Deep wave's event→effect router (`src/deep-fx.js`, ARCHITECTURE.md §4.13).
 *
 * Integrator code, and until this file it was the only part of the wave with no test at all: every
 * burst it fires and every notice it raises was reachable solely by playing the game and looking.
 * Written as characterisation first — what the router already did, pinned before anything was
 * changed — so the spike-bite effect added on top is provably an addition.
 *
 * What it asserts is the CONTRACT between the router and `main.js`, which is the half a screenshot
 * cannot show: `route()` returning true means "wholly mine, stop here", and an event that still
 * needs the composition root's flash, vignette or HUD wedge must return false or that feedback
 * silently disappears.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createDeepFx, NOTICE_DIG_EDGE, NOTICE_DIG_REACH, NOTICE_NO_PICK, NOTICE_SECRET, NOTICE_TORCH_STOLEN } from './deep-fx.js';
import { PARTICLE_COLORS } from './renderer/particles.js';

/**
 * A router wired to recording stand-ins, so every effect it fires is inspectable.
 * @returns {{fx:any, bursts:any[], notices:string[], worldFlash:{r:number,g:number,b:number,a:number}}}
 */
function harness(touch = false) {
  /** @type {any[]} */
  const bursts = [];
  /** @type {string[]} */
  const notices = [];
  const worldFlash = { r: 0, g: 0, b: 0, a: 0 };
  const fx = createDeepFx({
    particles: {
      burst: (/** @type {number} */ kind, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z, /** @type {number} */ n, /** @type {number} */ speed, /** @type {number} */ life, /** @type {number} */ color) => {
        bursts.push({ kind, x, y, z, n, speed, life, color });
        return n;
      },
      spawn: (/** @type {number} */ kind, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z, /** @type {number} */ vx, /** @type {number} */ vy, /** @type {number} */ vz, /** @type {number} */ life, /** @type {number} */ color) => {
        bursts.push({ kind, x, y, z, n: 1, vx, vy, vz, life, color });
        return true;
      },
    },
    hud: { notice: (/** @type {string} */ t) => notices.push(t) },
    rand: () => 0.5,
    worldFlash,
    isTouch: () => touch,
  });
  return { fx, bursts, notices, worldFlash };
}

/** A minimal state the router is happy to read. */
const state = () => ({ run: { picks: 0, torchStolen: false }, player: { x: 4, y: 4 } });

test('the router claims exactly the events it can finish, and leaves the rest to main.js', () => {
  const { fx } = harness();
  const s = state();
  // Wholly the wave's: nothing else in the composition root reacts to these.
  for (const ev of [
    { type: 'wallHit', x: 3, y: 3 },
    { type: 'wallBreak', x: 3, y: 3, secret: true },
    { type: 'dig', ok: false, why: 'empty' },
    { type: 'torchStolen', x: 3, y: 3 },
    { type: 'torchBack' },
    { type: 'predation', x: 3, y: 3 },
  ]) {
    assert.equal(fx.route(ev, s), true, `${ev.type} is the wave's to finish`);
  }
  // NOT the wave's: `main.js` still owes these a score pop, a flash, a vignette or a hurt wedge,
  // and a `true` here would delete that feedback without a single test going red.
  for (const ev of [
    { type: 'pickup', kind: 'pick', x: 3, y: 3 },
    { type: 'pickup', kind: 'gem', x: 3, y: 3 },
    { type: 'playerHit', kind: 'crawler', damage: 8, x: 3, y: 3 },
    { type: 'levelComplete' },
  ]) {
    assert.equal(fx.route(ev, s), false, `${ev.type} still needs the composition root`);
  }
});

test('a struck wall throws dust and a broken one throws rubble, at the event, not at the player', () => {
  const { fx, bursts, notices } = harness();
  const s = state();
  fx.route({ type: 'wallHit', x: 7.5, y: 2.5 }, s);
  assert.equal(bursts.length, 2, 'dust and sparks');
  for (const b of bursts) {
    assert.equal(b.x, 7.5);
    assert.equal(b.y, 2.5);
  }
  bursts.length = 0;
  fx.route({ type: 'wallBreak', x: 7.5, y: 2.5, secret: true }, s);
  // A break throws more than a hit does, or the two read the same.
  const hit = 16 + 8;
  const broke = bursts.reduce((a, b) => a + b.n, 0);
  assert.ok(broke > hit * 2, `a break throws ${broke} particles against a hit's ${hit}`);
  assert.deepEqual(notices, [NOTICE_SECRET], 'a secret chamber announces itself');
});

test('a dig that did nothing says which nothing it did', () => {
  const { fx, notices } = harness();
  const s = state();
  fx.route({ type: 'dig', ok: false, why: 'empty' }, s);
  fx.route({ type: 'dig', ok: false, why: 'reach' }, s);
  fx.route({ type: 'dig', ok: false, why: 'edge' }, s);
  fx.route({ type: 'dig', ok: true }, s);
  assert.deepEqual(notices, [NOTICE_NO_PICK, NOTICE_DIG_REACH, NOTICE_DIG_EDGE], 'only the failures speak');
});

test('the stolen torch runs off with its own flame', () => {
  const { fx, bursts, notices } = harness();
  fx.route({ type: 'torchStolen', x: 9, y: 1 }, state());
  assert.deepEqual(notices, [NOTICE_TORCH_STOLEN]);
  assert.equal(bursts.length, 1);
  assert.equal(bursts[0].color, PARTICLE_COLORS.emberHot);
});

/**
 * ## The wall that bit you has to show it
 *
 * The spiked wall was the one feature in the wave whose whole point is something that HAPPENS, and
 * the only marks it left were at the edges of the screen: a full-frame red flash, a wound vignette
 * and a direction wedge in the HUD. At the point of contact — the middle of the frame, where the
 * player is looking, on the thing that did it — nothing changed at all. Stepping back showed the
 * same clean iron as before the hit.
 *
 * So the bite now throws blood off the wall and a spark off the steel, at the contact point the
 * event already carries, and the router still returns false because the flash and the wedge are
 * `main.js`'s and are not being taken away.
 */
test('the spikes leave blood where they bit, and a creature blow does not', () => {
  const { fx, bursts } = harness();
  const s = state();
  assert.equal(fx.route({ type: 'playerHit', kind: 'spikes', damage: 20, x: 6.25, y: 3.5 }, s), false, 'the flash and the wedge are still main.js');
  assert.ok(bursts.length >= 2, `the bite threw ${bursts.length} bursts`);
  // Between the player and the contact, not AT the contact: `sim.js` reports the hit half a tile
  // along the direction of travel, which with the body against the stone is half a tile inside it,
  // and a particle inside a wall is depth-tested away — thirty particles no frame would contain.
  for (const b of bursts) {
    const along = (b.x - s.player.x) / (6.25 - s.player.x);
    assert.ok(along > 0.3 && along < 0.85, `the blood is ${(along * 100) | 0}% of the way into the wall`);
    assert.ok(Math.abs((b.y - s.player.y) / (3.5 - s.player.y) - along) < 1e-9, 'and on the line to it');
  }
  assert.ok(
    bursts.filter((b) => b.color === PARTICLE_COLORS.blood).length >= 10,
    `only ${bursts.filter((b) => b.color === PARTICLE_COLORS.blood).length} of the bite is blood-coloured`,
  );
  // Thrown OUT of the wall, not in a sphere around the contact. A sphere puts half of everything
  // inside the stone on its first frame, where the depth test deletes it: the burst version threw
  // 36 particles and the shot's own count said 7 of them reached a frame.
  const out = bursts.filter((b) => b.vx !== undefined);
  assert.ok(out.length >= 10, `only ${out.length} drops carry a direction`);
  for (const b of out) {
    // The contact is at +x of the player here, so "out of the wall" is a negative x velocity.
    assert.ok(b.vx < 0, `a drop is thrown INTO the wall (vx ${b.vx.toFixed(2)})`);
    assert.ok(b.vz > 0, 'and it leaves the wall rising, so it arcs back down the face');
  }
  // A creature's blow is not a wall: it has its own art and its own hit reaction, and spattering
  // the corridor on every crawler swipe would make the screen soup.
  bursts.length = 0;
  fx.route({ type: 'playerHit', kind: 'crawler', damage: 8, x: 6.25, y: 3.5 }, s);
  assert.equal(bursts.length, 0, 'a crawler blow throws nothing off the wall');
});
