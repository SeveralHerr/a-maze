// @ts-check
/**
 * @file The walls of New Descent (ARCHITECTURE.md §4.13): what the player is looking at, what the
 * sword and the pickaxe do to it, and whether the wall that just stopped them had spikes on it.
 *
 * A **leaf** module on purpose: it imports `maze/constants`, `balance` and nothing else from
 * `src/state`, so `sim.js` (chalk, dig, spikes) and `combat.js` (the sword) can both use it without
 * a cycle. It mutates the store-owned `GameState` in place, like everything else in this folder.
 *
 * ## Cost
 * Nothing here runs per step. {@link castWall} is one bounded DDA on the step a key was pressed or
 * a swing resolved; {@link breakWall} scans the sconce list once, on the step a wall actually
 * falls — a handful of times per floor; {@link spikedContact} is six tile reads on a step where the
 * body was already blocked. §6's "nothing O(items) or O(tiles) per step" is untouched.
 */

import { TILE } from '../maze/constants.js';
import { COMBAT, DEEP, PLAYER } from './balance.js';

/**
 * Nothing here touches the sim scratch, so the plain contract type is enough — which is also what
 * lets `runsave.js` (which only has a `GameState`) restore a floor's broken walls through this file.
 * @typedef {import('../core/types.js').GameState} SimState
 */

/**
 * The wall {@link castWall} found. One reused record: read it straight after the call, never keep it.
 * `face` is the outward normal of the face the ray entered through (0=E, 1=S, 2=W, 3=N — the torch
 * numbering); `x, y` is the world point on that face; `d` the distance to it.
 */
export const wallHit = { tx: 0, ty: 0, face: /** @type {0|1|2|3} */ (0), x: 0, y: 0, d: 0 };

/**
 * Cast the view ray and report the first solid tile within `reach`.
 *
 * This is the one answer to "what wall am I looking at" — chalk (§4.9), the pickaxe and the sword's
 * meeting with a cracked wall all ask it, so they cannot disagree about which wall that is. The
 * loop is the chalk ray, moved here verbatim: step to the next grid line, stop past `reach`, stop
 * at the map's edge, skip open floor.
 * @param {SimState} state must have `levelData`
 * @param {number} reach tiles
 * @param {number} maxCells DDA step budget
 * @returns {boolean} true when a wall was found; the answer is in {@link wallHit}
 */
export function castWall(state, reach, maxCells) {
  const level = state.levelData;
  if (level === null) return false;
  const p = state.player;
  const maze = level.maze;
  const w = maze.width;
  const h = maze.height;
  const tiles = maze.tiles;
  const rdx = Math.cos(p.angle);
  const rdy = Math.sin(p.angle);
  const ddx = rdx === 0 ? 1e30 : Math.abs(1 / rdx);
  const ddy = rdy === 0 ? 1e30 : Math.abs(1 / rdy);
  let mx = Math.floor(p.x);
  let my = Math.floor(p.y);
  const stepX = rdx < 0 ? -1 : 1;
  const stepY = rdy < 0 ? -1 : 1;
  let sdx = (rdx < 0 ? p.x - mx : mx + 1 - p.x) * ddx;
  let sdy = (rdy < 0 ? p.y - my : my + 1 - p.y) * ddy;
  for (let i = 0; i < maxCells; i++) {
    let side = 0;
    let d = 0;
    if (sdx < sdy) {
      d = sdx;
      sdx += ddx;
      mx += stepX;
    } else {
      d = sdy;
      sdy += ddy;
      my += stepY;
      side = 1;
    }
    if (d > reach) return false;
    if (mx < 0 || my < 0 || mx >= w || my >= h) return false;
    if (tiles[my * w + mx] === TILE.FLOOR) continue;
    wallHit.tx = mx;
    wallHit.ty = my;
    // Outward normal of the face entered: moving +x enters through the west face, and so on.
    wallHit.face = /** @type {0|1|2|3} */ (side === 0 ? (stepX > 0 ? 2 : 0) : stepY > 0 ? 3 : 1);
    wallHit.x = p.x + rdx * d;
    wallHit.y = p.y + rdy * d;
    wallHit.d = d;
    return true;
  }
  return false;
}

/**
 * Is (tx, ty) on the outer ring? That ring is what `Validation.bordersSealed` promises and what
 * every DDA in the game relies on to terminate, so nothing may ever open it.
 * @param {number} w @param {number} h @param {number} tx @param {number} ty
 * @returns {boolean}
 */
function isBorder(w, h, tx, ty) {
  return tx <= 0 || ty <= 0 || tx >= w - 1 || ty >= h - 1;
}

/**
 * Turn a wall tile into floor.
 *
 * Any sconce mounted on the tile goes with it (a flame hanging in mid-air is worse than a dark
 * corner); the index is appended to `state.breaks`, which is what the renderer, the map and the
 * save all key on; a cracked wall — a chamber's seal — pays `DEEP.SECRET_SCORE × level`.
 * @param {SimState} state
 * @param {number} tx
 * @param {number} ty
 * @param {'sword'|'pick'} by
 * @param {boolean} [silent] restoring a save: no event, no score
 * @returns {boolean} true when a wall actually fell
 */
export function breakWall(state, tx, ty, by, silent) {
  const level = state.levelData;
  if (level === null) return false;
  const maze = level.maze;
  const w = maze.width;
  const h = maze.height;
  if (!Number.isInteger(tx) || !Number.isInteger(ty) || isBorder(w, h, tx, ty)) return false;
  const idx = ty * w + tx;
  const was = maze.tiles[idx];
  if (was === TILE.FLOOR) return false;
  // A wall the floor cannot REMEMBER breaking must not break. `state.breaks` is what the save, the
  // renderer's resync and the map all key on, so a break past the cap would open a hole that closes
  // itself on continue, never re-lights, and never reaches the map — three silent divergences from
  // one overflow. Refusing is the only answer that keeps the world and its record the same thing.
  if (!Array.isArray(state.breaks)) state.breaks = [];
  if (state.breaks.length >= DEEP.MAX_BREAKS) return false;
  maze.tiles[idx] = TILE.FLOOR;

  const torches = level.torches;
  for (let k = torches.length - 1; k >= 0; k--) {
    if (torches[k].x === tx && torches[k].y === ty) torches.splice(k, 1);
  }
  state.breaks.push(idx);
  if (silent === true) return true;

  const secret = was === TILE.CRACKED || was === TILE.CRUMBLING;
  if (secret) state.run.score += DEEP.SECRET_SCORE * state.level;
  state.events.push({ type: 'wallBreak', x: tx + 0.5, y: ty + 0.5, tx, ty, by, secret });
  return true;
}

/**
 * The sword meets the wall ahead. A cracked wall crumbles on the first blow and falls on the
 * second; anything else shrugs.
 * @param {SimState} state
 * @returns {0|1|2} 0 nothing breakable in reach · 1 cracked further · 2 broke through
 */
export function strikeWall(state) {
  if (!castWall(state, COMBAT.SWING.REACH, DEEP.DIG_MAX_CELLS)) return 0;
  const level = state.levelData;
  if (level === null) return 0;
  const maze = level.maze;
  const idx = wallHit.ty * maze.width + wallHit.tx;
  const t = maze.tiles[idx];
  if (t === TILE.CRACKED) {
    maze.tiles[idx] = TILE.CRUMBLING;
    state.events.push({ type: 'wallHit', x: wallHit.x, y: wallHit.y });
    return 1;
  }
  if (t === TILE.CRUMBLING) return breakWall(state, wallHit.tx, wallHit.ty, 'sword') ? 2 : 0;
  return 0;
}

/**
 * Spend a pickaxe on the wall ahead. Emits `dig` either way, so the composition root can say why
 * nothing happened: `'empty'` no pickaxe, `'reach'` no wall close enough, `'edge'` the outer wall,
 * `'full'` this floor has already been broken `DEEP.MAX_BREAKS` times.
 * @param {SimState} state
 * @returns {boolean} true when a wall fell
 */
export function digWall(state) {
  const run = state.run;
  const p = state.player;
  if (!(run.picks > 0)) {
    state.events.push({ type: 'dig', ok: false, why: 'empty', x: p.x, y: p.y });
    return false;
  }
  if (!castWall(state, DEEP.DIG_REACH, DEEP.DIG_MAX_CELLS)) {
    state.events.push({ type: 'dig', ok: false, why: 'reach', x: p.x, y: p.y });
    return false;
  }
  const hx = wallHit.x;
  const hy = wallHit.y;
  const full = Array.isArray(state.breaks) && state.breaks.length >= DEEP.MAX_BREAKS;
  if (!breakWall(state, wallHit.tx, wallHit.ty, 'pick')) {
    state.events.push({ type: 'dig', ok: false, why: full ? 'full' : 'edge', x: hx, y: hy });
    return false;
  }
  run.picks--;
  // Start the stroke that the player sees. The wall is ALREADY down — this resolves nothing and is
  // never read back by the sim, so the dig's timing, cost and refusals do not depend on it. It
  // exists because a wall ceasing to exist with a sword still in your hand is a hole opening by
  // magic, and that is what the feature looked like until it had one (§4.13).
  if (state.attack) state.attack.dig = DEEP.DIG_SWING_S;
  state.events.push({ type: 'dig', ok: true, why: '', x: hx, y: hy });
  return true;
}

/**
 * Did the body just run into spikes?
 *
 * Called on a step where the collision solver reported the body blocked. `sx`/`sy` are the signs of
 * the motion the wall absorbed (small integers, so nothing is boxed on the way in); the wall that
 * absorbed it is the tile one radius further along each blocked axis, sampled at the body's centre
 * and at both shoulders so a corner clipped at an angle still counts.
 * @param {SimState} state
 * @param {number} blocked the solver's bitmask: 1 = x blocked, 2 = y blocked
 * @param {number} sx −1, 0 or 1
 * @param {number} sy −1, 0 or 1
 * @returns {boolean}
 */
export function spikedContact(state, blocked, sx, sy) {
  const level = state.levelData;
  if (level === null) return false;
  const maze = level.maze;
  const w = maze.width;
  const h = maze.height;
  const tiles = maze.tiles;
  const p = state.player;
  const probe = PLAYER.RADIUS + 0.08;
  const shoulder = PLAYER.RADIUS * 0.7;
  if ((blocked & 1) !== 0 && sx !== 0) {
    const tx = Math.floor(p.x + sx * probe);
    if (tx >= 0 && tx < w) {
      for (let k = -1; k <= 1; k++) {
        const ty = Math.floor(p.y + k * shoulder);
        if (ty >= 0 && ty < h && tiles[ty * w + tx] === TILE.SPIKED) return true;
      }
    }
  }
  if ((blocked & 2) !== 0 && sy !== 0) {
    const ty = Math.floor(p.y + sy * probe);
    if (ty >= 0 && ty < h) {
      for (let k = -1; k <= 1; k++) {
        const tx = Math.floor(p.x + k * shoulder);
        if (tx >= 0 && tx < w && tiles[ty * w + tx] === TILE.SPIKED) return true;
      }
    }
  }
  return false;
}

/**
 * Put a saved floor's broken walls back (§4.13 "Saved runs"). Silent: no events, no score.
 * @param {SimState} state
 * @param {number[]} breaks tile indices
 * @returns {void}
 */
export function restoreBreaks(state, breaks) {
  const level = state.levelData;
  if (level === null || !Array.isArray(breaks)) return;
  const w = level.maze.width;
  for (let i = 0; i < breaks.length && i < DEEP.MAX_BREAKS; i++) {
    const idx = breaks[i];
    const tx = idx % w;
    breakWall(state, tx, (idx - tx) / w, 'pick', true);
  }
}
