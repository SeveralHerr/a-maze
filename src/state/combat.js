// @ts-check
/**
 * @file New Descent's combat simulation (ARCHITECTURE.md §4.11) — the two enemies, the player's
 * sword, and the health that connects them.
 *
 * Everything here **mutates the store-owned `GameState` in place** and is called from
 * `sim.js`'s playing step. It is pure and Node-testable, exactly like `autopilot.js`: it imports
 * `core/math`, `core/rng`, `maze/constants` and `balance`, and it touches no DOM.
 *
 * ## Classic Descent cannot reach this file's work
 * `state.enemies` is an empty array outside New Descent, and the per-step entry point is gated by
 * the CALLER: `sim.js` tests the mode before it calls `stepCombat`, so a classic step does not even
 * make the call. That is not fastidiousness — a call into a big function passes `dt` by the tagged
 * convention, which boxes it, and `perf.test.mjs` measured 8 B/tick of garbage on a classic step
 * from a version that called through and returned on its first line. The level-lifecycle entry
 * points (`spawnEnemies`, `resetRunCombat`, `healOnOil`) take no float and guard themselves.
 *
 * ## Cost per step is O(awake enemies), and the population is capped
 * `COMBAT.MAX_ENEMIES` (40) is a constant independent of the maze, so nothing here scales with the
 * level — the §6 invariant holds by construction rather than by care:
 * - a **sleeping** enemy costs one squared-distance compare and nothing else;
 * - an **awake** enemy costs one `hasLineOfSight` DDA (bounded by `WORLD.LOS_MAX_CELLS`) and one
 *   `moveCircle` (bounded by `PLAYER.MAX_SUBSTEPS`);
 * - separation runs over **awake enemies only** — typically two or three, never more than 40, so the
 *   pair loop is bounded by a constant and not by the population of the floor;
 * - the pool is allocated once per run and re-seeded per level, so a descent allocates no enemies
 *   after the first floor that needs that many.
 *
 * ## Why the enemies do not pathfind
 * A BFS per enemy per replan would be O(tiles) × O(enemies), which §6 forbids outright. An awake
 * enemy instead **seeks with wall sliding**: it steers at the player (or, having lost sight, at the
 * last place it saw them) and its move goes through the same `moveCircle` solver the player uses, so
 * a corridor wall turns it down the corridor. That is a dumber hunter than a pathfinder and
 * deliberately so — in a corridor maze the corridor *is* the path, and a monster that solves the
 * labyrinth to reach you is not a monster a torch-lit corridor game wants.
 */

import { TILE, DIR_DX, DIR_DY } from '../maze/constants.js';
import { TAU, clamp01 } from '../core/math.js';
import { createRng } from '../core/rng.js';
import { COMBAT, DEEP, PLAYER, combatParams, deepSpawns, enemyStats } from './balance.js';
import { strikeWall } from './deep.js';
import { carrierSpooked, huntPrey, returnTorch, startFlee, stealTorch, stepFlee, updateDread } from './foes.js';
import {
  ST_IDLE,
  ST_CHASE,
  ST_WIND,
  ST_STRIKE,
  ST_RECOVER,
  ST_STAGGER,
  ST_DEAD,
  ST_FLEE,
  ST_FEED,
  faceToward,
  installPrimitives,
  moveEnemy,
  seesPoint,
} from './combat-prims.js';

export { installPrimitives };

/** @typedef {import('../core/types.js').Enemy} Enemy */
/** @typedef {import('../core/types.js').EnemyKind} EnemyKind */
/** @typedef {import('../core/types.js').EnemyState} EnemyState */
/** @typedef {import('./sim.js').SimState} SimState */

// ─── Enemy states (the `Enemy.st` values of §3) ──────────────────────────────────────────────

export { ST_IDLE, ST_CHASE, ST_WIND, ST_STRIKE, ST_RECOVER, ST_STAGGER, ST_DEAD, ST_FLEE, ST_FEED };

// ─── Sword states (the `GameState.attack.st` values of §3) ───────────────────────────────────

export const SW_IDLE = 0;
export const SW_WIND = 1;
export const SW_STRIKE = 2;
export const SW_RECOVER = 3;

/**
 * Enemy kinds, in the order a spawn table indexes them. `runsave.js` stores this index, so the
 * order is part of the save format — append, never reorder.
 * @type {ReadonlyArray<EnemyKind>}
 */
export const ENEMY_KINDS = Object.freeze(/** @type {EnemyKind[]} */ (['crawler', 'wraith', 'gorger', 'thief']));

/**
 * How often a spawn is a wraith, by depth. None at all on level 1 — the first floor teaches the
 * sword against the fast, cheap thing before it introduces the one that out-reaches it.
 * @param {number} level
 * @returns {number} 0..1
 */
function wraithChance(level) {
  if (level <= 1) return 0;
  if (level === 2) return 0.18;
  const t = clamp01((level - 2) / 10);
  return 0.18 + t * 0.27;
}

// ─── Module scratch (reused; never escapes a synchronous call) ───────────────────────────────

/**
 * This step's `dt`, handed over through a typed-array slot rather than as a call argument.
 *
 * Same rule as `sim.js`'s `stepDt`, and for the same measured reason: a non-integer passed to a
 * function the compiler declines to inline is boxed into a fresh HeapNumber on every call, and
 * `stepCombat` is far too big to inline. `perf.test.mjs` caught exactly that — 8 B/tick on a
 * **Classic Descent** step, from a call that then immediately returned.
 * @type {Float64Array}
 */
export const combatDt = new Float64Array(1);

/** Indices of the awake enemies this step, for the separation pass. */
const _awake = new Int32Array(COMBAT.MAX_ENEMIES);

// ─── Pool ────────────────────────────────────────────────────────────────────────────────────

/**
 * A blank pooled enemy. Every field is present from the start so the object's shape never changes,
 * which keeps the per-step property access monomorphic.
 * @param {number} id
 * @returns {Enemy}
 */
function createEnemy(id) {
  return {
    id,
    kind: 'crawler',
    x: 0,
    y: 0,
    px: 0,
    py: 0,
    angle: 0,
    hp: 0,
    hpMax: 0,
    st: /** @type {EnemyState} */ (ST_DEAD),
    t: 0,
    cool: 0,
    anim: 0,
    lkx: 0,
    lky: 0,
    hunt: 0,
    hurt: 0,
    damage: 0,
    awake: false,
    // Seconds before this one can be staggered again (see `COMBAT.STAGGER_IMMUNE`).
    poise: 0,
    // Knockback velocity from the last blow, tiles/second, decaying over `KNOCKBACK_TIME`.
    kx: 0,
    ky: 0,
    kt: 0,
    // The Deep wave (§4.13): the pool slot a Gorger is hunting, whether this Pilferer holds the
    // torch, and the tile a fleeing one just left (so it never doubles back unless cornered).
    prey: -1,
    carry: false,
    back: -1,
    // Whether the open swing has already landed, for a creature whose blow resolves across its
    // whole strike window rather than on one frame (a lunger, §4.13).
    struck: false,
  };
}

/**
 * Grow `state.enemies` to exactly `n` pooled enemies, reusing the objects already there.
 *
 * The array's length changes **only here** — that is, only on a level install — so no step ever
 * mutates it and the renderer's per-frame walk sees a stable shape. Slots past a shrink are dropped
 * rather than kept: a 40-enemy floor followed by a 3-enemy one should not leave 37 dead bodies for
 * every consumer to skip.
 * @param {SimState} state
 * @param {number} n
 * @returns {Enemy[]}
 */
function ensureEnemies(state, n) {
  let list = /** @type {Enemy[]} */ (/** @type {any} */ (state).enemies);
  if (!Array.isArray(list)) {
    list = [];
    /** @type {any} */ (state).enemies = list;
  }
  while (list.length < n) list.push(createEnemy(list.length));
  if (list.length > n) list.length = n;
  for (let i = 0; i < list.length; i++) list[i].id = i;
  return list;
}

// ─── Spawning ────────────────────────────────────────────────────────────────────────────────

/**
 * Populate the installed level with enemies (ARCHITECTURE.md §4.11).
 *
 * Called from the `levelReady` reducer, once per level, never per step. Deterministic: the stream is
 * forked from the run seed and the level, so a replayed run meets the same monsters in the same
 * places — and, because it is its own fork, adding a draw here can never reshuffle the maze, the
 * items or the boon offer (§4.1 `rng.fork`).
 *
 * Placement is **rejection sampling over random tiles**, capped at `TRIES_PER_ENEMY` attempts each:
 * O(count) with a constant bound, never a scan of the tile grid. A tile is accepted when it is
 * floor, far enough from the maze start that a floor cannot open in an ambush
 * (`COMBAT.SPAWN_CLEAR_TILES`), and not on the exit.
 * @param {SimState} state must have `levelData` installed
 * @returns {void}
 */
export function spawnEnemies(state) {
  if (state.mode !== 'combat') {
    ensureEnemies(state, 0);
    return;
  }
  const level = state.levelData;
  if (level === null) {
    ensureEnemies(state, 0);
    return;
  }
  const maze = level.maze;
  const w = maze.width;
  const h = maze.height;
  const tiles = maze.tiles;
  const params = combatParams(state.level);
  const list = ensureEnemies(state, params.count);
  if (list.length === 0) return;

  const rng = createRng(state.seed >>> 0).fork('foes' + state.level);
  const sx = Math.floor(maze.start.x) + 0.5;
  const sy = Math.floor(maze.start.y) + 0.5;
  const clear2 = COMBAT.SPAWN_CLEAR_TILES * COMBAT.SPAWN_CLEAR_TILES;
  const ex = Math.floor(maze.exit.x);
  const ey = Math.floor(maze.exit.y);
  const pWraith = wraithChance(state.level);
  const TRIES_PER_ENEMY = 48;
  // The Deep wave (§4.13). The special kinds and the carrion take the LAST slots of the floor's
  // ordinary count: carved out of it rather than added, so `MAX_ENEMIES` still bounds everything —
  // and last, so the ordinary slots before them draw exactly the stream they always drew.
  const special = deepSpawns(state.level);
  const carrionFrom = list.length - special.carrion;
  const thiefFrom = carrionFrom - special.thieves;
  const gorgerFrom = thiefFrom - special.gorgers;
  // Nothing spawns inside a sealed chamber: a monster walled in with the loot can never reach the
  // player, and a Gorger or a Pilferer in there is a creature the floor simply does not have.
  const rooms = level.deep && Array.isArray(level.deep.rooms) ? level.deep.rooms : null;

  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const carrion = i >= carrionFrom;
    /** @type {EnemyKind} */
    let kind;
    if (i >= gorgerFrom && i < thiefFrom) kind = 'gorger';
    else if (i >= thiefFrom && i < carrionFrom) kind = 'thief';
    else kind = rng.chance(pWraith) ? 'wraith' : 'crawler';
    const stats = enemyStats(kind);
    let tx = -1;
    let ty = -1;
    for (let k = 0; k < TRIES_PER_ENEMY; k++) {
      // Odd coordinates are the cell centres of a thick-wall maze, so this lands on corridor tiles
      // far more often than a uniform draw would (§6 "thick-wall tile mazes").
      const cx = 1 + 2 * rng.int(Math.max(1, (w - 1) >> 1));
      const cy = 1 + 2 * rng.int(Math.max(1, (h - 1) >> 1));
      if (cx <= 0 || cy <= 0 || cx >= w || cy >= h) continue;
      if (tiles[cy * w + cx] !== TILE.FLOOR) continue;
      if (cx === ex && cy === ey) continue;
      const ddx = cx + 0.5 - sx;
      const ddy = cy + 0.5 - sy;
      if (ddx * ddx + ddy * ddy < clear2) continue;
      if (rooms !== null && rooms.includes(cy * w + cx)) continue;
      tx = cx;
      ty = cy;
      break;
    }
    if (tx < 0) {
      // A maze with nowhere legal to stand (a tiny fixture) simply gets fewer monsters.
      e.st = /** @type {EnemyState} */ (ST_DEAD);
      e.hp = 0;
      e.t = COMBAT.CORPSE_SECONDS;
      e.awake = false;
      continue;
    }
    e.kind = kind;
    e.x = tx + 0.5;
    e.y = ty + 0.5;
    e.px = e.x;
    e.py = e.y;
    e.angle = rng.next() * TAU - Math.PI;
    e.hpMax = Math.max(1, Math.round(stats.hp * params.hpMult));
    e.hp = e.hpMax;
    e.damage = Math.max(1, Math.round(stats.damage * params.damageMult));
    e.st = /** @type {EnemyState} */ (ST_IDLE);
    e.t = 0;
    e.cool = 0;
    e.anim = rng.next() * TAU;
    e.lkx = e.x;
    e.lky = e.y;
    e.hunt = 0;
    e.hurt = 0;
    e.poise = 0;
    e.kx = 0;
    e.ky = 0;
    e.kt = 0;
    e.awake = false;
    e.prey = -1;
    e.carry = false;
    e.back = -1;
    if (carrion) {
      // A body the player did not make (§4.13): already dead, already settled.
      e.hp = 0;
      e.st = /** @type {EnemyState} */ (ST_DEAD);
      e.t = COMBAT.CORPSE_SECONDS;
    }
  }
  stageFeeder(list, maze, w);
}

/**
 * How many floor tiles run straight away from (tx, ty) in its most open direction, capped.
 *
 * The cap keeps this O(1): nothing cares whether an approach is nine tiles or ninety, only whether
 * it is long enough to see down.
 * @param {import('../core/types.js').Maze} maze
 * @param {number} w tile columns
 * @param {number} tx @param {number} ty
 * @returns {number}
 */
function longestRun(maze, w, tx, ty) {
  const MAX = 9;
  let best = 0;
  for (let d = 0; d < 4; d++) {
    let n = 0;
    while (n < MAX && maze.tiles[(ty + DIR_DY[d] * (n + 1)) * w + tx + DIR_DX[d] * (n + 1)] === TILE.FLOOR) n++;
    if (n > best) best = n;
  }
  return best;
}

/**
 * Put one Gorger over one body, at level build, so the player can actually come across the scene.
 *
 * **Why this is staged rather than simulated.** A Gorger hunts by seeking with wall sliding — §4.11
 * forbids pathfinding outright, and rightly — so it can close on prey a few tiles away down the
 * same corridor and essentially never on prey across a labyrinth. Measured over 96 walked floors,
 * live hunting produced a predation on 3 % of them at `PREY_TILES` 6, and 7 % at 16 with the sight
 * test dropped: the creature's whole reason for existing was something almost nobody would see.
 *
 * Raising the radius further would not fix it, because the binding constraint is the WALK, not the
 * noticing. So the floor opens with the tableau already composed: a body, and the thing that made
 * it hunched over it. The player still has to find it — and because `huntPrey` only runs inside
 * `DEEP.ACTIVE_TILES`, the feed timer does not start until they are near, so the scene is still
 * there whenever they arrive. Live hunting stays exactly as it was and remains the bonus.
 *
 * Deterministic (it reads the pool the seeded loop above just filled, and picks the first of each),
 * O(pool) once per level, and a no-op on a floor with no Gorger or no carrion.
 * @param {Enemy[]} list
 * @param {import('../core/types.js').Maze} maze
 * @param {number} w tile columns
 * @returns {void}
 */
function stageFeeder(list, maze, w) {
  /** @type {Enemy|null} */
  let gorger = null;
  /** @type {Enemy|null} */
  let body = null;
  // The Gorger with the longest straight approach, not simply the first. A scene composed in a
  // four-tile pocket cannot be witnessed at all: the player has to come within four tiles to have
  // a sight line, and a busy Gorger looks up at `BUSY_WAKE_TILES` (5) — so they only ever meet one
  // that has already noticed them, which is the ordinary encounter and not this feature. Found by
  // `tools/shot-deep.mjs`, whose staged-tableau shot could not be taken.
  let bestRun = -1;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.st === ST_DEAD && e.hp === 0) {
      if (body === null) body = e;
      continue;
    }
    if (e.kind !== 'gorger') continue;
    const run = longestRun(maze, w, Math.floor(e.x), Math.floor(e.y));
    if (run > bestRun) {
      bestRun = run;
      gorger = e;
    }
  }
  if (gorger === null || body === null) return;
  // A floor tile beside the Gorger for the body to lie on; if it is walled in on all four sides
  // (it cannot be — it spawned on floor) the scene is simply not staged.
  const gx = Math.floor(gorger.x);
  const gy = Math.floor(gorger.y);
  for (let d = 0; d < 4; d++) {
    const bx = gx + DIR_DX[d];
    const by = gy + DIR_DY[d];
    if (maze.tiles[by * w + bx] !== TILE.FLOOR) continue;
    body.x = bx + 0.5;
    body.y = by + 0.5;
    body.px = body.x;
    body.py = body.y;
    gorger.st = /** @type {EnemyState} */ (ST_FEED);
    // A long meal, counted from a negative start so the ordinary `t >= FEED_SECONDS` test still
    // ends it: the scene has to survive the walk over to it (see `DEEP.STAGED_FEED_SECONDS`).
    gorger.t = DEEP.FEED_SECONDS - DEEP.STAGED_FEED_SECONDS;
    gorger.angle = Math.atan2(body.y - gorger.y, body.x - gorger.x);
    return;
  }
}

// ─── The player's sword ──────────────────────────────────────────────────────────────────────

/**
 * Open a swing, if the sword is idle.
 *
 * Called from the playing step when the `attack` action was pressed. Returns false (and does
 * nothing) mid-swing, so holding the button does not queue attacks — the recovery window is the
 * rhythm the fight is built on.
 * @param {SimState} state
 * @returns {boolean} true when a swing actually started
 */
export function startAttack(state) {
  const atk = state.attack;
  if (!atk) return false;
  if (atk.st !== SW_IDLE) {
    // Busy. Remember the press instead of dropping it: a press during the recovery window is the
    // player asking for the next swing at the first legal moment, and swallowing it is what makes a
    // weapon feel like it is ignoring the button. Only the recovery buffers — buffering during the
    // wind-up or the strike would queue a swing the player has not seen the result of yet.
    if (atk.st === SW_RECOVER) atk.buffer = COMBAT.ATTACK_BUFFER;
    return false;
  }
  atk.st = SW_WIND;
  atk.t = 0;
  atk.hits = 0;
  atk.buffer = 0;
  return true;
}

/**
 * Advance the sword and resolve its strike window.
 *
 * The window resolves **once** (`hits` is set the moment it runs), against every living enemy inside
 * `SWING.REACH` and within `SWING.ARC` radians of the view that the player can actually see. The
 * sight test is what stops a swing cutting through a corner into the corridor beyond.
 * @param {SimState} state
 * @param {number} dt
 * @returns {void}
 */
function stepSword(state, dt, held) {
  const atk = state.attack;
  if (!atk) return;
  // The pickaxe stroke ages on the same clock as the sword, and on the same clock in hitstop, so
  // the two weapons can never drift apart on screen. It resolves nothing: `digWall` broke the wall
  // before this ever ran (§4.13).
  if (atk.dig > 0) {
    atk.dig -= dt;
    if (atk.dig < 0) atk.dig = 0;
  }
  if (atk.st === SW_IDLE) {
    // Held down, or a press buffered during the last recovery: swing again. Holding the button is
    // how every player tests a weapon, and one swing per press-and-hold reads as a broken control.
    if (held || atk.buffer > 0) {
      startAttack(state);
      return;
    }
    // Only ages while the sword is FREE, so a press lands whatever moment of the recovery it
    // arrived in. Ticking it down during the swing made the window a race against the recovery's
    // remaining time: the same press bought a swing early in the recovery and was silently dropped
    // late in it, which is exactly the inconsistency a buffer exists to remove.
    if (atk.buffer > 0) {
      atk.buffer -= dt;
      if (atk.buffer < 0) atk.buffer = 0;
    }
    return;
  }
  atk.t += dt;
  const S = COMBAT.SWING;
  if (atk.st === SW_WIND) {
    if (atk.t >= S.WIND_UP) {
      atk.st = SW_STRIKE;
      atk.t -= S.WIND_UP;
      resolveSwing(state);
    }
    return;
  }
  if (atk.st === SW_STRIKE) {
    if (atk.t >= S.STRIKE) {
      atk.st = SW_RECOVER;
      atk.t -= S.STRIKE;
    }
    return;
  }
  if (atk.t >= S.RECOVER) {
    atk.st = SW_IDLE;
    atk.t = 0;
  }
}

/**
 * Cut everything in the arc. Emits one `swing` event saying whether anything was hit, plus an
 * `enemyHit` per victim.
 * @param {SimState} state
 * @returns {void}
 */
function resolveSwing(state) {
  const list = state.enemies;
  const level = state.levelData;
  const p = state.player;
  const S = COMBAT.SWING;
  let hits = 0;
  if (level !== null && Array.isArray(list)) {
    const maze = level.maze;
    const cosArc = Math.cos(S.ARC);
    const cosA = Math.cos(p.angle);
    const sinA = Math.sin(p.angle);
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.st === ST_DEAD) continue;
      const dx = e.x - p.x;
      const dy = e.y - p.y;
      const d2 = dx * dx + dy * dy;
      // The enemy's own body counts: a wide crawler is hit when its edge is in reach, not its centre.
      const reach = S.REACH + enemyStats(e.kind).radius;
      if (d2 > reach * reach) continue;
      const d = Math.sqrt(d2);
      // Something standing on top of the player is cut whichever way they are facing — which is what
      // a sword actually does, and what stops a crawler that has closed all the way being unhittable.
      if (d > 0.6) {
        if ((dx * cosA + dy * sinA) / d < cosArc) continue;
      }
      if (!seesPoint(maze, p.x, p.y, e.x, e.y)) continue;
      // Interrupting a telegraph is the thing the fight rewards.
      const punish = e.st === ST_WIND ? S.PUNISH : 0;
      damageEnemy(state, e, S.DAMAGE + punish);
      hits++;
    }
  }
  // …and the wall, if nothing alive took the blow (§4.13): a cracked wall crumbles, then falls.
  if (hits === 0 && strikeWall(state) !== 0) hits = 1;
  state.attack.hits = hits;
  state.events.push({ type: 'swing', hit: hits > 0 });
}

/**
 * Apply damage to one enemy, emitting `enemyHit` and scoring a kill.
 * @param {SimState} state
 * @param {Enemy} e
 * @param {number} amount
 * @returns {void}
 */
function damageEnemy(state, e, amount) {
  e.hp -= amount;
  e.hurt = 1;
  e.awake = true;
  const killed = e.hp <= 0;

  // ── Impact ──
  // Everything that makes a blow read as a blow rather than as a number going down, and all of it
  // driven from the one place a blow is actually resolved.
  const p = state.player;
  const dx = e.x - p.x;
  const dy = e.y - p.y;
  const d = Math.sqrt(dx * dx + dy * dy);
  if (d > 1e-4) {
    // Thrown back ALONG the blow, not away from wherever it happens to be standing.
    const push = COMBAT.KNOCKBACK * (killed ? 1.5 : 1);
    e.kx = (dx / d) * push;
    e.ky = (dy / d) * push;
    e.kt = COMBAT.KNOCKBACK_TIME;
  }
  // The world holds still for two or three frames. The renderer keeps drawing, so the held frame is
  // the one carrying the white flash and the sparks — which is the whole trick.
  const stop = killed ? COMBAT.HITSTOP_KILL : COMBAT.HITSTOP;
  if (state.sim.hitStop < stop) state.sim.hitStop = stop;
  const shake = p.shake + (killed ? COMBAT.KILL_SHAKE : COMBAT.HIT_SHAKE_DEALT);
  p.shake = shake > 1 ? 1 : shake;
  if (killed) {
    e.hp = 0;
    e.st = /** @type {EnemyState} */ (ST_DEAD);
    e.t = 0;
    // Killing the Pilferer that holds the torch is how the torch comes back (§4.13).
    if (e.carry === true) returnTorch(state, e);
    const run = state.run;
    run.kills++;
    const value = COMBAT.KILL_SCORE * state.level * enemyStats(e.kind).score;
    run.score += value;
    // A kill also feeds the purse the Shrine spends, at the same rate a gem does (§4.9): New
    // Descent's economy has to reward the thing New Descent is about.
    const progress = state.progress;
    if (progress) progress.purse += state.perks ? state.perks.gemPurse : 1;
  } else if (e.poise <= 0) {
    // Staggered out of whatever it was doing — including its own wind-up — and then immune to being
    // staggered again for `STAGGER_IMMUNE`, which is what stops a rhythm-swinger locking it down
    // for ever. The next hit still lands; it simply does not interrupt.
    e.st = /** @type {EnemyState} */ (ST_STAGGER);
    e.t = 0;
    e.poise = COMBAT.STAGGER_IMMUNE;
  }
  state.events.push({ type: 'enemyHit', kind: e.kind, x: e.x, y: e.y, damage: amount, killed });
}

/**
 * Apply damage to the player, respecting the invulnerability window.
 * @param {SimState} state
 * @param {Enemy} e the attacker
 * @returns {void}
 */
function damagePlayer(state, e) {
  hurtPlayer(state, e.damage, e.kind, e.x, e.y);
}

/**
 * Take health off the player — from a creature's blow or from a spiked wall (§4.13) — with every
 * piece of feedback a hurt carries: the invulnerability window, the shake, the hitstop and the
 * `playerHit` event the flash, the wound vignette, the direction wedge and the sound all hang off.
 * Called only on the step something actually connects, so the doubles passed here are not a
 * per-step allocation.
 * @param {SimState} state
 * @param {number} amount
 * @param {EnemyKind|'spikes'} kind what did it
 * @param {number} x where it came from, world tiles
 * @param {number} y
 * @returns {boolean} false when the player was still invulnerable and nothing landed
 */
export function hurtPlayer(state, amount, kind, x, y) {
  const run = state.run;
  if (run.iframes > 0) return false;
  run.hp -= amount;
  run.iframes = COMBAT.IFRAMES;
  const p = state.player;
  const sh = p.shake + COMBAT.HIT_SHAKE;
  p.shake = sh > 1 ? 1 : sh;
  if (state.sim.hitStop < COMBAT.HITSTOP_HURT) state.sim.hitStop = COMBAT.HITSTOP_HURT;
  if (run.hp < 0) run.hp = 0;
  state.events.push({ type: 'playerHit', kind, damage: amount, x, y });
  return true;
}

// ─── Enemies ─────────────────────────────────────────────────────────────────────────────────

/**
 * Advance every enemy and the sword by one step.
 *
 * Called from `stepPlayingBody` after the player has moved and before the fuel drain, so an enemy
 * reacts to where the player actually ended up this step.
 * `dt` arrives in `combatDt[0]`, not as an argument — see the note on that array.
 * @param {SimState} state must be in `playing` with `levelData` installed, and in `'combat'`
 * @returns {void}
 */
/**
 * Advance the player's sword ONLY — the weapon's own animation, with the world held still.
 *
 * Called from `sim.js` during hitstop. The world stopping on a landed blow is the point; the sword
 * stopping mid-cut is not, and freezing both made the impact read as the game hitching rather than
 * as the blade meeting something. Letting the swing run through the freeze while everything else
 * holds is the standard trick, and it roughly doubles what the hitstop buys.
 * @param {SimState} state
 * @returns {void}
 */
export function stepWeapon(state) {
  if (state.mode !== 'combat') return;
  stepSword(state, combatDt[0], state.sim.attackHeld === true);
}

export function stepCombat(state) {
  const dt = combatDt[0];
  const run = state.run;
  if (run.iframes > 0) {
    run.iframes -= dt;
    if (run.iframes < 0) run.iframes = 0;
  }
  stepSword(state, dt, state.sim.attackHeld === true);

  const list = state.enemies;
  const level = state.levelData;
  if (level === null || !Array.isArray(list) || list.length === 0) return;
  const maze = level.maze;
  const p = state.player;
  const wake2 = COMBAT.WAKE_TILES * COMBAT.WAKE_TILES;
  const lose2 = COMBAT.LOSE_TILES * COMBAT.LOSE_TILES;
  const active2 = DEEP.ACTIVE_TILES * DEEP.ACTIVE_TILES;
  const busy2 = DEEP.BUSY_WAKE_TILES * DEEP.BUSY_WAKE_TILES;
  let awakeN = 0;

  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    e.px = e.x;
    e.py = e.y;
    if (e.hurt > 0) {
      e.hurt -= dt / COMBAT.FLASH_SECONDS;
      if (e.hurt < 0) e.hurt = 0;
    }
    // Knockback runs even on a dead or sleeping one: a corpse should be thrown, not stop dead.
    if (e.kt > 0) {
      e.kt -= dt;
      if (e.kt <= 0) {
        e.kt = 0;
        e.kx = 0;
        e.ky = 0;
      } else {
        const fade = e.kt / COMBAT.KNOCKBACK_TIME;
        moveEnemy(state, e, e.kx * fade, e.ky * fade, dt);
      }
    }
    if (e.st === ST_DEAD) {
      if (e.t < COMBAT.CORPSE_SECONDS) e.t += dt;
      continue;
    }
    if (e.cool > 0) {
      e.cool -= dt;
      if (e.cool < 0) e.cool = 0;
    }
    if (e.poise > 0) {
      e.poise -= dt;
      if (e.poise < 0) e.poise = 0;
    }

    const dx = p.x - e.x;
    const dy = p.y - e.y;
    const d2 = dx * dx + dy * dy;

    // A sleeping enemy costs exactly this much: one compare. That is what makes a 40-enemy floor
    // free until the player is actually among them.
    if (!e.awake) {
      // A Gorger with its mind on a meal only notices the player up close (`BUSY_WAKE_TILES`).
      const notice2 = e.kind === 'gorger' && (e.st === ST_FEED || e.prey >= 0) ? busy2 : wake2;
      if (d2 > notice2 || !seesPoint(maze, e.x, e.y, p.x, p.y)) {
        e.t += dt;
        // A Gorger nobody has noticed is not idle: it is hunting the floor's other creatures
        // (§4.13). Only near enough to the player to be witnessed — past that it costs this compare.
        if (e.kind === 'gorger' && d2 <= active2) huntPrey(state, list, e, dt);
        continue;
      }
      if (e.carry === true) {
        // A cowering torch-carrier does not come for the player, it bolts — and only once rested
        // and genuinely close, or it would be gone again before it could be seen.
        if (!carrierSpooked(e, d2)) {
          e.t += dt;
          continue;
        }
        startFlee(e);
      } else {
        e.awake = true;
        e.st = /** @type {EnemyState} */ (ST_CHASE);
        e.t = 0;
      }
      // Noticing the player is a moment, and the player should hear it happen from across a dark
      // corridor — it is the only warning the mode gives before something arrives.
      state.events.push({ type: 'enemyWake', kind: e.kind, x: e.x, y: e.y });
    }

    const sees = seesPoint(maze, e.x, e.y, p.x, p.y);
    if (sees) {
      // A fleeing Pilferer keeps its OWN target in `lkx/lky` — the next tile of its run (§4.13).
      // Overwriting it with the player's position made the thief sprint straight back at them.
      if (e.st !== ST_FLEE) {
        e.lkx = p.x;
        e.lky = p.y;
      }
      e.hunt = COMBAT.HUNT_SECONDS;
    } else {
      e.hunt -= dt;
      if (e.hunt <= 0 && d2 > lose2) {
        // Lost them: back to sleep, facing where they went.
        e.awake = false;
        e.st = /** @type {EnemyState} */ (ST_IDLE);
        // A Pilferer that got clean away with the torch has not forgotten it is holding one: it
        // goes to ground the way a tired one does, so `REST_SECONDS` and `carrierSpooked` govern
        // when it bolts again. Zeroing `t` here (the ordinary path) also handed it a fresh
        // `TIRE_SECONDS` every time it broke line of sight, which in a maze is constantly.
        if (e.carry === true) e.cool = DEEP.THIEF.REST_SECONDS;
        else e.t = 0;
        continue;
      }
    }

    _awake[awakeN++] = i;
    stepEnemy(state, e, dt, dx, dy, d2, sees);
  }

  separate(list, awakeN, dt);
  updateThreat(state, list);
  updateDread(state, list);
}

/**
 * One awake enemy's state machine and movement.
 * @param {SimState} state
 * @param {Enemy} e
 * @param {number} dt
 * @param {number} dx player x minus enemy x
 * @param {number} dy player y minus enemy y
 * @param {number} d2 squared distance to the player
 * @param {boolean} sees line of sight to the player right now
 * @returns {void}
 */
function stepEnemy(state, e, dt, dx, dy, d2, sees) {
  const stats = enemyStats(e.kind);
  e.t += dt;
  const st = e.st;

  if (st === ST_FLEE) {
    stepFlee(state, e, dt);
    return;
  }
  if (st === ST_FEED) {
    // Woken over its kill: it drops the meal and comes for the player.
    e.st = /** @type {EnemyState} */ (ST_CHASE);
    e.t = 0;
    return;
  }
  if (st === ST_WIND) {
    faceToward(e, dx, dy, dt, 0.5);
    if (e.t >= stats.windUp) {
      e.st = /** @type {EnemyState} */ (ST_STRIKE);
      e.t = 0;
      // The blow lands on the frame the strike opens. Reach is measured from body edge to body
      // edge, and a player who has already stepped out of it is missed — which is what makes the
      // long telegraph of a wraith a thing you can answer by moving.
      e.struck = false;
      // A LUNGING creature resolves its blow during the strike window rather than on the frame it
      // opens, because the lunge is what carries the blow to the player — testing the reach first
      // measured the gap the lunge exists to close, and the lunge was decoration.
      const reach = stats.reach + PLAYER.RADIUS;
      if (/** @type {{lunge?:number}} */ (stats).lunge === undefined && d2 <= reach * reach && sees) {
        // The Pilferer's blow takes the torch instead of health (§4.13) — unless it is already
        // gone, or the player is inside the invulnerability a hit just bought them.
        if (e.kind === 'thief' && state.run.torchStolen !== true) {
          if (!(state.run.iframes > 0)) stealTorch(state, e);
        } else {
          damagePlayer(state, e);
        }
        e.struck = true;
      }
    }
    return;
  }
  if (st === ST_STRIKE) {
    // A creature with a `lunge` throws its weight forward through the strike window (§4.13). Only
    // the Gorger has one, and it is the whole reason its telegraph means something: 0.85 s of
    // warning against a body that moves at a third of the player's speed was answerable by walking
    // backwards, every time, from any position — measured, a backpedalling player finished 15/15
    // fights at full health at every depth. The lunge does not re-resolve the blow (that landed on
    // the frame the strike opened); it closes the gap the blow was aimed through, so stepping back
    // one pace is no longer a complete answer and timing the gap is.
    const lunge = /** @type {{lunge?:number}} */ (stats).lunge;
    if (lunge !== undefined) {
      const d = Math.sqrt(d2);
      if (d > 1e-6 && sees) {
        const v = stats.speed * lunge;
        moveEnemy(state, e, (dx / d) * v, (dy / d) * v, dt);
      }
      // …and the blow lands on the first frame of the window the lunge brings it into reach on.
      const reach = stats.reach + PLAYER.RADIUS;
      const nx = state.player.x - e.x;
      const ny = state.player.y - e.y;
      if (e.struck !== true && sees && nx * nx + ny * ny <= reach * reach) {
        damagePlayer(state, e);
        e.struck = true;
      }
    }
    if (e.t >= stats.strike) {
      e.st = /** @type {EnemyState} */ (ST_RECOVER);
      e.t = 0;
    }
    return;
  }
  if (st === ST_RECOVER) {
    if (e.t >= stats.recover) {
      e.st = /** @type {EnemyState} */ (ST_CHASE);
      e.t = 0;
      e.cool = 0;
    }
    return;
  }
  if (st === ST_STAGGER) {
    // Knocked back a little, so a hit reads as an impact rather than as a number going down.
    if (e.t >= stats.stagger) {
      e.t = 0;
      // Coming out of a stagger inside its own reach, it hits back immediately rather than walking
      // in again: standing in front of something you have just interrupted has to cost something,
      // or the interrupt is a free stun rather than a trade.
      const back = stats.reach + PLAYER.RADIUS;
      if (sees && d2 <= back * back) {
        e.st = /** @type {EnemyState} */ (ST_WIND);
        e.cool = stats.windUp + stats.strike + stats.recover;
        state.events.push({ type: 'enemyWind', kind: e.kind, x: e.x, y: e.y });
      } else {
        e.st = /** @type {EnemyState} */ (ST_CHASE);
      }
    } else {
      const d = Math.sqrt(d2);
      if (d > 1e-6) moveEnemy(state, e, (-dx / d) * stats.speed * 0.55, (-dy / d) * stats.speed * 0.55, dt);
      faceToward(e, dx, dy, dt, 1);
    }
    return;
  }

  // ── chase ──
  // A creature holding the torch never closes with the player again: whatever knocked it out of
  // its run (a stagger, a lost sight-line), it goes back to running.
  if (e.carry === true) {
    startFlee(e);
    return;
  }
  const reach = stats.reach + PLAYER.RADIUS;
  if (sees && d2 <= reach * reach && e.cool <= 0) {
    e.st = /** @type {EnemyState} */ (ST_WIND);
    e.t = 0;
    e.cool = stats.windUp + stats.strike + stats.recover;
    // The telegraph was visual only, so a creature rearing up BEHIND the player announced nothing
    // at all until it connected. Voiced, and panned, the fight becomes playable by ear.
    state.events.push({ type: 'enemyWind', kind: e.kind, x: e.x, y: e.y });
    return;
  }
  // Toward the player when they can be seen, otherwise toward where they last were.
  const tx = sees ? dx : e.lkx - e.x;
  const ty = sees ? dy : e.lky - e.y;
  const d = Math.sqrt(tx * tx + ty * ty);
  faceToward(e, tx, ty, dt, 1);
  if (d < 0.08) {
    // Arrived at the last-known spot with nothing there: stand and look around rather than jitter.
    if (!sees) e.hunt = Math.min(e.hunt, 0.6);
    return;
  }
  // A crawler that is already on top of the player stops pushing: it is the reach that closes the
  // fight, not the shove.
  const stop = reach * 0.85;
  const dPlayer = Math.sqrt(d2);
  const gain = sees && dPlayer < stop ? 0 : 1;
  if (gain === 0) return;
  moveEnemy(state, e, (tx / d) * stats.speed, (ty / d) * stats.speed, dt);
}

/**
 * Push awake enemies apart so a pack reads as several monsters rather than as one.
 *
 * The pair loop is over the **awake** list, which is two or three in practice and `MAX_ENEMIES` at
 * the absolute worst — a constant either way, so this is O(1) in the level like everything else here.
 * The push is a position nudge rather than a force: it is cosmetic, and running it through the
 * collision solver as well would let a crowd shove a body through a wall.
 * @param {Enemy[]} list
 * @param {number} n how many leading entries of `_awake` are valid
 * @param {number} dt
 * @returns {void}
 */
function separate(list, n, dt) {
  for (let a = 0; a < n; a++) {
    const ea = list[_awake[a]];
    for (let b = a + 1; b < n; b++) {
      const eb = list[_awake[b]];
      const dx = eb.x - ea.x;
      const dy = eb.y - ea.y;
      const want = enemyStats(ea.kind).radius + enemyStats(eb.kind).radius;
      const d2 = dx * dx + dy * dy;
      if (d2 >= want * want || d2 < 1e-9) continue;
      const d = Math.sqrt(d2);
      const push = ((want - d) * 0.5) * Math.min(1, dt * 8);
      const nx = (dx / d) * push;
      const ny = (dy / d) * push;
      ea.x -= nx;
      ea.y -= ny;
      eb.x += nx;
      eb.y += ny;
    }
  }
}

/**
 * Recompute `derived.threat` — how close the nearest living, awake enemy is, 0..1. Audio rides it
 * and the post stack tints with it, so it must be a smooth function of distance rather than a flag.
 * @param {SimState} state
 * @param {Enemy[]} list
 * @returns {void}
 */
function updateThreat(state, list) {
  const p = state.player;
  let near2 = Infinity;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.st === ST_DEAD || !e.awake) continue;
    const dx = e.x - p.x;
    const dy = e.y - p.y;
    const d2 = dx * dx + dy * dy;
    if (d2 < near2) near2 = d2;
  }
  if (!(near2 < Infinity)) {
    state.derived.threat = 0;
    return;
  }
  const d = Math.sqrt(near2);
  const range = COMBAT.WAKE_TILES;
  state.derived.threat = d >= range ? 0 : 1 - d / range;
}

// ─── Level / run lifecycle ───────────────────────────────────────────────────────────────────

/**
 * Reset the player's combat state for a new level (health is per RUN, not per level — it is the
 * thing a descent spends, and refilling it at every portal would make the sword free).
 * @param {SimState} state
 * @returns {void}
 */
export function resetLevelCombat(state) {
  const atk = state.attack;
  if (atk) {
    atk.st = SW_IDLE;
    atk.t = 0;
    atk.hits = 0;
    atk.buffer = 0;
    // …and the pickaxe stroke, or a dig on the last frame of a floor hands the next one a tool
    // swinging at nothing.
    atk.dig = 0;
  }
  state.run.iframes = 0;
  state.derived.threat = 0;
  // The Deep wave (§4.13): a new floor hands the torch back, and nothing is near yet.
  state.run.torchStolen = false;
  state.derived.dread = 0;
}

/**
 * Reset the player's combat state for a new run: full health in New Descent, none in Classic (where
 * `hpMax` of 0 is what every consumer reads as "this mode has no health bar").
 * @param {SimState} state
 * @returns {void}
 */
export function resetRunCombat(state) {
  const run = state.run;
  run.hpMax = state.mode === 'combat' ? COMBAT.PLAYER_HP : 0;
  run.hp = run.hpMax;
  run.kills = 0;
  run.iframes = 0;
  run.picks = 0;
  resetLevelCombat(state);
  ensureEnemies(state, 0);
}

/**
 * Mend the player when an oil flask is taken (§4.11): the existing economy is the healing economy,
 * so New Descent needs no second pickup and the flask chain still proves the level is survivable.
 * @param {SimState} state
 * @returns {void}
 */
export function healOnOil(state) {
  if (state.mode !== 'combat') return;
  const run = state.run;
  if (run.hpMax <= 0) return;
  const hp = run.hp + COMBAT.HEAL_PER_OIL;
  run.hp = hp > run.hpMax ? run.hpMax : hp;
}

/**
 * Has the player run out of health? Checked by the playing step beside the fuel-out test.
 * @param {SimState} state
 * @returns {boolean}
 */
export function isPlayerDead(state) {
  return state.mode === 'combat' && state.run.hpMax > 0 && state.run.hp <= 0;
}
