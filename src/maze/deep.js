// @ts-check
/**
 * @file New Descent's stamped features (ARCHITECTURE.md §4.13): secret chambers behind cracked
 * walls, spiked walls, and the loose pickaxes that open a wall anywhere.
 *
 * `buildLevel` calls {@link placeDeepFeatures} **only when `params.deep` is present**, and main.js
 * adds that block only in New Descent — so a Classic Descent level never reaches this file and is
 * byte-identical to the one the same seed built before this file existed.
 *
 * ## Why this runs after validation and after population
 * - **After validation**, because the validator accepts FLOOR and WALL only, and rightly so: it
 *   proves the *generator's* output is a fully connected maze. A sealed chamber is, by definition,
 *   floor that cannot be reached — until the seal is broken, which the player can always do (the
 *   sword is never taken away). `Validation` therefore describes the maze with every seal open.
 * - **After population**, because the placement guarantee (§1) is a hard gate and the cheapest way
 *   to keep it is to be unable to touch it: a branch is only ever sealed when **no flask and no map
 *   scroll already stands in it**, so nothing the guarantee or the map depends on can end up behind
 *   a wall. A **gem** may: gems promise nothing, population puts them in dead ends first — refusing
 *   them left 36 of 40 first floors with no chamber at all — and a gem already lying there simply
 *   becomes part of the hoard. The chamber's own loot is added on the tiles population left empty.
 *
 * ## What a "chamber" is in a thick-wall maze
 * Every cell of the lattice is already carved, so there is no spare rock to hollow a room out of.
 * A chamber is instead the **blind end of a dead-end branch**: walk from a leaf tile toward the
 * first junction, and wall up one of the *gap* tiles on the way. What lies behind is a pocket of
 * one to `MAX_ROOM_CELLS` cells that the corridor outside gives no hint of — except the cracked
 * face, and the hole in the map where a corridor ought to be.
 *
 * Cost: O(tiles) for the three lookup masks plus O(leaves × MAX_ROOM_CELLS). Runs once per level,
 * in the worker, like the rest of population. Pure and Node-safe; deterministic per `(maze, seed)`.
 */

import { createRng } from '../core/rng.js';
import { TILE, DIR_COUNT, DIR_DX, DIR_DY } from './constants.js';

/** @typedef {import('../core/types.js').Maze} Maze */
/** @typedef {import('../core/types.js').Validation} Validation */
/** @typedef {import('../core/types.js').Item} Item */
/** @typedef {import('../core/types.js').ItemKind} ItemKind */
/** @typedef {import('../core/types.js').Torch} Torch */
/** @typedef {import('../core/types.js').DeepFeatures} DeepFeatures */

/**
 * How many of each feature a level asks for — `balance.deepParams(level)`.
 * @typedef {{secrets?:number, spikes?:number, picks?:number}} DeepParams
 */

/** Largest chamber, in cells. Four cells is seven tiles: room for the loot and a corner to hide it. */
export const MAX_ROOM_CELLS = 4;

/**
 * Smallest chamber the first pass accepts, in cells. Two cells is three tiles — a flask and two
 * more things. A second pass then takes **one-cell alcoves** for whatever is still owed: measured
 * over 200 first floors, holding out for two cells left 41 of them with no chamber at all (a 16×16
 * maze has few blind corridors that long), and an alcove with a pickaxe in it is a better secret
 * than no secret. One tile holds one thing: the pickaxe if this chamber gets one, else the flask.
 */
export const MIN_ROOM_CELLS = 2;

/** Tiles (Euclidean) around the start kept free of seals, spikes and loose pickaxes. */
export const DEEP_CLEAR_TILES = 6;

/**
 * Chance a chamber after the floor's **first** also holds a pickaxe: none.
 *
 * With 2–12 chambers a floor, a 35 % chance handed out 3.2–6.5 pickaxes against a carry cap of 3,
 * so the tool stopped being a find. One per floor, in the first chamber opened, keeps it one.
 */
export const LATER_PICK_CHANCE = 0;

/** Hard caps: anything larger is a caller bug (a NaN that floored to a huge number). */
const MAX_SECRETS = 64;
const MAX_SPIKES = 2048;
const MAX_PICKS = 16;

/** Random wall tiles tried per spiked wall asked for, so a dense maze cannot spin the loop. */
const SPIKE_TRIES = 48;

/**
 * Clamp a requested count to a whole number in `[0, max]`; junk reads as 0.
 * @param {unknown} v
 * @param {number} max
 * @returns {number}
 */
function count(v, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(max, Math.floor(n));
}

/**
 * Is this tile a passage in the maze **as generated**? A seal stamped a moment ago still counts:
 * the junction it hangs off must keep reading as a junction, or a second walk would pass straight
 * through it and nest one chamber inside another.
 * @param {number} t tile value
 * @returns {boolean}
 */
function isPassage(t) {
  return t === TILE.FLOOR || t === TILE.CRACKED;
}

/**
 * Number of orthogonal passage neighbours of an interior tile.
 * @param {Uint8Array} tiles
 * @param {number} width
 * @param {number} idx
 * @returns {number}
 */
function degree(tiles, width, idx) {
  let n = 0;
  if (isPassage(tiles[idx + 1])) n++;
  if (isPassage(tiles[idx - 1])) n++;
  if (isPassage(tiles[idx + width])) n++;
  if (isPassage(tiles[idx - width])) n++;
  return n;
}

/**
 * Fisher–Yates shuffle, in place.
 * @param {number[]} list
 * @param {import('../core/rng.js').Rng} rng
 * @returns {void}
 */
function shuffle(list, rng) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const t = list[i];
    list[i] = list[j];
    list[j] = t;
  }
}

/**
 * Stamp New Descent's features into a populated level.
 *
 * Mutates `maze.tiles` (seals become `TILE.CRACKED`, spiked walls `TILE.SPIKED`) and appends the
 * chambers' loot and the loose pickaxes to `items`. Existing items are never moved, removed or
 * re-numbered: a New Descent level's first `n` items are exactly the Classic level's `n` items.
 *
 * @param {Maze} maze a generated, validated maze — still FLOOR/WALL only
 * @param {Validation} validation its validation (the solution path keeps seals off the route)
 * @param {Item[]} items the populated items; appended to
 * @param {Torch[]} torches the placed sconces (a seal never swallows one, a spike never carries one)
 * @param {DeepParams|null|undefined} deep
 * @param {number} seed
 * @returns {DeepFeatures}
 */
export function placeDeepFeatures(maze, validation, items, torches, deep, seed) {
  /** @type {DeepFeatures} */
  const out = { seals: [], rooms: [], spikes: [] };
  if (!maze || !(maze.tiles instanceof Uint8Array) || !deep || typeof deep !== 'object') return out;
  const { width, height, tiles, start, exit } = maze;
  const total = width * height;
  if (tiles.length !== total || width < 5 || height < 5) return out;

  const wantSecrets = count(deep.secrets, MAX_SECRETS);
  const wantSpikes = count(deep.spikes, MAX_SPIKES);
  const wantPicks = count(deep.picks, MAX_PICKS);
  if (wantSecrets + wantSpikes + wantPicks === 0) return out;

  const rootSeed = Number.isFinite(Number(seed)) ? Number(seed) : 0;
  // Its own named fork: adding this file moved no draw of the maze, the items or the sconces.
  const rng = createRng(rootSeed).fork('deep');

  // ── One lookup mask (a single O(tiles) allocation, thrown away with the call) ──
  // 1 = on the solution path, 2 = carries an item, 4 = a sconce faces this floor tile,
  // 8 = a sconce is mounted on this wall tile, 16 = part of a chamber or its seal,
  // 32 = the item here is one that must stay reachable (a flask or the map scroll).
  const ON_PATH = 1;
  const HAS_ITEM = 2;
  const TORCH_FACED = 4;
  const TORCH_MOUNT = 8;
  const CLAIMED = 16;
  const KEEP_OPEN = 32;
  const mask = new Uint8Array(total);
  const path = validation && validation.path ? validation.path : null;
  if (path) for (let i = 0; i < path.length; i++) mask[path[i]] |= ON_PATH;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const idx = Math.floor(it.y) * width + Math.floor(it.x);
    if (idx >= 0 && idx < total) mask[idx] |= it.kind === 'gem' ? HAS_ITEM : HAS_ITEM | KEEP_OPEN;
  }
  for (let i = 0; i < torches.length; i++) {
    const t = torches[i];
    const face = (t.face | 0) & 3;
    const mount = t.y * width + t.x;
    const faced = (t.y + DIR_DY[face]) * width + (t.x + DIR_DX[face]);
    if (mount >= 0 && mount < total) mask[mount] |= TORCH_MOUNT;
    if (faced >= 0 && faced < total) mask[faced] |= TORCH_FACED;
  }
  const startIdx = start.y * width + start.x;
  const exitIdx = exit.y * width + exit.x;
  const clear2 = DEEP_CLEAR_TILES * DEEP_CLEAR_TILES;
  /** @param {number} idx @returns {boolean} */
  const nearStart = (idx) => {
    const dx = (idx % width) - start.x;
    const dy = Math.floor(idx / width) - start.y;
    return dx * dx + dy * dy < clear2;
  };

  // ── Leaves ──
  /** @type {number[]} */
  const leaves = [];
  for (let y = 1; y < height - 1; y += 2) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += 2) {
      const idx = row + x;
      if (tiles[idx] !== TILE.FLOOR || idx === startIdx || idx === exitIdx) continue;
      if (degree(tiles, width, idx) === 1) leaves.push(idx);
    }
  }
  shuffle(leaves, rng);

  // ── Secret chambers ──
  const branch = new Int32Array(MAX_ROOM_CELLS * 2 + 1);
  for (let pass = 0; pass < 2; pass++) {
    const minCells = pass === 0 ? MIN_ROOM_CELLS : 1;
    for (let li = 0; li < leaves.length && out.seals.length < wantSecrets; li++) {
      const leaf = leaves[li];
      // An alcove is one tile, and that tile has to be free for the thing it is going to hold.
      if (minCells === 1 && (mask[leaf] & HAS_ITEM) !== 0) continue;
      // Walk the blind corridor toward its junction: leaf cell, gap, cell, gap, …
      let n = 0;
      let prev = -1;
      let cur = leaf;
      while (n < branch.length) {
        // A tile the route, a flask, the scroll or another chamber already owns ends the clean run —
        // which may still be long enough to seal, so this is a stop and not a rejection.
        if ((mask[cur] & (ON_PATH | KEEP_OPEN | CLAIMED)) !== 0 || cur === startIdx || cur === exitIdx) break;
        if (n > 0 && degree(tiles, width, cur) > 2) break; // the junction: the branch ends before it
        branch[n++] = cur;
        let next = -1;
        for (let d = 0; d < DIR_COUNT; d++) {
          const ni = cur + DIR_DX[d] + DIR_DY[d] * width;
          if (ni !== prev && tiles[ni] === TILE.FLOOR) {
            next = ni;
            break;
          }
        }
        if (next < 0) break;
        prev = cur;
        cur = next;
      }
      // `branch[0..n)` alternates cell, gap, cell, …, so the seal of a k-cell chamber is the gap at
      // index 2k−1, and it has to be one of the tiles this walk actually inspected: index < n.
      const cellsAvail = Math.min(MAX_ROOM_CELLS, n >> 1);
      if (cellsAvail < minCells) continue;
      const cells = minCells + rng.int(cellsAvail - minCells + 1);
      const sealAt = cells * 2 - 1;
      const seal = branch[sealAt];
      if ((mask[seal] & TORCH_FACED) !== 0 || nearStart(seal)) continue;

      tiles[seal] = TILE.CRACKED;
      mask[seal] |= CLAIMED;
      out.seals.push(seal);
      for (let k = 0; k < sealAt; k++) {
        mask[branch[k]] |= CLAIMED;
        out.rooms.push(branch[k]);
      }

      // Loot, deepest free tile first: the flask, the pickaxe (always in the floor's first chamber),
      // gems. A gem population already left in here counts toward the hoard.
      const withPick = out.seals.length === 1 || rng.chance(LATER_PICK_CHANCE);
      let gems = 2 + rng.int(2);
      for (let k = 0; k < sealAt; k++) if ((mask[branch[k]] & HAS_ITEM) !== 0) gems--;
      // The pickaxe leads when there is one: in a one-tile alcove it is the only thing that fits.
      /** @type {ItemKind[]} */
      const loot = withPick ? ['pick', 'oil'] : ['oil'];
      for (let g = 0; g < gems; g++) loot.push('gem');
      for (let k = 0, li2 = 0; k < sealAt && li2 < loot.length; k++) {
        if ((mask[branch[k]] & HAS_ITEM) !== 0) continue;
        pushItem(items, mask, HAS_ITEM, loot[li2++], branch[k], width);
      }
    }
  }

  // ── Loose pickaxes: what is left of the shuffled leaves, off the route and away from the start ──
  let picks = 0;
  for (let li = 0; li < leaves.length && picks < wantPicks; li++) {
    const leaf = leaves[li];
    if ((mask[leaf] & (ON_PATH | HAS_ITEM | CLAIMED)) !== 0 || nearStart(leaf)) continue;
    pushItem(items, mask, HAS_ITEM, 'pick', leaf, width);
    picks++;
  }

  // ── Spiked walls ──
  const tries = wantSpikes * SPIKE_TRIES;
  for (let t = 0; t < tries && out.spikes.length < wantSpikes; t++) {
    const x = 1 + rng.int(width - 2);
    const y = 1 + rng.int(height - 2);
    const idx = y * width + x;
    if (tiles[idx] !== TILE.WALL || (mask[idx] & TORCH_MOUNT) !== 0 || nearStart(idx)) continue;
    // Buried in rock, or facing nothing but a seal: nobody could touch it, so it would be set dressing
    // for a wall no one sees. (FLOOR specifically — `degree` would count the seal as a passage.)
    if (
      tiles[idx + 1] !== TILE.FLOOR &&
      tiles[idx - 1] !== TILE.FLOOR &&
      tiles[idx + width] !== TILE.FLOOR &&
      tiles[idx - width] !== TILE.FLOOR
    ) {
      continue;
    }
    tiles[idx] = TILE.SPIKED;
    out.spikes.push(idx);
  }

  return out;
}

/**
 * Append one item on a tile and mark the tile taken.
 * @param {Item[]} items
 * @param {Uint8Array} mask
 * @param {number} bit
 * @param {ItemKind} kind
 * @param {number} idx
 * @param {number} width
 * @returns {void}
 */
function pushItem(items, mask, bit, kind, idx, width) {
  const x = idx % width;
  const y = (idx - x) / width;
  mask[idx] |= bit;
  items.push({ id: items.length, kind, x: x + 0.5, y: y + 0.5, taken: false });
}
