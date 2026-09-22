// @ts-check
/**
 * @file Pure simulation step logic (ARCHITECTURE.md §4.2) — movement, collision, pickups, fuel,
 * fog-of-war reveal, derived values and event emission.
 *
 * Everything here **mutates the store-owned `GameState` in place**. Nothing in this file creates an
 * object in the steady state: the only objects created are `GameEvent`s, and only on the frames
 * where something actually happens (a footstep every ~0.3 s, a pickup, a phase change). All vector
 * scratch lives in module-level typed arrays, reused across calls — safe because a step is a
 * single synchronous call and the game is single-threaded.
 *
 * That includes all **number boxing**, which is the easy one to miss. JS calls use a tagged
 * convention, so a non-integer passed as an argument to — or returned from — a function the compiler
 * does not inline becomes a fresh HeapNumber on every call. Two rules keep the step clear of it:
 * - the big per-step functions (`stepPlaying`, `stepAttract`, `moveCircle`, `hasLineOfSight`) are thin
 *   exported wrappers that park their floats in module-level `Float64Array` slots and call a body
 *   that reads them back, and the reducer hands `dt` over the same way (`stepDt`, set in the `tick`
 *   case itself — reading `a.dt` and passing it on measured 8 B/tick once that call site had gone
 *   megamorphic). `game.js` `clearEvents` empties `state.events` without releasing its backing store;
 * - every small float helper on the step path — `damp`, `wrapAngle`, `clamp01`, `mod`, `dist`,
 *   `dist2`, `smoothstep`, `clamp`, `Number.isFinite` — is **written out by hand**, bit for bit,
 *   rather than called. Whether such a call is inlined depends on what the JIT has already compiled,
 *   so the same code allocated 0 B/tick in a fresh process and 5–9 B/tick in one that had run other
 *   input shapes first: a guarantee that holds only in a fresh process is not a guarantee.
 * Measured by counting scavenges (`perf.alloc-probe.mjs`), over deliberately polluted type feedback,
 * with default flags and again with inlining switched off entirely: **a step allocates nothing while
 * turning in place** (0 B/tick both ways, against 203 B/tick without inlining before this) and
 * ~3 B/tick while walking, which is the footstep `GameEvent` itself (~28 B every ~18 ticks).
 * `perf.test.mjs` pins both, and separately proves that 100 000 steps retain nothing.
 *
 * ## Coordinate invariants
 * - World units are tiles; tile (tx,ty) spans [tx,tx+1)×[ty,ty+1) and its centre is (tx+.5, ty+.5).
 * - `angle` is radians, 0 = +x (east), π/2 = +y (south) — y grows downward, so the player's
 *   **right** vector is (−sin a, cos a) and **forward** is (cos a, sin a).
 * - Out-of-bounds tiles are treated as solid, so the body can never leave the map even if a maze
 *   arrives with an unsealed border.
 *
 * ## The collision guarantee
 * `moveCircle` is exact circle-vs-tile, resolved axis by axis, and sub-steps any displacement
 * longer than `PLAYER.MAX_SUBSTEP` (0.2 tiles). Since the body radius is 0.22 and every wall is a
 * full 1×1 block, a substep can neither cross a wall nor push the centre past a wall's mid-plane:
 * **tunnelling is impossible at any dt and any speed**, which `sim.test.mjs` asserts by brute force
 * over a matrix of angles, speeds and dt values.
 *
 * ## Cost per step is independent of the level's size (massive-maze invariant)
 * A level now carries up to ~820 items and a 257×257 tile grid, so nothing here may be O(items) or
 * O(tiles) per step:
 * - **Pickups** query a uniform bucket grid (`buildItemGrid`, built once per level in the
 *   `levelReady` reducer, flat `Int32Array`s reused across levels). The pickup capsule (the step's
 *   swept segment, ≤ 0.8 tiles, grown by the 0.75 radius) is at most 2.3 tiles across and a
 *   bucket is 4, so a step touches at most 2×2 buckets — a handful of items (3×3 with a rank-3 Gem
 *   Magnet's 2-tile reach, §4.9: still a constant).
 * - **Fog of war** probes at most `WORLD.REVEAL_BUDGET` tiles inside a fixed window (7×7, 11×11 with
 *   a maxed Cartographer — the budget does not grow with it, so neither does the probe cost).
 * - **`explored`** is allocated once per level (and reused from a pool across levels).
 * Everything else is O(1). `perf.test.mjs` pins this on real generated levels: a step on a 128×128
 * level with 819 items measured 0.68 µs against 0.64 µs for the old 6×6 level with six.
 */

import { TILE } from '../maze/constants.js';
import {
  TAU,
  angleDiff,
  clamp,
  clamp01,
  damp,
  dist2,
  mod,
  wrapAngle,
} from '../core/math.js';
import { createRng } from '../core/rng.js';
import {
  combatDt,
  installPrimitives,
  stepWeapon,
  isPlayerDead,
  healOnOil,
  startAttack,
  stepCombat,
  hurtPlayer,
} from './combat.js';
import { castWall, digWall, spikedContact, wallHit } from './deep.js';
import {
  ATTRACT,
  BOB,
  BUMP,
  CHALK,
  DEEP,
  FUEL,
  PLAYER,
  SCORE,
  SIPHON,
  WORLD,
  swayAt,
  BOON_CHOICES,
  boonCandidates,
  computePerks,
  gemScore,
  levelBonus,
  oilFuel,
  revealBudget,
} from './balance.js';

/** @typedef {import('../core/types.js').GameState} GameState */
/** @typedef {import('../core/types.js').Maze} Maze */
/** @typedef {import('../core/types.js').LevelData} LevelData */
/** @typedef {import('../core/types.js').Item} Item */
/** @typedef {import('../core/types.js').Phase} Phase */
/** @typedef {import('../core/types.js').Rng} Rng */
/** @typedef {import('../core/types.js').Perks} Perks */

/**
 * Perks with nothing unlocked, for a state built without a `perks` block (older fixtures, tools).
 * Frozen: the sim only ever reads it.
 * @type {Readonly<Perks>}
 */
const BASE_PERKS = Object.freeze(computePerks(null));

/**
 * Normalised per-step input. `stepPlaying` takes this rather than a raw `InputFrame` so every
 * field is guaranteed finite and in range (`game.js` does the coercion once per tick).
 * @typedef {Object} SimInput
 * @property {number} moveX   strafe −1..1 (right +)
 * @property {number} moveY   forward −1..1 (forward +)
 * @property {number} turn    keyboard/stick turn −1..1 (right +)
 * @property {number} lookDX  mouse/touch yaw delta in radians for this step
 * @property {boolean} [chalk] the `chalk` action was pressed this step (ARCHITECTURE.md §4.9)
 * @property {boolean} [attack] the `attack` action was pressed this step (New Descent, §4.11)
 * @property {boolean} [attackHeld] the sword button is still down (§4.11): the swing repeats
 * @property {boolean} [dig]   the `dig` action was pressed this step (the pickaxe, §4.13)
 * @property {boolean} [auto]  Auto Explore wrote this step's axes (§4.10): the torch burns at
 *   `AUTO_DRAIN_SCALE` — its calm pace over the walking pace — so oil per tile matches normal play
 */

/**
 * Internal, non-contract simulation scratch stored at `state.sim`.
 *
 * These are genuine pieces of simulation state (they must survive between steps and must be part
 * of the state for determinism), but they are implementation detail: no consumer outside
 * `src/state` reads them. See ARCHITECTURE.md §4.2 (sim scratch).
 * @typedef {Object} SimScratch
 * @property {number} turnVel      smoothed keyboard turn rate, rad/s
 * @property {number} bumpCd       seconds until another bump event may fire
 * @property {number} footCount    alternating footstep counter (0/1 → `foot`)
 * @property {boolean} lowFuelArmed true while the one-shot `lowFuel` event is still pending
 * @property {number} combo        consecutive gems inside `SCORE.COMBO_WINDOW`
 * @property {number} comboTimer   seconds left on the combo window
 * @property {number} revealCursor resume index for the budgeted fog-of-war reveal
 * @property {number} revealSeen   window slots the current reveal sweep has already visited
 * @property {number} revealX      player x when the last reveal sweep completed (−1e9: none yet)
 * @property {number} revealY      player y when the last reveal sweep completed
 * @property {number} runBestScore best score at the moment the run started (for `newBest`)
 * @property {number} drain        the level's fuel drain multiplier (`balance.drainRate` × Slow Wick)
 * @property {number} flaskBase    a flask's base value on this level (`oilFuel` of the base tank), or 0
 *   for "derive it from `run.fuelMax`" (a state installed without `levelReady`)
 * @property {number} spikeTick    seconds until a body still pressed into spikes is wounded again
 *   (§4.13); 0 whenever the body is not touching any
 * @property {number} tileHash     FNV-1a of the floor AS BUILT, taken by `levelReady` before any wall
 *   can be broken (§4.13) — the fingerprint a mid-level save must carry. 0 = not recorded
 * @property {number} scrollIdx    index of this level's map scroll in `levelData.items`, or −1
 * @property {boolean} attackHeld  the sword button is down this step (New Descent, §4.11)
 * @property {number} hitStop      seconds of impact freeze still owed (§4.11). While it is above
 *   zero the world does not advance — the renderer keeps drawing, so the held frame is the one
 *   carrying the hit flash and the sparks
 * @property {LevelData|null} gridFor the level the item grid was built for (identity check)
 * @property {number} gridW        item-grid buckets across
 * @property {number} gridH        item-grid buckets down
 * @property {Int32Array|null} gridStart  bucket → first slot in `gridItems`, length gridW*gridH+1
 * @property {Int32Array|null} gridItems  item indices, grouped by bucket
 * @property {Int32Array|null} gridCursor scratch used while filling `gridItems` (build only)
 * @property {Uint8Array|null} exploredPool grow-only backing store for `state.explored`
 * @property {boolean} atValid     attract camera has a valid target tile
 * @property {number} atTx         attract target tile x
 * @property {number} atTy         attract target tile y
 * @property {number} atFromX      attract previous tile x (never immediately backtracked into)
 * @property {number} atFromY      attract previous tile y
 * @property {number} atSway       attract idle-sway phase, seconds
 * @property {number} atTurnVel    attract camera's smoothed turn rate, rad/s
 * @property {number} atSpeed      attract camera's smoothed forward speed, tiles/s
 * @property {Rng|null} rng        attract-mode wander stream (seeded from the demo maze)
 * @property {import('./runsave.js').RunSave|null} resume  a saved run waiting for its level
 *   (`continueRun` sets it, the next `levelReady` in `loading` consumes it — §4.10)
 */

/**
 * A `GameState` carrying the simulation scratch. Structurally a `GameState`, so every consumer
 * typed against the contract accepts it; the sim uses this alias internally because it also reads
 * and writes `state.sim`.
 * @typedef {GameState & {sim: SimScratch}} SimState
 */

// ─── Module-level scratch (reused; never escapes a synchronous call) ─────────────────────────

/**
 * Collision I/O block for `moveCircleIO`: in [x, y, dx, dy, r], out [x, y, lostDx, lostDy].
 *
 * The hot paths pass their floats through this array instead of as call arguments on purpose. JS
 * calls use a tagged convention, so every non-integer argument to a function the compiler does not
 * inline (and `moveCircle` is far too big to inline) is boxed into a fresh HeapNumber on each call —
 * measured at 48–64 B per step, ~3–4 kB/s of garbage at 60 Hz, from this one call. Typed-array
 * slots are read back as raw doubles and cost nothing.
 * @type {Float64Array}
 */
const _move = new Float64Array(5);

/**
 * The current step's `dt`, handed to the step bodies through a typed-array slot rather than as a
 * call argument (see `_move`). Written and read within one synchronous call. Exported for the
 * reducer only (`game.js` writes it and calls `stepPlayingBody` / `stepAttractBody` directly, so
 * the value is never boxed whether or not the compiler inlines the public wrappers).
 * @type {Float64Array}
 */
export const stepDt = new Float64Array(1);
const _dt = stepDt;

/** Attract-mode candidate tiles, packed x,y pairs (≤ 4 candidates). @type {Int32Array} */
const _cand = new Int32Array(8);

/** Attract-mode candidate weights. @type {Int32Array} */
const _candW = new Int32Array(4);

/**
 * Longest per-axis displacement, in tiles, that `collectAround` will sweep. The real maximum is
 * `WALK_SPEED × SIM.MAX_DT` = 0.8; anything beyond this is a teleport (a test or tool
 * moving the player by hand) and is treated as a point test at the destination, which also keeps
 * the bucket box within 3×3 whatever `px/py` hold.
 */
const MAX_SWEEP = 1.5;

/**
 * Torch burn multiplier while Auto Explore drives (§4.10): its cruise (the title camera's
 * `ATTRACT.SPEED`) over the one walking speed, so a tile costs the same oil at either pace. Derived,
 * not typed, so retuning either speed keeps the flask chain honest.
 */
export const AUTO_DRAIN_SCALE = ATTRACT.SPEED / PLAYER.WALK_SPEED;

/** Bit returned by `moveCircle` when the x axis was blocked. */
const BLOCKED_X = 1;
/** Bit returned by `moveCircle` when the y axis was blocked. */
const BLOCKED_Y = 2;

// ─── Scratch lifecycle ───────────────────────────────────────────────────────────────────────

/**
 * Create the `state.sim` scratch block.
 * @returns {SimScratch}
 */
export function createSimScratch() {
  return {
    turnVel: 0,
    bumpCd: 0,
    footCount: 0,
    lowFuelArmed: true,
    combo: 0,
    comboTimer: 0,
    revealCursor: 0,
    revealSeen: 0,
    revealX: -1e9,
    revealY: -1e9,
    runBestScore: 0,
    drain: 1,
    flaskBase: 0,
    scrollIdx: -1,
    tileHash: 0,
    spikeTick: 0,
    attackHeld: false,
    hitStop: 0,
    gridFor: null,
    gridW: 0,
    gridH: 0,
    gridStart: null,
    gridItems: null,
    gridCursor: null,
    exploredPool: null,
    atValid: false,
    atTx: 0,
    atTy: 0,
    atFromX: 0,
    atFromY: 0,
    atSway: 0,
    atTurnVel: 0,
    atSpeed: 0,
    rng: null,
    resume: null,
  };
}

/**
 * Reset the per-level parts of the scratch. Called whenever a level is installed so nothing leaks
 * across levels (a pending low-fuel cue, a half-finished reveal sweep, a bump cooldown, an item
 * grid describing the level that just ended).
 *
 * The pooled buffers (`gridStart`/`gridItems`/`gridCursor`/`exploredPool`) are deliberately kept:
 * they are re-filled, not re-read, so a long run neither allocates nor grows.
 * @param {SimScratch} sim
 * @returns {void}
 */
export function resetSimScratch(sim) {
  sim.turnVel = 0;
  sim.bumpCd = 0;
  sim.footCount = 0;
  sim.lowFuelArmed = true;
  sim.combo = 0;
  sim.comboTimer = 0;
  sim.revealCursor = 0;
  sim.revealSeen = 0;
  sim.revealX = -1e9;
  sim.revealY = -1e9;
  sim.drain = 1;
  sim.flaskBase = 0;
  sim.scrollIdx = -1;
  sim.tileHash = 0;
  sim.spikeTick = 0;
  sim.attackHeld = false;
  sim.hitStop = 0;
  // Drops the reference to the previous level's data — and forces a rebuild before the next query.
  sim.gridFor = null;
  sim.gridW = 0;
  sim.gridH = 0;
  sim.atValid = false;
  sim.atSway = 0;
  sim.atTurnVel = 0;
  sim.atSpeed = 0;
}

// ─── Item lookup grid ────────────────────────────────────────────────────────────────────────

/**
 * Return an `Int32Array` of at least `length` entries, reusing `existing` when it is big enough.
 *
 * Grow-only pooling: a run that descends 30 levels allocates these buffers once each, at the size
 * of the largest level it reaches, instead of once per level.
 * @param {Int32Array|null} existing
 * @param {number} length
 * @returns {Int32Array}
 */
function ensureInt32(existing, length) {
  const n = Math.max(1, length | 0);
  if (existing !== null && existing.length >= n) return existing;
  return new Int32Array(n);
}

/**
 * Bucket index of an item, clamped into the grid.
 *
 * Non-finite coordinates land in bucket 0 rather than poisoning the index — a malformed item must
 * cost one wasted comparison per step, not corrupt the lookup for every other item.
 * @param {number} x item x in tiles
 * @param {number} y item y in tiles
 * @param {number} gw buckets across
 * @param {number} gh buckets down
 * @returns {number} 0 … gw*gh-1
 */
function bucketOf(x, y, gw, gh) {
  const cell = WORLD.ITEM_GRID_TILES;
  let bx = Math.floor(x / cell);
  let by = Math.floor(y / cell);
  if (!(bx >= 0)) bx = 0;
  else if (bx >= gw) bx = gw - 1;
  if (!(by >= 0)) by = 0;
  else if (by >= gh) by = gh - 1;
  return by * gw + bx;
}

/**
 * Build the uniform item lookup grid for the currently installed level.
 *
 * Called once per level from the `levelReady` reducer (and, defensively, the first time a step
 * finds the grid describing a different level). A counting sort over the items produces a CSR
 * layout — `gridStart[b] … gridStart[b+1]` are the slots of bucket `b` in `gridItems` — which is
 * two flat typed arrays, no per-bucket objects, and no allocation at all once the pools are big
 * enough. Taken items stay in the grid: the pickup pass skips them, and rebuilding on every pickup
 * would be exactly the O(items) work this replaces.
 *
 * @param {SimState} state
 * @returns {void}
 */
export function buildItemGrid(state) {
  const sim = state.sim;
  const level = state.levelData;
  sim.gridFor = level;
  if (level === null) {
    sim.gridW = 0;
    sim.gridH = 0;
    return;
  }
  const items = level.items;
  const n = Array.isArray(items) ? items.length : 0;
  const maze = level.maze;
  const cell = WORLD.ITEM_GRID_TILES;
  const gw = Math.max(1, Math.ceil(maze.width / cell));
  const gh = Math.max(1, Math.ceil(maze.height / cell));
  const buckets = gw * gh;
  sim.gridW = gw;
  sim.gridH = gh;

  const start = ensureInt32(sim.gridStart, buckets + 1);
  const cursor = ensureInt32(sim.gridCursor, buckets + 1);
  const order = ensureInt32(sim.gridItems, Math.max(1, n));
  sim.gridStart = start;
  sim.gridCursor = cursor;
  sim.gridItems = order;
  start.fill(0, 0, buckets + 1);
  if (n === 0) return;

  // Counts land at b+1 so the prefix sum turns them straight into start offsets.
  for (let i = 0; i < n; i++) {
    const it = items[i];
    start[bucketOf(it.x, it.y, gw, gh) + 1]++;
  }
  for (let b = 0; b < buckets; b++) start[b + 1] += start[b];
  cursor.set(start.subarray(0, buckets));
  for (let i = 0; i < n; i++) {
    const it = items[i];
    order[cursor[bucketOf(it.x, it.y, gw, gh)]++] = i;
  }
}

/**
 * Give `state.explored` a zeroed `Uint8Array` of exactly `length` bytes.
 *
 * Backed by a grow-only pool in the sim scratch, because the array is 66 kB on a 257×257 level and
 * a deep run installs one per level; the view handed out is always exactly `length` long, so every
 * consumer indexes it exactly as before. The caller owns the returned view only until the next
 * level is installed.
 * @param {SimState} state
 * @param {number} length tiles in the level (width × height)
 * @returns {Uint8Array} zeroed, length `length`
 */
export function allocExplored(state, length) {
  const n = Math.max(0, Math.floor(length));
  const sim = state.sim;
  let pool = sim.exploredPool;
  if (pool === null || pool.length < n) {
    pool = new Uint8Array(n);
    sim.exploredPool = pool;
    return pool;
  }
  pool.fill(0, 0, n);
  return pool.length === n ? pool : pool.subarray(0, n);
}

// ─── Phase ───────────────────────────────────────────────────────────────────────────────────

/**
 * Switch phase, reset `phaseTime` and emit the `phase` event. A no-op when already in `to`, so
 * callers can be idempotent without emitting spurious events.
 *
 * Lives here rather than in `game.js` so the sim can end a run without importing the reducer
 * (keeping the dependency edge one-way: game.js → sim.js).
 * @param {SimState} state
 * @param {Phase} to
 * @returns {boolean} true if the phase actually changed
 */
export function setPhase(state, to) {
  const from = state.phase;
  if (from === to) return false;
  state.phase = to;
  state.phaseTime = 0;
  state.events.push({ type: 'phase', from, to });
  return true;
}

// ─── Tile queries ────────────────────────────────────────────────────────────────────────────

/**
 * Is tile (tx,ty) solid? Out-of-bounds counts as solid (see file header), and any tile value that
 * is not `TILE.FLOOR` counts as solid, so a future tile id can never accidentally be walkable.
 * @param {Uint8Array} tiles row-major, length w*h
 * @param {number} w tile columns
 * @param {number} h tile rows
 * @param {number} tx integer tile column
 * @param {number} ty integer tile row
 * @returns {boolean}
 */
export function solidAt(tiles, w, h, tx, ty) {
  if (tx < 0 || ty < 0 || tx >= w || ty >= h) return true;
  return tiles[ty * w + tx] !== TILE.FLOOR;
}

// ─── Collision ───────────────────────────────────────────────────────────────────────────────

/**
 * Move a circle through the tile grid with wall sliding, and report what it lost to the walls.
 *
 * The move is split into substeps no longer than `PLAYER.MAX_SUBSTEP`; each substep resolves x
 * then y, and each axis is limited by the **exact** circle-vs-tile constraint:
 *
 * - a wall tile whose row spans the circle's centre limits the centre to `tx − r` (flat face);
 * - a wall tile offset by `d < r` in the other axis limits it to `tx − √(r² − d²)` (the corner),
 *   which is what makes the body round a convex corner smoothly instead of catching on it;
 * - a tile further than `r` away in the other axis does not constrain at all;
 * - and only tiles the body is approaching **from the correct side** constrain at all: a solid tile
 *   the centre is already level with belongs to the other axis, and applying this axis's
 *   constraint to it would shove the body back down the corridor it came from.
 *
 * Resolving x first with the old y and then y with the *new* x is what produces sliding: the
 * component into the wall is removed, the component along it survives.
 *
 * If the centre starts inside a solid tile (a level authored badly, or a teleport), the body is
 * allowed to move freely until it is out — failing open beats trapping the player forever. That
 * licence stops at the border: a centre that is *outside* the map is clamped back to the nearest
 * legal position and the move ends there, because out of bounds reads as solid everywhere and an
 * unconditional free move would never terminate (the body would drift away and never re-enter).
 *
 * This is the public, argument-passing form (ARCHITECTURE.md §4.2) for tools and tests. The sim's
 * own hot paths call `moveCircleIO`, which is the same solver with its floats passed through a typed
 * array so that a step boxes nothing (see `_move`).
 *
 * @param {Uint8Array} tiles row-major tile array
 * @param {number} w tile columns
 * @param {number} h tile rows
 * @param {number} x centre x (tiles)
 * @param {number} y centre y (tiles)
 * @param {number} dx requested displacement x (tiles)
 * @param {number} dy requested displacement y (tiles)
 * @param {number} r body radius (tiles); must be < 0.5 — see `PLAYER.RADIUS`
 * @param {Float64Array} out length ≥ 4; receives [newX, newY, lostDx, lostDy] (lost = requested
 *   minus achieved displacement, i.e. what the walls absorbed)
 * @returns {number} bitmask: 1 = x axis was blocked, 2 = y axis was blocked
 */
export function moveCircle(tiles, w, h, x, y, dx, dy, r, out) {
  const io = _moveArgs;
  io[0] = x;
  io[1] = y;
  io[2] = dx;
  io[3] = dy;
  io[4] = r;
  const blocked = moveCircleIO(tiles, w, h, io);
  out[0] = io[0];
  out[1] = io[1];
  out[2] = io[2];
  out[3] = io[3];
  return blocked;
}

/** Private I/O block for the argument-passing `moveCircle`, so it never clobbers `_move`. */
const _moveArgs = new Float64Array(5);

/**
 * `moveCircle` with its floats passed through `io` (see `_move` for why).
 * @param {Uint8Array} tiles row-major tile array
 * @param {number} w tile columns
 * @param {number} h tile rows
 * @param {Float64Array} io length ≥ 5. In: [x, y, dx, dy, r]. Out: [newX, newY, lostDx, lostDy]
 *   (slot 4 is left as it was)
 * @returns {number} bitmask: 1 = x axis was blocked, 2 = y axis was blocked
 */
function moveCircleIO(tiles, w, h, io) {
  const x = io[0];
  const y = io[1];
  const dx = io[2];
  const dy = io[3];
  const r = io[4];
  const out = io;
  let cx = x;
  let cy = y;
  let blocked = 0;

  const len = Math.sqrt(dx * dx + dy * dy);
  if (len === 0 || !Number.isFinite(len)) {
    out[0] = cx;
    out[1] = cy;
    out[2] = 0;
    out[3] = 0;
    return 0;
  }

  // Sub-step count: enough that no substep exceeds MAX_SUBSTEP, capped so a pathological dt costs
  // bounded work. If the cap binds, the displacement is scaled down instead of being taken in
  // unsafe jumps — a capped move is always preferable to a move through a wall.
  let n = Math.ceil(len / PLAYER.MAX_SUBSTEP);
  if (n < 1) n = 1;
  if (n > PLAYER.MAX_SUBSTEPS) n = PLAYER.MAX_SUBSTEPS;
  let sx = dx / n;
  let sy = dy / n;
  const sLen = len / n;
  if (sLen > PLAYER.MAX_SUBSTEP) {
    const k = PLAYER.MAX_SUBSTEP / sLen;
    sx *= k;
    sy *= k;
  }

  const r2 = r * r;

  for (let i = 0; i < n; i++) {
    const tcx = Math.floor(cx);
    const tcy = Math.floor(cy);
    // Escape hatch: a centre inside a wall has no valid resolution, so let it walk out.
    //
    // But `solidAt` reports every out-of-bounds tile as solid, so taken unconditionally the hatch
    // has no termination condition once the centre crosses the border: every tile it then stands on
    // is "solid", it free-moves for ever, and it can never come back — which silently breaks this
    // file's own coordinate invariant that the body can never leave the map. Measured before this
    // fix: a 1×1 all-wall map left the player at x = 1.24, off the world.
    //
    // So the hatch is only for being inside the map and inside rock. Outside the map there IS a
    // valid resolution — the nearest legal centre — so clamp to it and stop: failing open must not
    // mean failing outward.
    if (tcx < 0 || tcy < 0 || tcx >= w || tcy >= h) {
      const hiX = w - r;
      const hiY = h - r;
      cx = cx < r ? r : cx > hiX ? hiX : cx;
      cy = cy < r ? r : cy > hiY ? hiY : cy;
      // A map narrower than the body has no legal centre at all; the midpoint is the least wrong
      // answer and, unlike the clamp above, cannot land outside the map.
      if (hiX < r) cx = w * 0.5;
      if (hiY < r) cy = h * 0.5;
      blocked |= 3;
      break;
    }
    if (solidAt(tiles, w, h, tcx, tcy)) {
      cx += sx;
      cy += sy;
      continue;
    }

    // ── x axis (rows spanned by the body at the current y) ──
    if (sx !== 0) {
      const nx = cx + sx;
      const ty0 = Math.floor(cy - r);
      const ty1 = Math.floor(cy + r);
      if (sx > 0) {
        let lim = Infinity;
        const c0 = Math.floor(cx + r);
        const c1 = Math.floor(nx + r);
        for (let tx = c0; tx <= c1; tx++) {
          // Only tiles the body is approaching *from the west* constrain an eastward move; a solid
          // tile the centre already sits level with (or past) is the y axis's problem, and
          // applying the x constraint to it would shove the body backwards through the corridor.
          if (tx < cx) continue;
          for (let ty = ty0; ty <= ty1; ty++) {
            if (!solidAt(tiles, w, h, tx, ty)) continue;
            const d = cy < ty ? ty - cy : cy > ty + 1 ? cy - (ty + 1) : 0;
            if (d >= r) continue;
            const l = tx - Math.sqrt(r2 - d * d);
            if (l < lim) lim = l;
          }
        }
        if (nx > lim) {
          cx = lim;
          blocked |= BLOCKED_X;
        } else {
          cx = nx;
        }
      } else {
        let lim = -Infinity;
        const c0 = Math.floor(cx - r);
        const c1 = Math.floor(nx - r);
        for (let tx = c0; tx >= c1; tx--) {
          if (tx + 1 > cx) continue; // approached from the east only — see the eastward branch
          for (let ty = ty0; ty <= ty1; ty++) {
            if (!solidAt(tiles, w, h, tx, ty)) continue;
            const d = cy < ty ? ty - cy : cy > ty + 1 ? cy - (ty + 1) : 0;
            if (d >= r) continue;
            const l = tx + 1 + Math.sqrt(r2 - d * d);
            if (l > lim) lim = l;
          }
        }
        if (nx < lim) {
          cx = lim;
          blocked |= BLOCKED_X;
        } else {
          cx = nx;
        }
      }
    }

    // ── y axis (columns spanned by the body at the *resolved* x) ──
    if (sy !== 0) {
      const ny = cy + sy;
      const tx0 = Math.floor(cx - r);
      const tx1 = Math.floor(cx + r);
      if (sy > 0) {
        let lim = Infinity;
        const r0 = Math.floor(cy + r);
        const r1 = Math.floor(ny + r);
        for (let ty = r0; ty <= r1; ty++) {
          if (ty < cy) continue; // approached from the north only — see the eastward branch
          for (let tx = tx0; tx <= tx1; tx++) {
            if (!solidAt(tiles, w, h, tx, ty)) continue;
            const d = cx < tx ? tx - cx : cx > tx + 1 ? cx - (tx + 1) : 0;
            if (d >= r) continue;
            const l = ty - Math.sqrt(r2 - d * d);
            if (l < lim) lim = l;
          }
        }
        if (ny > lim) {
          cy = lim;
          blocked |= BLOCKED_Y;
        } else {
          cy = ny;
        }
      } else {
        let lim = -Infinity;
        const r0 = Math.floor(cy - r);
        const r1 = Math.floor(ny - r);
        for (let ty = r0; ty >= r1; ty--) {
          if (ty + 1 > cy) continue; // approached from the south only — see the eastward branch
          for (let tx = tx0; tx <= tx1; tx++) {
            if (!solidAt(tiles, w, h, tx, ty)) continue;
            const d = cx < tx ? tx - cx : cx > tx + 1 ? cx - (tx + 1) : 0;
            if (d >= r) continue;
            const l = ty + 1 + Math.sqrt(r2 - d * d);
            if (l > lim) lim = l;
          }
        }
        if (ny < lim) {
          cy = lim;
          blocked |= BLOCKED_Y;
        } else {
          cy = ny;
        }
      }
    }
  }

  out[0] = cx;
  out[1] = cy;
  out[2] = x + dx - cx;
  out[3] = y + dy - cy;
  return blocked;
}

// ─── Line of sight ───────────────────────────────────────────────────────────────────────────

/**
 * Grid line-of-sight between two world points (Amanatides & Woo DDA).
 *
 * A tile blocks sight only if it is entered *strictly before* the destination tile, so a wall can
 * see itself — that is what lets the minimap reveal the wall faces of a lit corridor. Allocation
 * free; the step count is bounded by `WORLD.LOS_MAX_CELLS` as a safety valve (the geometry can
 * never reach it for a 3-tile radius, but a NaN input must not spin).
 *
 * @param {Uint8Array} tiles row-major tile array
 * @param {number} w tile columns
 * @param {number} h tile rows
 * @param {number} x0 eye x (tiles)
 * @param {number} y0 eye y (tiles)
 * @param {number} x1 target x (tiles)
 * @param {number} y1 target y (tiles)
 * @returns {boolean} true when nothing solid lies strictly between the two tiles
 */
export function hasLineOfSight(tiles, w, h, x0, y0, x1, y1) {
  // Tiny wrapper so the compiler inlines it; the floats reach the body unboxed (see `_move`).
  const io = _los;
  io[0] = x0;
  io[1] = y0;
  io[2] = x1;
  io[3] = y1;
  return lineOfSightIO(tiles, w, h, io);
}

/**
 * Line-of-sight scratch for `hasLineOfSight`: [x0, y0, x1, y1].
 * @type {Float64Array}
 */
const _los = new Float64Array(4);

/**
 * The body of `hasLineOfSight`, reading its endpoints from `io`.
 * @param {Uint8Array} tiles
 * @param {number} w
 * @param {number} h
 * @param {Float64Array} io [x0, y0, x1, y1]
 * @returns {boolean}
 */
function lineOfSightIO(tiles, w, h, io) {
  const x0 = io[0];
  const y0 = io[1];
  const x1 = io[2];
  const y1 = io[3];
  let tx = Math.floor(x0);
  let ty = Math.floor(y0);
  const gx = Math.floor(x1);
  const gy = Math.floor(y1);
  if (tx === gx && ty === gy) return true;

  const dx = x1 - x0;
  const dy = y1 - y0;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;

  const stepX = dx > 0 ? 1 : -1;
  const stepY = dy > 0 ? 1 : -1;
  // Ray parameter t runs 0 → 1 over the segment; tDelta is t per tile crossed on that axis.
  const tDeltaX = dx !== 0 ? 1 / Math.abs(dx) : Infinity;
  const tDeltaY = dy !== 0 ? 1 / Math.abs(dy) : Infinity;
  let tMaxX = dx !== 0 ? (dx > 0 ? tx + 1 - x0 : x0 - tx) * tDeltaX : Infinity;
  let tMaxY = dy !== 0 ? (dy > 0 ? ty + 1 - y0 : y0 - ty) * tDeltaY : Infinity;

  for (let guard = 0; guard < WORLD.LOS_MAX_CELLS; guard++) {
    if (tMaxX < tMaxY) {
      if (tMaxX > 1) return true; // segment ends before the next crossing
      tx += stepX;
      tMaxX += tDeltaX;
    } else {
      if (tMaxY > 1) return true;
      ty += stepY;
      tMaxY += tDeltaY;
    }
    if (tx === gx && ty === gy) return true;
    if (solidAt(tiles, w, h, tx, ty)) return false;
  }
  return false;
}

// ─── Fog of war ──────────────────────────────────────────────────────────────────────────────

/**
 * Reveal the tiles the player can currently see, within `WORLD.REVEAL_RADIUS`.
 *
 * Only *unexplored* tiles are probed, so once an area is known the pass costs one array read per
 * tile in the window. The number of line-of-sight probes per step is capped by
 * `WORLD.REVEAL_BUDGET`; the cursor remembers where the sweep stopped so no tile is starved.
 *
 * **The cost is the same on a 257×257 maze as on a 13×13 one**: the window is
 * `(2·REVEAL_RADIUS+1)² = 49` tiles wide whatever the map measures, so the loop below runs at most
 * 49 times and performs at most `REVEAL_BUDGET` (24) DDA probes, each of them bounded by
 * `WORLD.LOS_MAX_CELLS`. The only size-dependent quantity is the `explored` array itself, which is
 * allocated once per level by `allocExplored` in the `levelReady` reducer — never here.
 * @param {SimState} state
 * @returns {void}
 */
export function revealAround(state) {
  const level = state.levelData;
  const explored = state.explored;
  if (level === null || explored === null) return;
  const maze = level.maze;
  const w = maze.width;
  const h = maze.height;
  const tiles = maze.tiles;
  const px = state.player.x;
  const py = state.player.y;
  // Cartographer widens the window (at most 11×11). The probe budget grows only slightly with it: a
  // budget scaled to the window doubled the step cost at rank 2, and the rolling cursor fills the
  // wider ring within a few steps anyway.
  const perks = state.perks || BASE_PERKS;
  const R = perks.reveal > WORLD.REVEAL_RADIUS ? perks.reveal : WORLD.REVEAL_RADIUS;

  // Always know the tile you are standing on, even if it somehow fails the LOS probe.
  const ownX = Math.floor(px);
  const ownY = Math.floor(py);
  if (ownX >= 0 && ownY >= 0 && ownX < w && ownY < h) explored[ownY * w + ownX] = 1;

  // A completed sweep from (nearly) here has already seen everything there is to see: the tiles still
  // dark in the window are behind walls, and probing them again every step was most of the step's
  // cost with a maxed Cartographer (2.0× base). Re-sweep once the player has moved a twelfth of the
  // reveal radius (a quarter tile at the base radius of 3): a wider window's rim moves no faster.
  const sim = state.sim;
  if (sim.revealCursor === 0 && sim.revealSeen === 0) {
    const mx = px - sim.revealX;
    const my = py - sim.revealY;
    const gate = R / 12;
    if (mx * mx + my * my < gate * gate) return;
  }

  const x0 = Math.max(0, Math.floor(px - R));
  const x1 = Math.min(w - 1, Math.floor(px + R));
  const y0 = Math.max(0, Math.floor(py - R));
  const y1 = Math.min(h - 1, Math.floor(py + R));
  const span = x1 - x0 + 1;
  const total = span * (y1 - y0 + 1);
  if (total <= 0) return;

  const r2 = R * R;
  let budget = R === WORLD.REVEAL_RADIUS ? WORLD.REVEAL_BUDGET : revealBudget(R);
  let cursor = sim.revealCursor;
  if (!(cursor >= 0) || cursor >= total) cursor = 0;
  // A sweep spans steps: it is complete once every slot of the window has been visited, however many
  // steps that took. Counting only a sweep that finished inside one step's budget meant a window with
  // more hidden tiles than the budget (any Cartographer window in a twisty maze) never completed,
  // and so was re-probed on every step for ever.
  let seen = sim.revealSeen;
  if (!(seen >= 0) || seen >= total) seen = 0;
  const remaining = total - seen;

  for (let k = 0; k < remaining; k++) {
    let i = cursor + k;
    if (i >= total) i -= total;
    const tx = x0 + (i % span);
    const ty = y0 + ((i / span) | 0);
    const idx = ty * w + tx;
    if (explored[idx] !== 0) continue;
    const ddx = tx + 0.5 - px;
    const ddy = ty + 0.5 - py;
    if (ddx * ddx + ddy * ddy > r2) continue;
    if (budget <= 0) {
      sim.revealCursor = i; // resume here next step
      sim.revealSeen = seen + k;
      return;
    }
    budget--;
    // The unboxed form (see `_move`): a tile that is in range but hidden is re-probed every step,
    // so boxing four doubles per probe here was up to ~100 B of garbage per step.
    _los[0] = px;
    _los[1] = py;
    _los[2] = tx + 0.5;
    _los[3] = ty + 0.5;
    if (lineOfSightIO(tiles, w, h, _los)) explored[idx] = 1;
  }
  sim.revealCursor = 0;
  sim.revealSeen = 0;
  sim.revealX = px;
  sim.revealY = py;
}

// ─── Pickups ─────────────────────────────────────────────────────────────────────────────────

/**
 * Collect every item whose centre is within `WORLD.PICKUP_RADIUS` of the segment the player's
 * centre travelled this step (`player.px,py` → `player.x,y`; ARCHITECTURE.md §4.8).
 *
 * Testing the swept segment rather than only the end point means a long step (walking at the
 * `SIM.MAX_DT` clamp covers 0.8 tiles) cannot hop over an item. The segment is a chord between two
 * positions the collision solver produced, so it cannot reach through a wall either: an item behind
 * a one-tile wall is ≥ 1.72 from both end points, and a chord no longer than 0.8 between them stays
 * ≥ √(1.72² − 0.4²) ≈ 1.67 from it — more than twice the radius. The Gem Magnet's wider reach is
 * the one exception that could, which is why it also requires line of sight.
 *
 * Only the buckets overlapping the capsule's bounding box are visited (2×2 at most, 3×3 with the
 * Gem Magnet), so the cost does not
 * depend on how many items the level holds — the difference between a 6×6 level with 4 items and a
 * 128×128 level with 820. The grid is built by `buildItemGrid`; if it describes a different level
 * (a consumer swapped `levelData` without going through the reducer) it is rebuilt once here rather
 * than silently missing every pickup.
 *
 * Allocation free apart from the `pickup` events it emits, which only happen on the frames where
 * something is actually collected.
 * @param {SimState} state must be in `playing` with `levelData` installed
 * @returns {void}
 */
function collectAround(state) {
  const level = state.levelData;
  if (level === null) return;
  const sim = state.sim;
  if (sim.gridFor !== level) buildItemGrid(state);
  const start = sim.gridStart;
  const order = sim.gridItems;
  const gw = sim.gridW;
  const gh = sim.gridH;
  if (start === null || order === null || gw === 0 || gh === 0) return;

  const items = level.items;
  const p = state.player;
  // A non-finite position would clamp to the whole grid below and turn this into the O(items) scan
  // the grid exists to avoid. It cannot happen (the reducer sanitises input and `moveCircle` only
  // returns finite values), which is exactly why the guard is one comparison rather than a fix-up.
  // `v - v === 0` is `Number.isFinite` without a builtin call, which boxed both coordinates once
  // the call site's feedback had gone polymorphic (see stepPlayingBody).
  const x1 = p.x;
  const y1 = p.y;
  if (!(x1 - x1 === 0) || !(y1 - y1 === 0)) return;
  // Segment start = where this step began (`stepPlayingBody` snapshots px/py before moving). A
  // non-finite or implausibly distant snapshot degrades to the plain disc test at the end point, so
  // the bounding box below can never grow into a scan of the whole grid.
  let x0 = p.px;
  let y0 = p.py;
  if (!(Math.abs(x1 - x0) <= MAX_SWEEP) || !(Math.abs(y1 - y0) <= MAX_SWEEP)) {
    x0 = x1;
    y0 = y1;
  }
  const sx = x1 - x0;
  const sy = y1 - y0;
  const len2 = sx * sx + sy * sy;
  // The Gem Magnet (§4.9) widens the capsule for gems only, to at most 2 tiles: with a walking step
  // of at most 0.8 tiles the box below spans at most 3×3 buckets, still a constant.
  const perks = state.perks || BASE_PERKS;
  const pickR = WORLD.PICKUP_RADIUS;
  const magnetR = perks.magnet > pickR ? perks.magnet : pickR;
  const r = magnetR;
  const pr2 = pickR * pickR;
  const mr2 = magnetR * magnetR;
  const maze = level.maze;
  const cell = WORLD.ITEM_GRID_TILES;

  // The capsule's bounding box in bucket coordinates: 2×2 buckets at most, 3×3 with the magnet.
  let bx0 = Math.floor(((x0 < x1 ? x0 : x1) - r) / cell);
  let bx1 = Math.floor(((x0 < x1 ? x1 : x0) + r) / cell);
  let by0 = Math.floor(((y0 < y1 ? y0 : y1) - r) / cell);
  let by1 = Math.floor(((y0 < y1 ? y1 : y0) + r) / cell);
  if (!(bx0 >= 0)) bx0 = 0;
  if (!(by0 >= 0)) by0 = 0;
  if (!(bx1 < gw)) bx1 = gw - 1;
  if (!(by1 < gh)) by1 = gh - 1;

  for (let by = by0; by <= by1; by++) {
    const row = by * gw;
    for (let bx = bx0; bx <= bx1; bx++) {
      const b = row + bx;
      const to = start[b + 1];
      for (let k = start[b]; k < to; k++) {
        const it = items[order[k]];
        if (it === undefined || it.taken) continue;
        // Written as "not inside" rather than "outside" so a NaN distance REJECTS. An item with
        // non-finite coordinates is filed into bucket 0 by `bucketOf` — tiles 0…3 × 0…3, which is
        // where the player spawns — and `NaN > pr2` is false, so the old form auto-collected it on
        // the first frame of the level. Same comparison count, opposite answer for garbage.
        // Closest point on the segment: t = clamp(((item − start) · seg) / |seg|², 0, 1). A NaN t
        // (garbage item, or a zero-length step) falls to 0, and the distance below is then NaN for
        // a garbage item — still rejected — or the plain end-point distance for a still player.
        const ix = it.x;
        const iy = it.y;
        let t = len2 > 0 ? ((ix - x0) * sx + (iy - y0) * sy) / len2 : 0;
        if (!(t > 0)) t = 0;
        else if (t > 1) t = 1;
        const cx = ix - (x0 + sx * t);
        const cy = iy - (y0 + sy * t);
        const d2 = cx * cx + cy * cy;
        if (!(d2 <= pr2)) {
          // Outside plain reach: only a gem inside the magnet's reach that the player can actually
          // see is pulled in, never one through a wall. Distance is taken from the swept segment but
          // sight from where the step ended: the stricter test, since that is where the player is.
          if (it.kind !== 'gem' || !(d2 <= mr2)) continue;
          _los[0] = x1;
          _los[1] = y1;
          _los[2] = ix;
          _los[3] = iy;
          if (!lineOfSightIO(maze.tiles, maze.width, maze.height, _los)) continue;
        }
        takeItem(state, it);
      }
    }
  }
}

/**
 * Apply one item pickup: score a gem, refill the torch from a flask, or unlock the map.
 * @param {SimState} state
 * @param {Item} it the item under the player (not yet taken)
 * @returns {void}
 */
function takeItem(state, it) {
  const run = state.run;
  const sim = state.sim;
  if (it.kind === 'map') {
    // The level's hidden map scroll (ARCHITECTURE.md §4.8): always taken, unlocks the map, and is
    // worth nothing — no score, no combo, never part of `gemsTotal`.
    it.taken = true;
    run.mapFound = true;
    state.events.push({ type: 'pickup', kind: 'map', x: it.x, y: it.y, value: 0 });
    return;
  }
  if (it.kind === 'pick') {
    // A pickaxe (§4.13). Left on the floor when the player already carries all they can, exactly
    // as a flask is left by a full tank — walking past it again later still works.
    if (run.picks >= DEEP.MAX_PICKS) return;
    it.taken = true;
    run.picks++;
    state.events.push({ type: 'pickup', kind: 'pick', x: it.x, y: it.y, value: 1 });
    return;
  }
  if (it.kind === 'gem') {
    it.taken = true;
    run.gems++;
    // Every gem also goes into the persisted purse the Shrine spends (§4.9), Appraiser-weighted.
    const progress = state.progress;
    if (progress) progress.purse += (state.perks || BASE_PERKS).gemPurse;
    const value = gemScore(state.level);
    run.score += value;
    // Combo is a display statistic only — §1 pins the score formula, so it must not multiply.
    sim.combo = sim.comboTimer > 0 ? sim.combo + 1 : 1;
    sim.comboTimer = SCORE.COMBO_WINDOW;
    if (sim.combo > run.bestCombo) run.bestCombo = sim.combo;
    state.events.push({ type: 'pickup', kind: 'gem', x: it.x, y: it.y, value });
    return;
  }
  // An unknown kind is data corruption, not an oil flask. Defaulting to oil here would hand a free
  // refuel to any malformed item that reached the level (`{}` used to be treated as a flask).
  if (it.kind !== 'oil') return;
  // Walking over a flask tops the tank off whenever it has room (`FUEL.OIL_MIN_ROOM`); the over-fill
  // is lost. Only a brim-full tank leaves the flask on the floor — refusing a flask the player can
  // see they want read as a bug in playtesting.
  const perks = state.perks || BASE_PERKS;
  // The flask is priced off the level's BASE tank, so Reservoir and Rich Oil stack additively
  // rather than a bigger tank also silently inflating every flask (§4.9).
  const gain = (sim.flaskBase > 0 ? sim.flaskBase : oilFuel(run.fuelMax)) * perks.oilMult;
  const cap = perks.siphonCap;
  const reserve = run.reserve > 0 ? run.reserve : 0;
  // A brim-full tank still takes a flask while the Siphon reserve has real room for it — a quarter
  // of the flask at least, so a nearly full reserve does not waste most of a flask to store a sip.
  if (run.fuelMax - run.fuel < FUEL.OIL_MIN_ROOM && !(cap > 0 && cap - reserve >= Math.max(FUEL.OIL_MIN_ROOM, gain * 0.25))) return;
  it.taken = true;
  const before = run.fuel;
  const filled = run.fuel + gain;
  run.fuel = Math.min(run.fuelMax, filled);
  if (cap > 0 && filled > run.fuelMax) run.reserve = Math.min(cap, reserve + (filled - run.fuelMax));
  // The refuel tally is a per-level statistic (§3 RunStats): on a labyrinth that takes 7–22 flasks
  // to cross, "how many times did I refill" is the number that describes the level.
  run.refuels++;
  // New Descent (§4.11): a flask mends as well as refuels, so the placement guarantee of §1 is also
  // the promise that the floor can be survived. A no-op in Classic Descent.
  healOnOil(state);
  state.events.push({ type: 'pickup', kind: 'oil', x: it.x, y: it.y, value: run.fuel - before });
}

// ─── Derived values ──────────────────────────────────────────────────────────────────────────

/**
 * Recompute `state.derived` (consumed by renderer, HUD and audio).
 *
 * `exitDist` is `Infinity` when no level is loaded — an honest "unknown" that a consumer can test
 * with `Number.isFinite` instead of a magic distance.
 * @param {SimState} state
 * @returns {void}
 */
export function updateDerived(state) {
  const d = state.derived;
  const level = state.levelData;
  // Scroll Sense (§4.9): proximity to this level's unfound scroll, one distance to a cached index.
  let sense = 0;
  const perks = state.perks || BASE_PERKS;
  if (level !== null && perks.scrollSense > 0 && !state.run.mapFound && state.sim.scrollIdx >= 0) {
    const scroll = level.items[state.sim.scrollIdx];
    if (scroll !== undefined && !scroll.taken) {
      const sdx = scroll.x - state.player.x;
      const sdy = scroll.y - state.player.y;
      const sd = Math.sqrt(sdx * sdx + sdy * sdy);
      sense = sd < perks.scrollSense ? 1 - sd / perks.scrollSense : 0;
    }
  }
  d.scrollSense = sense;
  if (level !== null) {
    const ex = level.maze.exit.x + 0.5;
    const ey = level.maze.exit.y + 0.5;
    // `dist` and `smoothstep`, written out so no double crosses a call boundary (see stepPlayingBody).
    const edx = ex - state.player.x;
    const edy = ey - state.player.y;
    const exitDist = Math.sqrt(edx * edx + edy * edy);
    d.exitDist = exitDist;
    // Reversed edges: 0 at NEAR_EXIT_RANGE tiles away, 1 once standing on the portal.
    const nt = (exitDist - WORLD.NEAR_EXIT_RANGE) / (WORLD.EXIT_RADIUS - WORLD.NEAR_EXIT_RANGE);
    const nc = !(nt >= 0) ? 0 : nt > 1 ? 1 : nt;
    d.nearExit = nc * nc * (3 - 2 * nc);
  } else {
    d.exitDist = Infinity;
    d.nearExit = 0;
  }
  const run = state.run;
  d.lowFuel = run.fuelMax > 0 && run.fuel <= run.fuelMax * FUEL.LOW_FRACTION;
  // `threat` is owned by `combat.js` and only ever written there; Classic Descent never runs that
  // code, so it is pinned to 0 here rather than left holding whatever a previous combat run left.
  if (state.mode !== 'combat') d.threat = 0;
}

// ─── Placement ───────────────────────────────────────────────────────────────────────────────

/**
 * Put the player on the maze start tile, facing the first open neighbour (E, S, W, N order) so the
 * first frame never looks into a wall. Clears velocity, bob and shake, and syncs the interpolation
 * snapshot so the renderer does not lerp across the teleport.
 * @param {SimState} state must have `levelData`
 * @returns {void}
 */
export function placePlayerAtStart(state) {
  const level = state.levelData;
  if (level === null) return;
  const maze = level.maze;
  const sx = Math.floor(maze.start.x);
  const sy = Math.floor(maze.start.y);
  const p = state.player;
  p.x = sx + 0.5;
  p.y = sy + 0.5;
  p.vx = 0;
  p.vy = 0;
  p.bob = 0;
  p.bobAmp = 0;
  p.shake = 0;

  // E, S, W, N — matches DIR_* in maze/constants.js.
  let angle = 0;
  const w = maze.width;
  const h = maze.height;
  const tiles = maze.tiles;
  if (!solidAt(tiles, w, h, sx + 1, sy)) angle = 0;
  else if (!solidAt(tiles, w, h, sx, sy + 1)) angle = Math.PI / 2;
  else if (!solidAt(tiles, w, h, sx - 1, sy)) angle = Math.PI;
  else if (!solidAt(tiles, w, h, sx, sy - 1)) angle = -Math.PI / 2;
  p.angle = angle;

  p.px = p.x;
  p.py = p.y;
  p.pangle = p.angle;
}

// ─── Run bookkeeping ─────────────────────────────────────────────────────────────────────────

/**
 * Fold the current run into `state.best`.
 *
 * `best.level` means **the deepest level reached** (the level the run was on when it was folded
 * in), not the deepest level cleared: dying on level 4 after clearing level 3 records 4, the same
 * as clearing level 4. That matches what the menus show ("DEPTH") and is pinned in `game.test.mjs`.
 * It is called on a level clear, on game over, and when a run is abandoned from pause, so a quit
 * never throws away points already earned. Idempotent: folding the same run twice changes nothing.
 *
 * `newBest` is measured against the best recorded **when the run started** (`sim.runBestScore`),
 * not against the live record — otherwise a mid-run update (level complete) would make the
 * game-over banner claim "no new best" for a run that beat the record several levels earlier.
 * @param {SimState} state
 * @returns {boolean} true if this run has beaten the record it started with
 */
export function recordBest(state) {
  const run = state.run;
  const best = state.best;
  if (run.score > best.score) best.score = run.score;
  if (state.level > best.level) best.level = state.level;
  return run.score > state.sim.runBestScore;
}

/**
 * End the level successfully: award the clear bonus (ARCHITECTURE.md §1) and move to
 * `levelComplete`. Used by the exit check and by the `debugWin` action.
 * @param {SimState} state
 * @returns {void}
 */
export function completeLevel(state) {
  const run = state.run;
  const bonus = levelBonus(state.level, run.fuel);
  run.levelScore = bonus;
  run.score += bonus;
  recordBest(state);
  openBoonOffer(state);
  const p = state.player;
  p.vx = 0;
  p.vy = 0;
  setPhase(state, 'levelComplete');
  state.events.push({ type: 'levelComplete', level: state.level, bonus });
}

/**
 * Offer a boon for this clear when it is a depth no boon has been claimed for yet and something is
 * still below its max rank (ARCHITECTURE.md §4.9). Up to `BOON_CHOICES` distinct unlocks, drawn from a
 * stream forked on the run seed and the level, so a replayed run is offered the same three.
 * Allocates a small id array once per level clear.
 * @param {SimState} state
 * @returns {void}
 */
function openBoonOffer(state) {
  const offer = state.offer;
  const progress = state.progress;
  if (!offer || !progress) return;
  offer.open = false;
  if (state.level <= progress.boonLevel) return;
  const pool = boonCandidates(progress);
  if (pool.length === 0) return;
  const rng = createRng(state.seed >>> 0).fork('boon' + state.level);
  rng.shuffle(pool);
  offer.ids = pool.slice(0, BOON_CHOICES);
  offer.level = state.level;
  offer.open = true;
}

/**
 * End the run: record the best score and move to `gameOver`.
 *
 * A dead torch and a dead player deliberately share this one path (§4.11), so the score, the record
 * and the saved run cannot behave differently depending on what killed you. `cause` is the one thing
 * that must differ: it is the sentence the end screen puts on the run, and the screen told a player
 * killed by a crawler that their torch had gone out.
 *
 * @param {SimState} state
 * @param {import('../core/types.js').EndCause} [cause] `'torch'` (default) or `'slain'`
 * @returns {void}
 */
export function endRun(state, cause) {
  const newBest = recordBest(state);
  const p = state.player;
  p.vx = 0;
  p.vy = 0;
  // Anything that is not an explicit `'slain'` is the torch: an older caller, a tool, or the fuel
  // path itself. The torch is the game's clock, so it is also the right default.
  const end = cause === 'slain' ? 'slain' : 'torch';
  state.run.endCause = end;
  setPhase(state, 'gameOver');
  state.events.push({ type: 'gameOver', score: state.run.score, newBest, cause: end });
}

// ─── The playing step ────────────────────────────────────────────────────────────────────────

/**
 * Advance one fixed simulation step of gameplay.
 *
 * Order matters and is deliberate: aim → velocity → collide → bob → pickups → fuel → reveal →
 * exit → fuel-out → derived.
 * - The reveal runs before the exit test, so the tile the player is standing on when the level ends
 *   is already on the minimap for the summary screen.
 * - The exit is tested *before* the fuel-out test, so arriving on the very frame the torch dies is
 *   a win, not a loss.
 * - Pickups run *before* the drain, so a flask collected on the frame the torch would die saves it.
 *
 * Fuel drains at `FUEL.DRAIN × sim.drain`, where `sim.drain` is the level's multiplier (× Slow
 * Wick): 1 through `LEVEL.DRAIN_RAMP_START`, then climbing `FUEL.DRAIN_PER_LEVEL` per level to
 * `FUEL.DRAIN_MAX` (`balance.drainRate`, installed by the `levelReady` reducer).
 *
 * @param {SimState} state must be in phase `playing` with `levelData` loaded
 * @param {number} dt seconds, finite and > 0 (clamped by the caller)
 * @param {SimInput} input normalised input for this step
 * @returns {void}
 */
export function stepPlaying(state, dt, input) {
  // A deliberately tiny wrapper: the compiler inlines it into the reducer, so `dt` travels to the
  // body through a typed-array slot instead of being boxed as a call argument (see `_move`).
  _dt[0] = dt;
  stepPlayingBody(state, input);
}

/**
 * The body of `stepPlaying`, reading `dt` from `stepDt[0]` (internal to `src/state`).
 * @param {SimState} state
 * @param {SimInput} input
 * @returns {void}
 */
export function stepPlayingBody(state, input) {
  const dt = _dt[0];
  const level = state.levelData;
  if (level === null) return;
  const p = state.player;
  const sim = state.sim;
  const run = state.run;
  const maze = level.maze;
  const w = maze.width;
  const h = maze.height;

  // Snapshot for render interpolation before anything moves.
  p.px = p.x;
  p.py = p.y;
  p.pangle = p.angle;

  // ── Hitstop (New Descent, §4.11) ─────────────────────────────────────────────────────────
  // A landed blow holds the WHOLE world still for two or three frames. The render loop is
  // untouched, so those frames are spent looking at the hit flash, the sparks and the shake — the
  // difference between a blade meeting something solid and a number going down.
  //
  // The camera keeps its shake decay and the torch keeps burning, because neither is the blow: a
  // frozen shake is a still photograph of a shake, and a torch that stops during every exchange
  // would make fighting free. Everything the player or a creature does is what stops.
  if (sim.hitStop > 0) {
    sim.hitStop -= dt;
    if (sim.hitStop < 0) sim.hitStop = 0;
    const shakeHeld = p.shake;
    if (shakeHeld !== 0) {
      const kh = 1 - Math.exp(-BOB.SHAKE_DECAY * dt);
      p.shake = shakeHeld * (1 - kh);
    }
    run.levelTime += dt;
    run.totalTime += dt;
    // The same settle the unfrozen path runs — drain, Siphon pour, low-fuel one-shot — not a
    // hand-copied subset of it. It used to be the bare drain line, which meant a torch crossing
    // `FUEL.LOW_FRACTION` during a two- or three-frame freeze announced nothing, and the Siphon
    // stopped pouring mid-fight. `input.auto` is not consulted: Auto Explore does not fight.
    fuelDt[0] = dt;
    settleFuel(state, false);
    if (run.iframes > 0) {
      run.iframes -= dt;
      if (run.iframes < 0) run.iframes = 0;
    }
    // The SWORD keeps moving. Freezing the weapon along with the world made a landed blow read as
    // the game hitching; letting the cut follow through while everything it is cutting holds still
    // is what turns the same three frames into weight.
    if (state.mode === 'combat') {
      combatDt[0] = dt;
      stepWeapon(state);
    }
    // …and the run can end here. The fuel-out and death tests used to live *below* this early
    // return, so a torch that died during a freeze kept the run alive until the next unfrozen step
    // and a killing blow landed inside its own hitstop did not register until the freeze lifted.
    endRunIfSpent(state);
    updateDerived(state);
    return;
  }

  run.levelTime += dt;
  run.totalTime += dt;
  if (sim.bumpCd > 0) {
    const cd = sim.bumpCd - dt;
    sim.bumpCd = cd > 0 ? cd : 0;
  }
  // Shake decays at the top of the step, so an impulse added by a bump below lands at full
  // strength this frame and only starts fading on the next one. Every `damp`/`wrapAngle`/`clamp01`
  // on this path is written out by hand (same formula, bit for bit): a helper the compiler declines
  // to inline boxes each double it is passed or returns, and whether it inlines depends on what the
  // JIT has seen elsewhere — which is how this step used to allocate 0–9 B/tick depending on the
  // session. `perf.test.mjs` measures the step with inlining switched off to keep it that way.
  const shake = p.shake;
  if (shake !== 0) {
    const ks = 1 - Math.exp(-BOB.SHAKE_DECAY * dt);
    p.shake = shake * (1 - ks);
  }
  if (sim.comboTimer > 0) {
    sim.comboTimer -= dt;
    if (sim.comboTimer <= 0) {
      sim.comboTimer = 0;
      sim.combo = 0;
    }
  }

  // ── Aim ──────────────────────────────────────────────────────────────────────────────────
  // Mouse yaw is applied raw: smoothing a pointer delta is indistinguishable from input lag.
  // The keyboard/stick turn gets a short ease so tapping a turn key does not snap.
  // Press and release ease at different rates (`PLAYER.TURN_RELEASE_RATE`): the gentle press rate
  // rounds a tap off, the fast release stops a corner where the key was let go.
  const turnTarget = input.turn * PLAYER.TURN_SPEED;
  const turnVel0 = sim.turnVel;
  // Easing toward a smaller rate or the other way is a release (a stick let back toward centre
  // included); building up toward the command is a press.
  const releasing = turnTarget * turnVel0 < 0 || Math.abs(turnTarget) < Math.abs(turnVel0);
  if (turnVel0 !== turnTarget) {
    const kt = 1 - Math.exp(-(releasing ? PLAYER.TURN_RELEASE_RATE : PLAYER.TURN_EASE_RATE) * dt);
    sim.turnVel = turnVel0 * (1 - kt) + turnTarget * kt;
  }
  const a0 = p.angle + input.lookDX + sim.turnVel * dt;
  // wrapAngle, inlined (see above).
  let aw = a0 - TAU * Math.floor((a0 + Math.PI) / TAU);
  if (aw >= Math.PI) aw -= TAU;
  else if (aw < -Math.PI) aw += TAU;
  p.angle = aw;

  // ── Velocity ─────────────────────────────────────────────────────────────────────────────
  let ix = input.moveX;
  let iy = input.moveY;
  const mag2 = ix * ix + iy * iy;
  if (mag2 > 1) {
    // Normalise so diagonal input is not √2 times faster than cardinal input.
    const inv = 1 / Math.sqrt(mag2);
    ix *= inv;
    iy *= inv;
  }
  const top = PLAYER.WALK_SPEED;
  const cosA = Math.cos(p.angle);
  const sinA = Math.sin(p.angle);
  // forward = (cos, sin); right = (−sin, cos) because y grows downward.
  const tvx = (cosA * iy - sinA * ix) * top;
  const tvy = (sinA * iy + cosA * ix) * top;

  // Isotropic approach toward the target velocity: accelerate under input, brake without it.
  const rate = (mag2 > 0 ? PLAYER.ACCEL : PLAYER.FRICTION) * dt;
  const ddx = tvx - p.vx;
  const ddy = tvy - p.vy;
  const dd = Math.sqrt(ddx * ddx + ddy * ddy);
  if (dd <= rate || dd === 0) {
    p.vx = tvx;
    p.vy = tvy;
  } else {
    const k = rate / dd;
    p.vx += ddx * k;
    p.vy += ddy * k;
  }

  // ── Collide ──────────────────────────────────────────────────────────────────────────────
  const speedBefore = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
  _move[0] = p.x;
  _move[1] = p.y;
  _move[2] = p.vx * dt;
  _move[3] = p.vy * dt;
  _move[4] = PLAYER.RADIUS;
  const blocked = moveCircleIO(maze.tiles, w, h, _move);
  const movedX = _move[0] - p.x;
  const movedY = _move[1] - p.y;
  p.x = _move[0];
  p.y = _move[1];

  if (blocked !== 0) {
    const invDt = 1 / dt;
    // Drop the velocity the wall absorbed, so the body does not keep pressing into it (and so the
    // head bob, which follows distance travelled, stops while you scrape along).
    if ((blocked & BLOCKED_X) !== 0) p.vx = movedX * invDt;
    if ((blocked & BLOCKED_Y) !== 0) p.vy = movedY * invDt;
    const lost = Math.sqrt(_move[2] * _move[2] + _move[3] * _move[3]) * invDt;
    // A head-on impact loses most of the speed the body had; a graze loses only the small normal
    // component, so both tests together keep wall-running silent.
    if (
      sim.bumpCd <= 0 &&
      lost >= BUMP.MIN_SPEED &&
      speedBefore > 0 &&
      lost >= speedBefore * BUMP.MIN_FRACTION
    ) {
      sim.bumpCd = BUMP.COOLDOWN;
      const strength = clamp01(lost / PLAYER.WALK_SPEED);
      const sh = p.shake + lost * BUMP.SHAKE_PER_SPEED;
      p.shake = sh > 1 ? 1 : sh;
      state.events.push({ type: 'bump', strength });
    }
    // Spiked walls (New Descent, §4.13). Gated on the mode first, so a Classic Descent step pays
    // one compare on a step it was already blocked.
    //
    // TWO ways to be wounded, because one was not enough. The first is the impact: the speed the
    // wall ABSORBED clears `SPIKE_MIN_SPEED`, so running in hurts and brushing along while
    // rounding a corner does not. The second is STAYING there: the solver zeroes the velocity on
    // contact, so a player holding forward into the spikes never clears the speed gate again and
    // used to stand in them indefinitely for 8 points. `spikeTick` re-wounds at a fixed cadence
    // while the body is still pressed in, which is what makes "don't stand there" a rule the wall
    // can teach.
    if (state.mode === 'combat') {
      const lx = _move[2];
      const ly = _move[3];
      const sx = lx > 0 ? 1 : lx < 0 ? -1 : 0;
      const sy = ly > 0 ? 1 : ly < 0 ? -1 : 0;
      const pressed = spikedContact(state, blocked, sx, sy);
      if (!pressed) {
        // Not touching any: disarm. `spikeTick` is 0 for a body that has never run into spikes, and
        // that zero is what keeps creeping up to them free — the re-tick below only ever runs
        // once an IMPACT has armed it.
        sim.spikeTick = 0;
      } else if (sim.spikeTick <= 0) {
        // First contact this session. Only an impact wounds; a slow lean arms nothing.
        if (lost >= DEEP.SPIKE_MIN_SPEED && run.iframes <= 0) {
          sim.spikeTick = DEEP.SPIKE_TICK_S;
          hurtPlayer(state, DEEP.SPIKE_DAMAGE, 'spikes', p.x + sx * 0.5, p.y + sy * 0.5);
        }
      } else {
        // Still pressed in after an impact: pay again, at a fixed cadence.
        sim.spikeTick -= dt;
        if (sim.spikeTick <= 0 && run.iframes <= 0) {
          sim.spikeTick = DEEP.SPIKE_TICK_S;
          hurtPlayer(state, DEEP.SPIKE_DAMAGE, 'spikes', p.x + sx * 0.5, p.y + sy * 0.5);
        }
      }
    }
  }

  // ── Head bob & footsteps ─────────────────────────────────────────────────────────────────
  const moved = Math.sqrt(movedX * movedX + movedY * movedY);
  // Odometer for the run (§3 RunStats). This is the distance *actually covered* after collision,
  // not the distance commanded, so scraping along a wall does not inflate it.
  run.distance += moved;
  const speedFrac = moved / dt / PLAYER.WALK_SPEED;
  const bobTarget = !(speedFrac >= 0) ? 0 : speedFrac > 1 ? 1 : speedFrac;
  const bobAmp0 = p.bobAmp;
  if (bobAmp0 !== bobTarget) {
    const kb = 1 - Math.exp(-BOB.AMP_RATE * dt);
    p.bobAmp = bobAmp0 * (1 - kb) + bobTarget * kb;
  }
  if (moved > 0) {
    const before = p.bob;
    const after = before + moved * (TAU / BOB.STRIDE_TILES);
    // One footstep per half cycle; `before` is always in [0, 2π) so the half index is 0 or 1.
    if (Math.floor(after / Math.PI) > Math.floor(before / Math.PI)) {
      const foot = /** @type {0|1} */ (sim.footCount & 1);
      sim.footCount = (sim.footCount + 1) & 0x3fffffff;
      state.events.push({ type: 'footstep', foot });
    }
    // mod(after, TAU), inlined: `after` is ≥ 0, so only the remainder and its round-up edge matter.
    const rb = after % TAU;
    p.bob = rb > 0 ? rb : 0;
  }

  // ── Pickups ──────────────────────────────────────────────────────────────────────────────
  collectAround(state);

  // ── Chalk ────────────────────────────────────────────────────────────────────────────────
  if (input.chalk === true) chalkWall(state);

  // ── Combat (New Descent, §4.11) ──────────────────────────────────────────────────────────
  // After the player has moved, so an enemy reacts to where they actually ended up this step; before
  // the drain and the exit test, so a blow landing on the frame the level ends still lands.
  //
  // Gated on the mode HERE rather than inside `stepCombat`, and `dt` travels in a typed-array slot
  // rather than as an argument: a Classic Descent step must not so much as make the call. Both are
  // the boxing rule this file's header describes, and `perf.test.mjs` measured 8 B/tick of garbage
  // on a classic step from the version that called through and returned.
  if (state.mode === 'combat') {
    if (input.attack === true) startAttack(state);
    if (input.dig === true) digWall(state);
    // Parked on the scratch rather than passed down: `stepCombat` takes no arguments by design
    // (see `combatDt`), and the held state must survive into the sword's own step.
    sim.attackHeld = input.attackHeld === true;
    combatDt[0] = dt;
    stepCombat(state);
  }

  // ── Fuel ─────────────────────────────────────────────────────────────────────────────────
  fuelDt[0] = dt;
  settleFuel(state, input.auto === true);

  // ── Exit, then fuel-out ──────────────────────────────────────────────────────────────────
  revealAround(state);
  const exx = maze.exit.x + 0.5 - p.x;
  const exy = maze.exit.y + 0.5 - p.y;
  if (exx * exx + exy * exy <= WORLD.EXIT_RADIUS * WORLD.EXIT_RADIUS) {
    completeLevel(state);
    updateDerived(state);
    return;
  }
  if (endRunIfSpent(state)) {
    updateDerived(state);
    return;
  }

  updateDerived(state);
}

/**
 * This step's `dt` for {@link settleFuel}, handed over through a typed-array slot rather than as a
 * call argument — the same rule, and the same measured reason, as `stepDt` and `combat.js`'s
 * `combatDt`: a non-integer passed to a function the compiler declines to inline is boxed into a
 * fresh HeapNumber on every call. Extracting `settleFuel` with a plain `dt` parameter cost
 * 8 B/tick turning and 11.5 B/tick walking under `--no-turbo-inlining`, which `perf.test.mjs`
 * caught immediately.
 * @type {Float64Array}
 */
const fuelDt = new Float64Array(1);

/**
 * Advance the torch by one step: drain, Siphon pour, and the one-shot `lowFuel` alarm.
 *
 * Factored out because the hitstop branch of `step` needs *exactly* this and used to carry a
 * hand-copied subset (the drain line only) — so the alarm and the Siphon silently stopped for the
 * two or three frames a landed blow freezes. One settle, two callers, no way for them to drift.
 *
 * Allocation-free, and `dt` arrives in `fuelDt[0]` rather than as an argument for the reason that
 * array documents: `perf.test.mjs` measured 8 B/tick of boxing the moment this was extracted with a
 * plain `(state, dt, auto)` signature. The `boolean` is safe to pass; only the double is not.
 * It pushes one event object, only on the step the alarm crosses.
 * @param {SimState} state
 * @param {boolean} auto Auto Explore drove this step
 * @returns {void}
 */
function settleFuel(state, auto) {
  const dt = fuelDt[0];
  const run = state.run;
  // Auto Explore walks at the title camera's pace, about half the walking speed; a torch burning at
  // the full rate would make every tile cost twice the oil the level's flask chain is built for.
  run.fuel -= dt * FUEL.DRAIN * state.sim.drain * (auto ? AUTO_DRAIN_SCALE : 1);
  if (run.fuel < 0) run.fuel = 0;
  // Siphon (§4.9): the stored overflow pours back in while the tank is below half.
  if (run.reserve > 0 && run.fuelMax > 0 && run.fuel < run.fuelMax * SIPHON.POUR_BELOW) {
    let pour = SIPHON.POUR_RATE * dt;
    if (pour > run.reserve) pour = run.reserve;
    run.reserve -= pour;
    run.fuel += pour;
  }
  if (run.fuelMax > 0) {
    if (state.sim.lowFuelArmed) {
      if (run.fuel <= run.fuelMax * FUEL.LOW_FRACTION) {
        state.sim.lowFuelArmed = false;
        state.events.push({ type: 'lowFuel' });
      }
    } else if (run.fuel > run.fuelMax * FUEL.REARM_FRACTION) {
      state.sim.lowFuelArmed = true; // re-armed by an oil flask; hysteresis stops cue flutter
    }
  }
}

/**
 * End the run if the player is out of health or out of torch, honouring Ember Reserve.
 *
 * Health runs out the same way the torch does — through `endRun` — so one code path ends a run and
 * the score summary, the record and the saved run all behave identically however it ended. Shared
 * with the hitstop branch so a run can also end during a freeze.
 * @param {SimState} state
 * @returns {boolean} true if the run ended (the caller should stop stepping)
 */
function endRunIfSpent(state) {
  const run = state.run;
  if (isPlayerDead(state)) {
    endRun(state, 'slain');
    return true;
  }
  if (run.fuel <= 0) {
    // Ember Reserve (§4.9): once per level the dead torch rekindles instead of ending the run.
    const ember = (state.perks || BASE_PERKS).emberSeconds;
    if (ember > 0 && !run.emberUsed) {
      run.emberUsed = true;
      run.fuel = ember;
      state.events.push({ type: 'ember', seconds: ember });
      return false;
    }
    endRun(state);
    return true;
  }
  return false;
}

// ─── Chalk (ARCHITECTURE.md §4.9) ────────────────────────────────────────────────────────────

/**
 * Chalk the wall face straight ahead, if one is within `CHALK.REACH`.
 *
 * A DDA ray along the view finds the first solid tile; the face it entered through is the one the
 * player is looking at. One mark per face, one charge per mark. Emits `chalk` either way, so the
 * composition root can tell the player why nothing happened (no charges, nothing in reach, already
 * marked). Allocates one mark and one event, only on the step the key was pressed.
 * @param {SimState} state
 * @returns {void}
 */
function chalkWall(state) {
  const level = state.levelData;
  const run = state.run;
  const p = state.player;
  if (level === null) return;
  if (!(run.chalk > 0) || !Array.isArray(state.marks)) {
    state.events.push({ type: 'chalk', ok: false, x: p.x, y: p.y });
    return;
  }
  // One shared ray answers "what wall am I looking at" for chalk, the pickaxe and the sword (§4.13).
  if (!castWall(state, CHALK.REACH, CHALK.MAX_CELLS)) {
    state.events.push({ type: 'chalk', ok: false, x: p.x, y: p.y });
    return;
  }
  const mx = wallHit.tx;
  const my = wallHit.ty;
  const face = wallHit.face;
  const hx = wallHit.x;
  const hy = wallHit.y;
  const marks = state.marks;
  for (let k = 0; k < marks.length; k++) {
    const m = marks[k];
    if (m.x === mx && m.y === my && m.face === face) {
      state.events.push({ type: 'chalk', ok: false, x: hx, y: hy });
      return;
    }
  }
  run.chalk--;
  const seed = (Math.imul(mx, 73856093) ^ Math.imul(my, 19349663) ^ Math.imul(face + 1, 83492791) ^ Math.imul(marks.length + 1, 2654435761 | 0)) >>> 0;
  marks.push({ x: mx, y: my, face, seed });
  state.events.push({ type: 'chalk', ok: true, x: hx, y: hy });
}

// ─── Attract mode (title screen) ─────────────────────────────────────────────────────────────

/**
 * Choose the next corridor tile for the attract camera.
 *
 * The walk never immediately backtracks (unless it is standing in a dead end, where backtracking
 * is the only option) and is weighted toward carrying straight on, which reads as purposeful
 * exploration rather than a drunkard's walk.
 * @param {SimState} state
 * @param {boolean} initial true when seeding the walk from the player's current tile
 * @returns {void}
 */
function pickAttractTarget(state, initial) {
  const level = state.levelData;
  if (level === null) return;
  const maze = level.maze;
  const sim = state.sim;
  const w = maze.width;
  const h = maze.height;
  const tiles = maze.tiles;

  // The tile we are standing on / have just reached, and the one we came from.
  const cx = initial ? Math.floor(state.player.x) : sim.atTx;
  const cy = initial ? Math.floor(state.player.y) : sim.atTy;
  const fromX = initial ? cx : sim.atFromX;
  const fromY = initial ? cy : sim.atFromY;
  const dirX = cx - fromX;
  const dirY = cy - fromY;

  let count = 0;
  let totalW = 0;
  for (let d = 0; d < 4; d++) {
    // E, S, W, N
    const nx = cx + (d === 0 ? 1 : d === 2 ? -1 : 0);
    const ny = cy + (d === 1 ? 1 : d === 3 ? -1 : 0);
    if (solidAt(tiles, w, h, nx, ny)) continue;
    if (!initial && nx === fromX && ny === fromY) continue; // no immediate backtracking
    const straight = nx - cx === dirX && ny - cy === dirY;
    const weight = straight ? ATTRACT.STRAIGHT_WEIGHT : ATTRACT.TURN_WEIGHT;
    _cand[count * 2] = nx;
    _cand[count * 2 + 1] = ny;
    _candW[count] = weight;
    totalW += weight;
    count++;
  }

  if (count === 0) {
    // Dead end (or a 1-tile maze): turn around if we can, otherwise stand and sway.
    if (!initial && !solidAt(tiles, w, h, fromX, fromY)) {
      sim.atFromX = cx;
      sim.atFromY = cy;
      sim.atTx = fromX;
      sim.atTy = fromY;
      sim.atValid = true;
    } else {
      sim.atFromX = cx;
      sim.atFromY = cy;
      sim.atTx = cx;
      sim.atTy = cy;
      sim.atValid = true;
    }
    return;
  }

  const rng = sim.rng;
  let roll = rng !== null ? rng.next() * totalW : totalW * 0.5;
  let chosen = count - 1;
  for (let i = 0; i < count; i++) {
    roll -= _candW[i];
    if (roll < 0) {
      chosen = i;
      break;
    }
  }
  sim.atFromX = cx;
  sim.atFromY = cy;
  sim.atTx = _cand[chosen * 2];
  sim.atTy = _cand[chosen * 2 + 1];
  sim.atValid = true;
}

/**
 * Has the attract camera reached its current target tile?
 *
 * Measured **along the leg** rather than as a radius around the tile centre: the camera eases its
 * turns, so it can come into a tile a little off the centre line, and a radius test could then be
 * missed entirely and leave it pressing on toward the wall beyond. "Standing in the target tile and
 * no more than `ARRIVE` short of its centre along the direction of travel" cannot be missed, since a
 * step (≤ 0.43 tiles at the `SIM.MAX_DT` clamp) is shorter than the part of the tile it covers.
 * A zero-length leg (a 1-tile maze, standing still) falls back to the radius test.
 * @param {SimState} state
 * @returns {boolean}
 */
function attractArrived(state) {
  const sim = state.sim;
  const p = state.player;
  const cx = sim.atTx + 0.5;
  const cy = sim.atTy + 0.5;
  const legX = sim.atTx - sim.atFromX;
  const legY = sim.atTy - sim.atFromY;
  if (legX === 0 && legY === 0) return dist2(p.x, p.y, cx, cy) <= ATTRACT.ARRIVE * ATTRACT.ARRIVE;
  if (Math.floor(p.x) !== sim.atTx || Math.floor(p.y) !== sim.atTy) return false;
  return (p.x - cx) * legX + (p.y - cy) * legY >= -ATTRACT.ARRIVE;
}

/**
 * Advance the title-screen attract camera one step.
 *
 * It walks corridor centre to corridor centre, so it physically cannot scrape a wall; the collision
 * solver still runs as a belt-and-braces guard against a malformed demo maze. Forward speed falls
 * off with the cosine of the heading error, so the camera slows into a junction and accelerates out
 * of it — the motion a person would produce, and far calmer than strafing round the corner.
 * @param {SimState} state
 * @param {number} dt seconds, finite and > 0
 * @returns {void}
 */
export function stepAttract(state, dt) {
  _dt[0] = dt; // see stepPlaying: keeps `dt` unboxed across the call
  stepAttractBody(state);
}

/**
 * The body of `stepAttract`, reading `dt` from `stepDt[0]` (internal to `src/state`).
 * @param {SimState} state
 * @returns {void}
 */
export function stepAttractBody(state) {
  const dt = _dt[0];
  const level = state.levelData;
  if (level === null) return;
  const p = state.player;
  const sim = state.sim;
  const maze = level.maze;

  p.px = p.x;
  p.py = p.y;
  p.pangle = p.angle;

  if (!sim.atValid) pickAttractTarget(state, true);
  if (attractArrived(state)) pickAttractTarget(state, false);

  // Aim point: the target tile centre pushed LOOKAHEAD tiles further along the leg being walked.
  // Aiming at the bare centre made every tile a step change in the target — the heading error
  // flipped sign on each arrival along a straight corridor. A point ahead on the corridor's centre
  // line moves only along that line when the next tile is picked, so a straight walk no longer
  // re-aims; a corner still jumps the aim, which the rate smoothing below absorbs.
  const legX = sim.atTx - sim.atFromX;
  const legY = sim.atTy - sim.atFromY;
  const ax = sim.atTx + 0.5 + legX * ATTRACT.LOOKAHEAD;
  const ay = sim.atTy + 0.5 + legY * ATTRACT.LOOKAHEAD;

  sim.atSway += dt;
  // The idle sway is a *breath on a settled shot*, not a second steering input: `swayAt` fades it
  // out with the heading error, so it adds nothing while the camera is turning into a corner, and in
  // with the speed, so a stopped camera does not wobble. (It is not what makes the shot reverse on a
  // twisty maze — that is the corners; `ATTRACT.SWAY_SETTLED` carries the measurement.)
  const aimErr = angleDiff(p.angle, Math.atan2(ay - p.y, ax - p.x));
  const err = aimErr + swayAt(sim.atSway, aimErr, sim.atSpeed);
  // Second-order steering. The proportional term is the *commanded* turn rate (rad/s, capped at
  // TURN_RATE); the actual rate eases toward it at TURN_EASE_RATE, exactly like the player's
  // keyboard turn. Assigning the command directly (the old controller) put a step change in the
  // turn rate at every corner and every tile — measured 152 rad/s² peaks and 45 reversals in three
  // minutes — which reads as a snap into each corner. Easing bounds the angular acceleration to
  // TURN_EASE_RATE × 2·TURN_RATE whatever the maze does.
  const command = clamp(err * ATTRACT.TURN_GAIN, -ATTRACT.TURN_RATE, ATTRACT.TURN_RATE);
  sim.atTurnVel = damp(sim.atTurnVel, command, ATTRACT.TURN_EASE_RATE, dt);
  p.angle = wrapAngle(p.angle + sim.atTurnVel * dt);

  // Forward speed eases toward the cos-falloff target instead of being assigned it, for the same
  // reason: a corner used to cut the speed from cruise to zero in one frame.
  const align = Math.cos(err);
  const want = align > 0 ? ATTRACT.SPEED * Math.pow(align, ATTRACT.SPEED_FALLOFF) : 0;
  sim.atSpeed = damp(sim.atSpeed, want, ATTRACT.SPEED_EASE_RATE, dt);
  const speed = sim.atSpeed;
  p.vx = Math.cos(p.angle) * speed;
  p.vy = Math.sin(p.angle) * speed;
  _move[0] = p.x;
  _move[1] = p.y;
  _move[2] = p.vx * dt;
  _move[3] = p.vy * dt;
  _move[4] = PLAYER.RADIUS;
  moveCircleIO(maze.tiles, maze.width, maze.height, _move);
  const movedX = _move[0] - p.x;
  const movedY = _move[1] - p.y;
  p.x = _move[0];
  p.y = _move[1];

  const moved = Math.sqrt(movedX * movedX + movedY * movedY);
  p.bobAmp = damp(p.bobAmp, clamp01(moved / dt / PLAYER.WALK_SPEED), BOB.AMP_RATE, dt);
  if (moved > 0) p.bob = mod(p.bob + moved * (TAU / BOB.STRIDE_TILES), TAU);
  p.shake = damp(p.shake, 0, BOB.SHAKE_DECAY, dt);

  updateDerived(state);
}

/**
 * Seed the attract walk for a freshly installed demo maze. Deterministic: the stream depends only
 * on the maze seed, so the title screen replays identically for a given demo level.
 * @param {SimState} state
 * @returns {void}
 */
export function startAttract(state) {
  const level = state.levelData;
  const sim = state.sim;
  sim.atValid = false;
  sim.atSway = 0;
  if (level === null) {
    sim.rng = null;
    return;
  }
  sim.rng = createRng(level.maze.seed | 0).fork('attract');
  placePlayerAtStart(state);
  pickAttractTarget(state, true);
  updateDerived(state);
}

// New Descent's enemies obey the player's collision and sight rules by calling the player's own
// solvers. The binding is installed from here rather than imported there, because `combat.js` is
// imported by this file — see the note on `installPrimitives` (ARCHITECTURE.md §4.11).
installPrimitives(hasLineOfSight, moveCircleIO);

export { BLOCKED_X, BLOCKED_Y };
