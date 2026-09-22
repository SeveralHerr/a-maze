// @ts-check
/**
 * @file The Deep wave (ARCHITECTURE.md §4.13): remains, carrion, the Gorger, the Pilferer, the
 * pickaxe, spiked walls and secret chambers — driven through the **real reducer** on levels built by
 * the **real generator**, like `combat.test.mjs`, because what is worth proving is that a key press
 * opens a wall and a stolen torch comes back, not that an internal function returns what it says.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createInitialState, reducer } from './game.js';
import { COMBAT, DEEP, combatParams, deepParams, deepSpawns, enemyStats, levelParams } from './balance.js';
import { ENEMY_KINDS, ST_DEAD, ST_FEED, ST_FLEE, ST_IDLE } from './combat.js';
import { applyMid, snapshotMidLevel, sanitizeRunSave } from './runsave.js';
import { buildLevel } from '../maze/level.js';
import { TILE, DIR_DX, DIR_DY } from '../maze/constants.js';

/** A New Descent level, stamped exactly as main.js asks for it. @param {number} lv @param {number} seed */
const deepLevel = (lv, seed) => buildLevel({ ...levelParams(lv), deep: deepParams(lv) }, seed);

/**
 * A state in `playing` on a real level.
 * @param {'classic'|'combat'} mode @param {number} [lv] @param {number} [seed]
 */
function run(mode, lv = 1, seed = 4242) {
  const s = createInitialState();
  reducer(s, { type: 'newGame', seed, mode });
  s.level = lv;
  reducer(s, { type: 'levelReady', data: mode === 'combat' ? deepLevel(lv, seed) : buildLevel(levelParams(lv), seed) });
  assert.equal(s.phase, 'playing');
  return /** @type {any} */ (s);
}

/** @param {any} s @param {number} [n] @param {string[]} [press] @param {Partial<{moveX:number, moveY:number}>} [axes] */
function tick(s, n = 1, press = [], axes = {}) {
  const input = { moveX: 0, moveY: 0, turn: 0, lookDX: 0, pressed: new Set(press), attackHeld: false, ...axes };
  for (let i = 0; i < n; i++) reducer(s, { type: 'tick', dt: 1 / 60, input });
}

/** @param {any} s @param {string} type */
const events = (s, type) => s.events.filter((/** @type {any} */ e) => e.type === type);

/** Put the body somewhere, at rest, looking along `angle`. @param {any} s */
function place(s, x, y, angle = 0) {
  const p = s.player;
  p.x = p.px = x;
  p.y = p.py = y;
  p.angle = p.pangle = angle;
  p.vx = p.vy = 0;
}

/** Send every enemy far away and to sleep, so a test owns the floor. @param {any} s */
function clearFloor(s) {
  for (const e of s.enemies) {
    e.st = ST_DEAD;
    e.hp = 0;
    e.t = 99;
    e.awake = false;
  }
}

/**
 * A straight run of floor: a tile with at least `n` open tiles after it in one direction.
 * @param {any} s @param {number} n @returns {{x:number, y:number, d:number}}
 */
function corridor(s, n) {
  const { tiles, width, height } = s.levelData.maze;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      for (let d = 0; d < 4; d++) {
        let ok = true;
        for (let k = 0; k <= n && ok; k++) {
          const tx = x + DIR_DX[d] * k;
          const ty = y + DIR_DY[d] * k;
          ok = tx > 0 && ty > 0 && tx < width - 1 && ty < height - 1 && tiles[ty * width + tx] === TILE.FLOOR;
        }
        if (ok) return { x, y, d };
      }
    }
  }
  throw new Error(`no corridor of ${n} tiles`);
}

/** Revive slot `i` as a fresh creature of `kind` at (x, y). @param {any} s */
function summon(s, i, kind, x, y) {
  const e = s.enemies[i];
  const stats = enemyStats(kind);
  Object.assign(e, { kind, x, y, px: x, py: y, hp: stats.hp, hpMax: stats.hp, st: ST_IDLE, t: 0, cool: 0, awake: false, hurt: 0, hunt: 0, poise: 0, kx: 0, ky: 0, kt: 0, prey: -1, carry: false, back: -1, damage: stats.damage, lkx: x, lky: y });
  return e;
}

// ─── Classic Descent is untouched ────────────────────────────────────────────────────────────

test('classic: no picks, no dread, a dig press does nothing, and the level carries no stamp', () => {
  const s = run('classic', 3);
  assert.equal(s.levelData.deep, undefined);
  for (const t of s.levelData.maze.tiles) assert.ok(t <= TILE.WALL);
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    tick(s, 1, ['dig'], { moveY: 1 });
    for (const e of s.events) seen.add(e.type);
  }
  for (const t of ['dig', 'wallBreak', 'wallHit', 'torchStolen', 'predation', 'playerHit']) assert.equal(seen.has(t), false, `classic emitted ${t}`);
  assert.equal(s.run.picks, 0);
  assert.equal(s.run.torchStolen, false);
  assert.equal(s.derived.dread, 0);
  assert.deepEqual(s.breaks, []);
});

// ─── Who is on the floor ─────────────────────────────────────────────────────────────────────

test('spawn: the special kinds and the carrion are carved out of the count, never added to it', () => {
  for (const lv of [1, 2, 3, 8, 15]) {
    const s = run('combat', lv);
    const want = deepSpawns(lv);
    assert.equal(s.enemies.length, combatParams(lv).count, `level ${lv}: the count is still the curve's`);
    assert.ok(s.enemies.length <= COMBAT.MAX_ENEMIES);
    const living = s.enemies.filter((/** @type {any} */ e) => e.st !== ST_DEAD);
    assert.equal(living.filter((/** @type {any} */ e) => e.kind === 'gorger').length, want.gorgers, `level ${lv} gorgers`);
    assert.equal(living.filter((/** @type {any} */ e) => e.kind === 'thief').length, want.thieves, `level ${lv} thieves`);
    const dead = s.enemies.filter((/** @type {any} */ e) => e.st === ST_DEAD);
    assert.equal(dead.length, want.carrion, `level ${lv} carrion`);
    for (const e of dead) assert.ok(e.t >= COMBAT.CORPSE_SECONDS && e.hp === 0, 'carrion is already settled');
    // Nothing stands in a sealed chamber.
    const rooms = new Set(s.levelData.deep.rooms);
    for (const e of s.enemies) assert.ok(!rooms.has(Math.floor(e.y) * s.levelData.maze.width + Math.floor(e.x)));
  }
  assert.deepEqual(deepSpawns(1), { gorgers: 0, thieves: 0, carrion: 0 }, 'floor 1 teaches the sword and nothing else');
  assert.ok(deepSpawns(3).gorgers >= 1 && deepSpawns(3).carrion >= 1, 'carrion arrives WITH the thing that explains it');
  assert.equal(deepSpawns(2).carrion, 0, 'a body means "I was here" until floor 3 breaks the promise');
});

test('enemyStats: every kind in the save-format list has a complete stat block', () => {
  assert.ok(ENEMY_KINDS.length >= 4);
  const keys = Object.keys(COMBAT.CRAWLER);
  for (const kind of ENEMY_KINDS) {
    const st = /** @type {any} */ (enemyStats(kind));
    for (const k of keys) assert.ok(Number.isFinite(st[k]), `${kind}.${k}`);
  }
  assert.equal(enemyStats(/** @type {any} */ ('nonsense')), COMBAT.CRAWLER);
  assert.ok(/** @type {any} */ (COMBAT.THIEF).fleeSpeed < 3.2, 'a determined chase reels the Pilferer in');
});

// ─── Remains ─────────────────────────────────────────────────────────────────────────────────

test('remains: a killed creature stays where it fell for the rest of the floor', () => {
  const s = run('combat', 1);
  clearFloor(s);
  const c = corridor(s, 3);
  const e = summon(s, 0, 'crawler', c.x + 0.5 + DIR_DX[c.d], c.y + 0.5 + DIR_DY[c.d]);
  e.hp = 1;
  place(s, c.x + 0.5, c.y + 0.5, Math.atan2(DIR_DY[c.d], DIR_DX[c.d]));
  let killed = false;
  for (let i = 0; i < 60 && !killed; i++) {
    tick(s, 1, i === 0 ? ['attack'] : []);
    killed = events(s, 'enemyHit').some((/** @type {any} */ h) => h.killed);
  }
  assert.ok(killed, 'the swing killed it');
  tick(s, 60 * 20);
  assert.equal(e.st, ST_DEAD, 'twenty seconds on, the slot still holds the body');
  assert.ok(e.t >= COMBAT.CORPSE_SECONDS && e.t < COMBAT.CORPSE_SECONDS + 1, 'its timer stops rather than running for ever');
  assert.ok(Math.abs(e.x - (c.x + 0.5 + DIR_DX[c.d])) < 1.5 && Math.abs(e.y - (c.y + 0.5 + DIR_DY[c.d])) < 1.5, 'about where it fell');
});

// ─── The Gorger ──────────────────────────────────────────────────────────────────────────────

test('gorger: unwatched, it hunts another creature, kills it for nothing, and feeds', () => {
  const s = run('combat', 3);
  clearFloor(s);
  const c = corridor(s, 4);
  const g = summon(s, 0, 'gorger', c.x + 0.5, c.y + 0.5);
  const prey = summon(s, 1, 'crawler', c.x + 0.5 + DIR_DX[c.d] * 3, c.y + 0.5 + DIR_DY[c.d] * 3);
  // The player is inside the active radius but cannot see either of them: a tile with no sight line.
  const maze = s.levelData.maze;
  let parked = false;
  for (let y = 1; y < maze.height - 1 && !parked; y += 2) {
    for (let x = 1; x < maze.width - 1 && !parked; x += 2) {
      const dx = x + 0.5 - g.x;
      const dy = y + 0.5 - g.y;
      const d2 = dx * dx + dy * dy;
      if (maze.tiles[y * maze.width + x] !== TILE.FLOOR || d2 < 64 || d2 > 20 * 20) continue;
      if (x === c.x || y === c.y) continue; // same row or column might see down the corridor
      place(s, x + 0.5, y + 0.5);
      parked = true;
    }
  }
  assert.ok(parked);
  const score = s.run.score;
  const purse = s.progress.purse;
  let ate = null;
  for (let i = 0; i < 60 * 12 && ate === null; i++) {
    tick(s);
    ate = events(s, 'predation')[0] || null;
    assert.equal(g.awake, false, 'it never noticed the player');
  }
  assert.ok(ate !== null, 'a predation event was emitted');
  assert.equal(ate.kind, 'crawler');
  assert.equal(prey.st, ST_DEAD, 'the prey is remains now');
  assert.equal(g.st, ST_FEED, 'and the gorger feeds');
  assert.equal(s.run.score, score, 'no score for a kill the player did not make');
  assert.equal(s.progress.purse, purse, 'and no purse');
  assert.equal(s.run.kills, 0);
  tick(s, Math.ceil(DEEP.FEED_SECONDS * 60) + 2);
  assert.equal(g.st, ST_IDLE, 'then it moves on');
});

test('gorger: a feeding one can be WATCHED — it only notices the player up close', () => {
  const s = run('combat', 3);
  clearFloor(s);
  const c = corridor(s, 8);
  const at = (/** @type {number} */ k) => [c.x + 0.5 + DIR_DX[c.d] * k, c.y + 0.5 + DIR_DY[c.d] * k];
  const g = summon(s, 0, 'gorger', at(7)[0], at(7)[1]);
  g.st = ST_FEED;
  // In plain sight down a straight corridor, 7 tiles off: an idle creature would wake at 16.
  place(s, at(0)[0], at(0)[1], Math.atan2(DIR_DY[c.d], DIR_DX[c.d]));
  tick(s, 30);
  assert.equal(g.awake, false, 'seven tiles away, in full view, it keeps eating');
  assert.equal(g.st, ST_FEED);
  assert.ok(s.derived.dread > 0, 'but the player can hear it');
  // An idle gorger at the same range notices at once — the distraction is the meal, not the kind.
  const idle = summon(s, 1, 'gorger', at(6)[0], at(6)[1]);
  tick(s, 2);
  assert.equal(idle.awake, true);
  idle.st = ST_DEAD;
  idle.hp = 0;
  // Walk in: inside BUSY_WAKE_TILES it looks up.
  place(s, at(7 - (DEEP.BUSY_WAKE_TILES - 1))[0], at(7 - (DEEP.BUSY_WAKE_TILES - 1))[1], Math.atan2(DIR_DY[c.d], DIR_DX[c.d]));
  tick(s, 2);
  assert.equal(g.awake, true, 'close enough, and the meal is forgotten');
});

test('dread: rises with the nearest LIVING gorger whether or not it is awake, and is 0 without one', () => {
  const s = run('combat', 3);
  clearFloor(s);
  tick(s);
  assert.equal(s.derived.dread, 0, 'no gorger, no dread');
  const g = summon(s, 0, 'gorger', s.player.x + 40, s.player.y);
  tick(s);
  assert.equal(s.derived.dread, 0, 'out of earshot');
  let last = 0;
  for (const d of [14, 10, 6, 2]) {
    // Inside solid rock, so it can neither see nor move: dread is distance, not line of sight.
    g.x = g.px = s.player.x + d;
    g.y = g.py = s.player.y;
    g.awake = false;
    g.st = ST_IDLE;
    tick(s);
    assert.ok(s.derived.dread > last, `dread rises at ${d} tiles (${s.derived.dread})`);
    assert.ok(s.derived.dread <= 1);
    last = s.derived.dread;
  }
  g.st = ST_DEAD;
  g.hp = 0;
  tick(s);
  assert.equal(s.derived.dread, 0, 'a dead gorger frightens nobody');
});

// ─── The Pilferer ────────────────────────────────────────────────────────────────────────────

/** Stage a theft in a corridor; returns the thief. @param {any} s */
function stageTheft(s) {
  clearFloor(s);
  const c = corridor(s, 5);
  const th = summon(s, 0, 'thief', c.x + 0.5 + DIR_DX[c.d] * 1.2, c.y + 0.5 + DIR_DY[c.d] * 1.2);
  place(s, c.x + 0.5, c.y + 0.5, Math.atan2(DIR_DY[c.d], DIR_DX[c.d]));
  let stolen = false;
  for (let i = 0; i < 180 && !stolen; i++) {
    tick(s);
    stolen = events(s, 'torchStolen').length > 0;
  }
  assert.ok(stolen, 'the pilferer took the torch');
  return th;
}

test('thief: its blow takes the torch, not health — then it runs, and the torch keeps burning', () => {
  const s = run('combat', 2);
  const hp = s.run.hp;
  const th = stageTheft(s);
  assert.equal(s.run.torchStolen, true);
  assert.equal(th.carry, true);
  assert.equal(th.st, ST_FLEE);
  assert.equal(s.run.hp, hp, 'no damage: the theft IS the blow');
  const fuel = s.run.fuel;
  const d0 = Math.hypot(th.x - s.player.x, th.y - s.player.y);
  tick(s, 90);
  const d1 = Math.hypot(th.x - s.player.x, th.y - s.player.y);
  assert.ok(d1 > d0 + 1.5, `it ran (${d0.toFixed(2)} → ${d1.toFixed(2)} tiles)`);
  assert.ok(s.run.fuel < fuel, 'the clock does not stop because someone else is holding it');
  assert.equal(events(s, 'playerHit').length, 0);
});

test('thief: it tires and cowers still carrying; killing the carrier returns the torch', () => {
  const s = run('combat', 2);
  const th = stageTheft(s);
  tick(s, Math.ceil((DEEP.THIEF.TIRE_SECONDS + 1) * 60));
  assert.equal(th.carry, true, 'still has it');
  assert.notEqual(th.st, ST_FLEE, 'but it has stopped running');
  assert.equal(s.run.torchStolen, true);
  // Walk up and cut it down: teleport beside it, facing it, one hit point left.
  th.hp = 1;
  th.st = ST_IDLE;
  th.awake = false;
  th.cool = 99; // too winded to bolt
  place(s, th.x - 0.8, th.y, 0);
  let back = false;
  for (let i = 0; i < 60 && !back; i++) {
    tick(s, 1, i === 0 ? ['attack'] : []);
    back = events(s, 'torchBack').length > 0;
  }
  assert.ok(back, 'torchBack was emitted');
  assert.equal(s.run.torchStolen, false);
  assert.equal(th.carry, false);
  assert.equal(th.st, ST_DEAD);
});

test('thief: the next floor hands the torch back, and a second thief cannot steal what is gone', () => {
  const s = run('combat', 2);
  const th = stageTheft(s);
  const other = summon(s, 1, 'thief', s.player.x + 0.9, s.player.y);
  other.awake = true;
  const hp = s.run.hp;
  let bitten = false;
  for (let i = 0; i < 240 && !bitten; i++) {
    tick(s);
    bitten = events(s, 'playerHit').length > 0;
    assert.equal(events(s, 'torchStolen').length, 0, 'there is no second torch to take');
  }
  assert.ok(bitten && s.run.hp < hp, 'with nothing to steal, it bites');
  assert.equal(th.carry, true);
  reducer(s, { type: 'debugWin' });
  reducer(s, { type: 'nextLevel' });
  reducer(s, { type: 'levelReady', data: deepLevel(3, 77) });
  assert.equal(s.run.torchStolen, false);
  assert.ok(s.enemies.every((/** @type {any} */ e) => e.carry === false));
});

// ─── The pickaxe ─────────────────────────────────────────────────────────────────────────────

/** Face a wall that is interior and adjacent to the player's tile. @param {any} s */
function faceInteriorWall(s) {
  const { tiles, width, height } = s.levelData.maze;
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      if (tiles[y * width + x] !== TILE.FLOOR) continue;
      for (let d = 0; d < 4; d++) {
        const wx = x + DIR_DX[d];
        const wy = y + DIR_DY[d];
        if (wx < 2 || wy < 2 || wx > width - 3 || wy > height - 3) continue;
        if (tiles[wy * width + wx] !== TILE.WALL) continue;
        place(s, x + 0.5, y + 0.5, Math.atan2(DIR_DY[d], DIR_DX[d]));
        return { wx, wy };
      }
    }
  }
  throw new Error('no interior wall');
}

test('pickaxe: picked up to a cap, carried; one press turns the wall ahead into floor and spends it', () => {
  const s = run('combat', 2);
  clearFloor(s);
  const pick = s.levelData.items.find((/** @type {any} */ it) => it.kind === 'pick');
  assert.ok(pick, 'a floor-2 level holds a pickaxe');
  place(s, pick.x, pick.y);
  tick(s);
  assert.equal(s.run.picks, 1);
  assert.equal(pick.taken, true);
  assert.deepEqual(events(s, 'pickup').map((/** @type {any} */ e) => e.kind), ['pick']);

  const { wx, wy } = faceInteriorWall(s);
  const w = s.levelData.maze.width;
  // A sconce on that wall goes with it.
  s.levelData.torches.push({ x: wx, y: wy, face: 0 });
  const torches = s.levelData.torches.length;
  tick(s, 1, ['dig']);
  assert.equal(s.levelData.maze.tiles[wy * w + wx], TILE.FLOOR, 'the wall is floor now');
  assert.deepEqual(s.breaks, [wy * w + wx]);
  assert.equal(s.run.picks, 0, 'single use');
  assert.ok(s.levelData.torches.length < torches, 'no flame left hanging in mid-air');
  const br = events(s, 'wallBreak')[0];
  assert.deepEqual([br.tx, br.ty, br.by, br.secret], [wx, wy, 'pick', false]);
  assert.equal(events(s, 'dig')[0].ok, true);
  // …and the body can now walk through where the wall was.
  const before = Math.hypot(s.player.x - (wx + 0.5), s.player.y - (wy + 0.5));
  tick(s, 40, [], { moveY: 1 });
  assert.ok(Math.hypot(s.player.x - (wx + 0.5), s.player.y - (wy + 0.5)) < before - 0.3, 'walked into the gap');

  // Held picks are capped.
  s.run.picks = DEEP.MAX_PICKS;
  const spare = { id: 9999, kind: 'pick', x: s.player.x, y: s.player.y, taken: false };
  s.levelData.items.push(spare);
  reducer(s, { type: 'tick', dt: 0, input: null }); // no-op tick: the grid is per level, so take it directly below
  assert.equal(s.run.picks, DEEP.MAX_PICKS);
});

test('pickaxe: refuses with a reason — none held, nothing in reach, the outer wall', () => {
  const s = run('combat', 2);
  clearFloor(s);
  faceInteriorWall(s);
  tick(s, 1, ['dig']);
  assert.deepEqual([events(s, 'dig')[0].ok, events(s, 'dig')[0].why], [false, 'empty']);

  s.run.picks = 2;
  const c = corridor(s, 4);
  place(s, c.x + 0.5, c.y + 0.5, Math.atan2(DIR_DY[c.d], DIR_DX[c.d]));
  tick(s, 1, ['dig']);
  assert.deepEqual([events(s, 'dig')[0].ok, events(s, 'dig')[0].why], [false, 'reach']);
  assert.equal(s.run.picks, 2, 'a refusal spends nothing');

  // The outer ring: stand on a floor tile in column 1 and face west.
  const { tiles, width, height } = s.levelData.maze;
  let edge = false;
  for (let y = 1; y < height - 1 && !edge; y++) {
    if (tiles[y * width + 1] !== TILE.FLOOR) continue;
    place(s, 1.5, y + 0.5, Math.PI);
    edge = true;
  }
  assert.ok(edge);
  tick(s, 1, ['dig']);
  assert.deepEqual([events(s, 'dig')[0].ok, events(s, 'dig')[0].why], [false, 'edge']);
  assert.equal(s.run.picks, 2);
  assert.equal(tiles[Math.floor(s.player.y) * width], TILE.WALL, 'the border stands');
  assert.deepEqual(s.breaks, []);
});

// ─── Secret chambers ─────────────────────────────────────────────────────────────────────────

/** Stand outside a seal, facing it. @param {any} s @returns {number} the seal's tile index */
function faceSeal(s) {
  const maze = s.levelData.maze;
  const rooms = new Set(s.levelData.deep.rooms);
  const seal = s.levelData.deep.seals[0];
  assert.ok(seal !== undefined, 'the level has a chamber');
  const sx = seal % maze.width;
  const sy = (seal - sx) / maze.width;
  for (let d = 0; d < 4; d++) {
    const ox = sx + DIR_DX[d];
    const oy = sy + DIR_DY[d];
    const oi = oy * maze.width + ox;
    if (maze.tiles[oi] !== TILE.FLOOR || rooms.has(oi)) continue;
    place(s, ox + 0.5, oy + 0.5, Math.atan2(-DIR_DY[d], -DIR_DX[d]));
    return seal;
  }
  throw new Error('no way to stand outside the seal');
}

/** One full swing. @param {any} s @returns {string[]} every event type seen */
function swing(s) {
  /** @type {string[]} */
  const seen = [];
  const S = COMBAT.SWING;
  const steps = Math.ceil((S.WIND_UP + S.STRIKE + S.RECOVER) * 60) + 4;
  for (let i = 0; i < steps; i++) {
    tick(s, 1, i === 0 ? ['attack'] : []);
    for (const e of s.events) seen.push(e.type);
  }
  return seen;
}

test('secret chamber: the sword cracks the seal, then breaks it — and the find pays', () => {
  const s = run('combat', 1);
  clearFloor(s);
  const seal = faceSeal(s);
  const tiles = s.levelData.maze.tiles;
  assert.equal(tiles[seal], TILE.CRACKED);
  const first = swing(s);
  assert.equal(tiles[seal], TILE.CRUMBLING, 'one blow: visibly worse, still standing');
  assert.ok(first.includes('wallHit') && !first.includes('wallBreak'));
  const score = s.run.score;
  const second = swing(s);
  assert.equal(tiles[seal], TILE.FLOOR, 'two blows: through');
  assert.ok(second.includes('wallBreak'));
  assert.equal(s.run.score, score + DEEP.SECRET_SCORE * s.level);
  assert.deepEqual(s.breaks, [seal]);
  // An ordinary wall shrugs the sword off: no event, no state.
  faceInteriorWall(s);
  const third = swing(s);
  assert.ok(!third.includes('wallHit') && !third.includes('wallBreak'));
});

// ─── Spiked walls ────────────────────────────────────────────────────────────────────────────

/** Stand two tiles back from a spiked wall down a straight run, facing it. @param {any} s */
function faceSpikes(s) {
  const { tiles, width } = s.levelData.maze;
  for (const spike of s.levelData.deep.spikes) {
    const sx = spike % width;
    const sy = (spike - sx) / width;
    for (let d = 0; d < 4; d++) {
      const a = (sy + DIR_DY[d]) * width + sx + DIR_DX[d];
      const b = (sy + DIR_DY[d] * 2) * width + sx + DIR_DX[d] * 2;
      if (tiles[a] !== TILE.FLOOR || tiles[b] !== TILE.FLOOR) continue;
      place(s, sx + 0.5 + DIR_DX[d] * 2, sy + 0.5 + DIR_DY[d] * 2, Math.atan2(-DIR_DY[d], -DIR_DX[d]));
      return true;
    }
  }
  return false;
}

test('spikes: running into them wounds, and STAYING in them keeps wounding at a cadence', () => {
  // The inverse of what this test asserted when the spikes first landed, and deliberately. The
  // promise then was "one wound per impact, however long you hold the key" — and that made a
  // spiked wall cost 8 hp, less than one flask heals, for standing in it indefinitely. A measured
  // descent of 168 floors took ZERO spike hits. The promise moved (§4.13), so the assertion moved
  // with it instead of being deleted.
  const s = run('combat', 2);
  clearFloor(s);
  assert.ok(faceSpikes(s), 'found a spiked wall at the end of a run-up');
  const hp = s.run.hp;
  s.run.hpMax = 10000; // enough bar to measure a cadence against
  s.run.hp = 10000;
  /** @type {any[]} */
  const hits = [];
  const seconds = 4;
  for (let i = 0; i < 60 * seconds; i++) {
    tick(s, 1, [], { moveY: 1 });
    hits.push(...events(s, 'playerHit'));
  }
  for (const h of hits) {
    assert.equal(h.kind, 'spikes');
    assert.equal(h.damage, DEEP.SPIKE_DAMAGE);
  }
  // One on impact plus one per `SPIKE_TICK_S` held against them — and the i-frames (0.55 s) mean
  // the cadence cannot run faster than the wall says.
  const want = Math.floor(seconds / DEEP.SPIKE_TICK_S);
  assert.ok(hits.length >= want - 1 && hits.length <= want + 2, `${hits.length} wounds over ${seconds}s at a ${DEEP.SPIKE_TICK_S}s cadence`);
  assert.equal(s.run.hp, 10000 - hits.length * DEEP.SPIKE_DAMAGE);
  assert.ok(DEEP.SPIKE_DAMAGE > COMBAT.HEAL_PER_OIL, 'a spiked wall costs more than a flask mends, or it is not a hazard');
  assert.ok(hp > 0);
});

test('spikes: creeping up to them is safe — it is the speed the wall absorbs that wounds', () => {
  const s = run('combat', 2);
  clearFloor(s);
  assert.ok(faceSpikes(s));
  const hp = s.run.hp;
  for (let i = 0; i < 900; i++) tick(s, 1, [], { moveY: 0.2 });
  assert.equal(s.run.hp, hp, `crept in at ${(0.2 * 3.2).toFixed(2)} tiles/s, under SPIKE_MIN_SPEED ${DEEP.SPIKE_MIN_SPEED}`);
});

// ─── The findings a critic measured, kept measured ───────────────────────────────────────────

test('gorger: every floor that has one OPENS with it hunched over a body', () => {
  // The creature's headline behaviour used to be something almost nobody saw: a Gorger seeks with
  // wall sliding and `src/state/combat.js` forbids pathfinding, so it can close on prey down its
  // own corridor and essentially never across a labyrinth. Measured over 96 walked floors, live
  // predation fired on 3% of them. The tableau is therefore composed at level build, and THAT is
  // what this gate holds: a player who finds the Gorger finds it eating.
  let floors = 0;
  let staged = 0;
  for (const lv of [3, 5, 8, 12]) {
    for (let seed = 1; seed <= 6; seed++) {
      const s = run('combat', lv, seed * 7919);
      const want = deepSpawns(lv);
      if (want.gorgers === 0 || want.carrion === 0) continue;
      floors++;
      const g = s.enemies.find((/** @type {any} */ e) => e.kind === 'gorger' && e.st === ST_FEED);
      if (!g) continue;
      const body = s.enemies.find((/** @type {any} */ e) => e.st === ST_DEAD && Math.hypot(e.x - g.x, e.y - g.y) < 1.6);
      if (body) staged++;
    }
  }
  assert.ok(floors >= 20, `the sample is real (${floors} floors)`);
  assert.equal(staged, floors, 'every floor with a Gorger and carrion opens with the scene composed');
});

test('gorger: a hunt that gets nowhere is given up, and the hunter goes back to noticing people', () => {
  const s = run('combat', 3);
  clearFloor(s);
  // A straight run the player can stand down, so the wake test is about hearing and not about
  // whether a sight line happens to exist.
  const c = corridor(s, 9);
  const g = summon(s, 0, 'gorger', c.x + 0.5, c.y + 0.5);
  // Prey it can never reach: parked inside the rock in the maze's sealed corner.
  const prey = summon(s, 1, 'crawler', 0.5, 0.5);
  prey.px = prey.x;
  prey.py = prey.y;
  g.prey = 1;
  g.lkx = Math.hypot(prey.x - g.x, prey.y - g.y);
  // Nine tiles down the corridor: inside the ordinary 16-tile wake radius, far outside the 5-tile
  // radius a BUSY one uses — so this distance is exactly the difference the fix is about.
  const px = c.x + 0.5 + DIR_DX[c.d] * 9;
  const py = c.y + 0.5 + DIR_DY[c.d] * 9;
  place(s, px, py, Math.atan2(-DIR_DY[c.d], -DIR_DX[c.d]));
  tick(s, 30);
  assert.equal(g.awake, false, 'while it is hunting it does not notice a player nine tiles off');
  tick(s, Math.ceil((DEEP.PREY_GIVE_UP + 0.5) * 60));
  assert.equal(g.prey, -1, 'the lock expired');
  // …and with the lock gone it is an ordinary creature again, and hears them.
  place(s, px, py, Math.atan2(-DIR_DY[c.d], -DIR_DX[c.d]));
  tick(s, 6);
  assert.equal(g.awake, true, 'a Gorger that gave up hunting is not deaf any more');
});

test('thief: the torch is gone for long enough to be a state you play in', () => {
  // It was 1.9 s at 44 hp and 2.8 tiles/s — two swings and a tile. These are the two numbers that
  // made it a flicker, so these are the two the gate holds.
  const stats = /** @type {any} */ (enemyStats('thief'));
  const swings = Math.ceil(stats.hp / COMBAT.SWING.DAMAGE);
  assert.ok(swings >= 4, `a carrier takes ${swings} clean swings, so a counter-swing starts a chase`);
  assert.ok(stats.fleeSpeed < 3.2, 'and it is still slower than the player, so the chase is winnable');
  assert.ok(stats.fleeSpeed > 2.9, 'but not so slow the gap closes in a tile');

  const s = run('combat', 2);
  const th = stageTheft(s);
  // Chase it down, swinging: it must take real time even with a perfect player.
  let seconds = 0;
  for (let i = 0; i < 60 * 30 && s.run.torchStolen; i++) {
    const p = s.player;
    p.angle = Math.atan2(th.y - p.y, th.x - p.x);
    tick(s, 1, [], { moveY: 1 });
    seconds = (i + 1) / 60;
  }
  assert.ok(seconds > 2.5, `the dark lasted ${seconds.toFixed(1)} s against a player who reacted instantly`);
});

test('pickaxe: one a floor, from a chamber — never a pile on the ground', () => {
  for (const lv of [2, 5, 8, 12]) {
    for (let seed = 1; seed <= 6; seed++) {
      const level = deepLevel(lv, seed * 7919);
      const picks = level.items.filter((/** @type {any} */ it) => it.kind === 'pick');
      assert.ok(picks.length <= 1, `level ${lv} seed ${seed}: ${picks.length} pickaxes`);
      // …and the one there is must be behind a seal, which is what makes it a reward.
      const rooms = new Set(/** @type {any} */ (level).deep.rooms);
      for (const p of picks) {
        assert.ok(rooms.has(Math.floor(p.y) * level.maze.width + Math.floor(p.x)), 'a pickaxe is only ever in a chamber');
      }
    }
  }
});

test('breaks: a wall the floor cannot remember breaking does not break', () => {
  const s = run('combat', 2);
  clearFloor(s);
  s.run.picks = 999;
  const { tiles, width, height } = s.levelData.maze;
  // Fill the ledger by hand, then try to dig for real.
  for (let i = 0; i < DEEP.MAX_BREAKS; i++) s.breaks.push(1);
  const { wx, wy } = faceInteriorWall(s);
  tick(s, 1, ['dig']);
  assert.equal(tiles[wy * width + wx], TILE.WALL, 'the wall stands');
  assert.equal(s.breaks.length, DEEP.MAX_BREAKS, 'and the ledger did not grow');
  assert.deepEqual(events(s, 'dig')[0].why, 'full');
  assert.equal(s.run.picks, 999, 'a refusal spends nothing');
  assert.ok(height > 0);
});

// ─── Saved runs ──────────────────────────────────────────────────────────────────────────────

test('save: broken walls, pickaxes and remains all come back, and the fingerprint still matches', () => {
  const seed = 31337;
  const s = run('combat', 2, seed);
  // A body…
  const victim = s.enemies.find((/** @type {any} */ e) => e.st !== ST_DEAD);
  victim.st = ST_DEAD;
  victim.hp = 0;
  victim.t = 99;
  // …a broken wall, with the player standing in the gap…
  s.run.picks = 2;
  const { wx, wy } = faceInteriorWall(s);
  tick(s, 1, ['dig']);
  assert.equal(s.breaks.length, 1);
  place(s, wx + 0.5, wy + 0.5);
  // …and a cracked seal struck once, which must NOT poison the fingerprint either.
  const seal0 = s.levelData.deep.seals[0];
  s.levelData.maze.tiles[seal0] = TILE.CRUMBLING;

  const save = sanitizeRunSave(JSON.parse(JSON.stringify(snapshotMidLevel(s))));
  assert.ok(save && save.mid, 'the save survives sanitising');
  assert.deepEqual(save.mid.breaks, s.breaks);
  assert.equal(save.totals.picks, 1);

  const t = /** @type {any} */ (createInitialState());
  reducer(t, { type: 'continueRun', save });
  assert.equal(t.mode, 'combat');
  assert.equal(t.run.picks, 1, 'carried pickaxes travel with the run');
  reducer(t, { type: 'levelReady', data: deepLevel(2, seed) });
  assert.equal(t.phase, 'playing');
  const w = t.levelData.maze.width;
  assert.deepEqual(t.breaks, [wy * w + wx], 'the wall is still down');
  assert.equal(t.levelData.maze.tiles[wy * w + wx], TILE.FLOOR);
  assert.ok(Math.abs(t.player.x - (wx + 0.5)) < 1e-9 && Math.abs(t.player.y - (wy + 0.5)) < 1e-9, 'standing in the gap, not restarted');
  const body = t.enemies[victim.id];
  assert.equal(body.st, ST_DEAD, 'the remains are where they were left');
  assert.ok(Math.abs(body.x - victim.x) < 0.02 && Math.abs(body.y - victim.y) < 0.02);
  assert.equal(t.enemies.filter((/** @type {any} */ e) => e.st !== ST_DEAD).length, s.enemies.filter((/** @type {any} */ e) => e.st !== ST_DEAD).length);
  assert.equal(t.run.torchStolen, false);

  // A REJECTED save must leave the level exactly as the generator built it. The first version
  // restored the breaks and only then tested the pose, so a save naming a border tile left real
  // holes in a floor it had just refused — and the caller's message says "starting it fresh".
  {
    const fresh = /** @type {any} */ (createInitialState());
    reducer(fresh, { type: 'newGame', seed, mode: 'combat' });
    fresh.level = 2;
    reducer(fresh, { type: 'levelReady', data: deepLevel(2, seed) });
    const before = Array.from(fresh.levelData.maze.tiles);
    const bad = JSON.parse(JSON.stringify(snapshotMidLevel(s)));
    bad.mid.breaks = [0, 1, 2, wy * w + wx]; // the border, plus one real break
    bad.mid.x = 0.5; // …and a pose on the border, so the whole thing must be refused
    bad.mid.y = 0.5;
    const cleaned = sanitizeRunSave(bad);
    assert.ok(cleaned && cleaned.mid, 'the save survives sanitising: the damage is applyMid\'s to refuse');
    assert.equal(applyMid(fresh, cleaned.mid), false, 'and it is refused');
    assert.deepEqual(Array.from(fresh.levelData.maze.tiles), before, 'nothing was touched');
    assert.deepEqual(fresh.breaks, [], 'and no break was recorded');
  }

  // A tampered save cannot mint pickaxes or open the outer wall.
  const forged = JSON.parse(JSON.stringify(snapshotMidLevel(s)));
  forged.totals.picks = 9999;
  forged.mid.breaks = [0, 1, 2];
  const clean = sanitizeRunSave(forged);
  assert.ok(clean && clean.totals.picks <= DEEP.MAX_PICKS);
  const u = /** @type {any} */ (createInitialState());
  reducer(u, { type: 'continueRun', save: clean });
  reducer(u, { type: 'levelReady', data: deepLevel(2, seed) });
  for (const i of [0, 1, 2]) assert.notEqual(u.levelData.maze.tiles[i], TILE.FLOOR, 'the border is never opened');
});

test('ARCHITECTURE.md §4.13 quotes the deep.js signatures this module actually exports', () => {
  // The drift this catches was real and lived through two waves: §4.13 described
  // `castWall(state, reach, out)` and `spikedContact(state, blocked)` long after the code took
  // `(state, reach, maxCells)` and `(state, blocked, sx, sy)`, and it omitted `breakWall`'s
  // `silent` — the parameter that stops a continued run re-scoring every chamber it already
  // opened. Nothing read those signatures, so nothing failed. `balance.test.mjs` greps the same
  // contract for FUEL values; this is the §4.13 half of that job.
  //
  // Both sides are DERIVED (CLAUDE.md, contract-derived-gates): the parameter lists come out of
  // deep.js's own `export function` headers and out of the contract's own backticked call forms,
  // so a function added to the module is covered the day it is documented. A doc parameter may
  // carry a trailing `?` to mark it optional; that is spelling, not arity.
  const src = readFileSync(new URL('./deep.js', import.meta.url), 'utf8');
  const doc = readFileSync(new URL('../../ARCHITECTURE.md', import.meta.url), 'utf8');

  /** @type {Map<string, string>} name -> the implementation's parameter list */
  const impl = new Map();
  for (const m of src.matchAll(/^export function (\w+)\(([^)]*)\)/gm)) impl.set(m[1], m[2].trim());
  assert.ok(impl.size >= 5, `deep.js should export several functions, found ${impl.size}`);

  let checked = 0;
  for (const [name, params] of impl) {
    // Every backticked `name(...)` the contract writes. A name the contract never spells out is
    // not a failure here — §4.13 is prose, not a header file — but every one it DOES spell out
    // has to match, and it may not spell the same name two incompatible ways.
    //
    // The capture excludes a backtick and a newline, not merely a `)`. §4.13 writes the bare token
    // digWall( inline in a sentence, and a looser class ran twelve lines downfield to the next `)`
    // and reported a paragraph of prose as a parameter list — the gate went red on a CLEAN
    // contract for a reason that had nothing to do with signatures, which is the failure
    // CLAUDE.md's gate-reads-the-subject names: a measurement over a region returns a number
    // whatever is in the region. A call form lives inside one code span on one line, so that is
    // exactly what the pattern may span.
    const quoted = [...doc.matchAll(new RegExp('`' + name + '\\(([^)`\\n]*)\\)`', 'g'))].map((m) => m[1].trim());
    for (const q of quoted) {
      const want = params === '' ? [] : params.split(',').map((p) => p.trim());
      const got = q === '' ? [] : q.split(',').map((p) => p.trim().replace(/\?$/, ''));
      assert.deepEqual(got, want, `ARCHITECTURE.md §4.13 says ${name}(${q}) but deep.js takes (${params})`);
      checked += 1;
    }
  }
  // A floor, not an equality: an extraction that silently matches nothing must fail rather than
  // pass vacuously, and the count is free to grow as §4.13 documents more of the module.
  assert.ok(checked >= 4, `expected §4.13 to quote at least 4 deep.js signatures, matched ${checked}`);
});
