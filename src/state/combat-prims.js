// @ts-check
/**
 * @file The primitives every creature in New Descent moves and sees with (ARCHITECTURE.md §4.11,
 * §4.13): the enemy state ids, line of sight, the wall-sliding move and the eased turn.
 *
 * Split out of `combat.js` so that the special kinds (`foes.js` — the Gorger and the Pilferer) can
 * share them without importing `combat.js` back, which would be a cycle: `combat.js` drives both.
 * Nothing here knows what a creature is *for*; it only knows how a body gets down a corridor.
 */

import { TAU, angleDiff, wrapAngle } from '../core/math.js';
import { BOB, PLAYER, enemyStats } from './balance.js';

/** @typedef {import('../core/types.js').Enemy} Enemy */
/** @typedef {import('./sim.js').SimState} SimState */

// ─── Enemy states (the `Enemy.st` values of §3) ──────────────────────────────────────────────

export const ST_IDLE = 0;
export const ST_CHASE = 1;
export const ST_WIND = 2;
export const ST_STRIKE = 3;
export const ST_RECOVER = 4;
export const ST_STAGGER = 5;
export const ST_DEAD = 6;
/** A Pilferer running with the torch (§4.13). */
export const ST_FLEE = 7;
/** A Gorger over its kill (§4.13). */
export const ST_FEED = 8;

/** Collision I/O for an enemy move: in [x, y, dx, dy, r], out [x, y, lostDx, lostDy]. */
const _move = new Float64Array(5);

/**
 * Move an enemy through the maze with wall sliding, and advance its gait phase by the distance it
 * actually covered (the same rule the player's head bob follows, so a monster pressed against a
 * wall stops walking on the spot).
 * @param {SimState} state
 * @param {Enemy} e
 * @param {number} vx tiles/second
 * @param {number} vy tiles/second
 * @param {number} dt
 * @returns {void}
 */
export function moveEnemy(state, e, vx, vy, dt) {
  const level = state.levelData;
  if (level === null) return;
  const maze = level.maze;
  _move[0] = e.x;
  _move[1] = e.y;
  _move[2] = vx * dt;
  _move[3] = vy * dt;
  _move[4] = enemyStats(e.kind).radius;
  moveCircleInto(maze.tiles, maze.width, maze.height, _move);
  const mx = _move[0] - e.x;
  const my = _move[1] - e.y;
  e.x = _move[0];
  e.y = _move[1];
  const moved = Math.sqrt(mx * mx + my * my);
  if (moved > 0) {
    const a = e.anim + moved * (TAU / BOB.STRIDE_TILES);
    e.anim = a % TAU;
  }
}

/**
 * Ease an enemy's facing toward a direction.
 * @param {Enemy} e
 * @param {number} dx
 * @param {number} dy
 * @param {number} dt
 * @param {number} scale 0..1 fraction of the full turn rate
 * @returns {void}
 */
export function faceToward(e, dx, dy, dt, scale) {
  if (dx === 0 && dy === 0) return;
  const want = Math.atan2(dy, dx);
  const err = angleDiff(e.angle, want);
  const rate = PLAYER.TURN_SPEED * scale * dt;
  if (err > rate) e.angle = wrapAngle(e.angle + rate);
  else if (err < -rate) e.angle = wrapAngle(e.angle - rate);
  else e.angle = want;
}

// ─── Shared primitives ───────────────────────────────────────────────────────────────────────

/**
 * `sim.js`'s line-of-sight, called through a lazy binding.
 *
 * `sim.js` imports this module (it calls `stepCombat`), so importing `sim.js` back would be a cycle.
 * The two functions this file needs from it are installed by `sim.js` at module load instead —
 * which keeps the dependency edge one-way (`sim.js → combat.js`) and keeps the collision and
 * sight rules **literally the same code** the player obeys, rather than a second copy that could
 * drift.
 * @type {((tiles:Uint8Array, w:number, h:number, x0:number, y0:number, x1:number, y1:number) => boolean)|null}
 */
let losFn = null;

/** @type {((tiles:Uint8Array, w:number, h:number, io:Float64Array) => number)|null} */
let moveFn = null;

/**
 * Install the sim's collision and sight primitives. Called once, by `sim.js`, at module load.
 * @param {(tiles:Uint8Array, w:number, h:number, x0:number, y0:number, x1:number, y1:number) => boolean} los
 * @param {(tiles:Uint8Array, w:number, h:number, io:Float64Array) => number} move
 * @returns {void}
 */
export function installPrimitives(los, move) {
  losFn = los;
  moveFn = move;
}

/**
 * Line of sight between two world points, through the sim's own DDA.
 * @param {import('../core/types.js').Maze} maze
 * @param {number} x0 @param {number} y0 @param {number} x1 @param {number} y1
 * @returns {boolean}
 */
export function seesPoint(maze, x0, y0, x1, y1) {
  if (losFn === null) return true;
  return losFn(maze.tiles, maze.width, maze.height, x0, y0, x1, y1);
}

/**
 * Circle-vs-tile movement through the sim's own solver.
 * @param {Uint8Array} tiles @param {number} w @param {number} h @param {Float64Array} io
 * @returns {number}
 */
function moveCircleInto(tiles, w, h, io) {
  if (moveFn === null) {
    io[0] += io[2];
    io[1] += io[3];
    return 0;
  }
  return moveFn(tiles, w, h, io);
}
