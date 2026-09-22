// @ts-check
/**
 * @file The two special creatures of the Deep wave (ARCHITECTURE.md §4.13): what a **Gorger** does
 * while nobody is watching, and what a **Pilferer** does once it has the torch.
 *
 * Both are ordinary enemies to `combat.js` — same pool, same state machine, same stat blocks. This
 * file holds only the behaviour that is *theirs*, called from `combat.js` at the two places an
 * ordinary creature would do nothing at all (asleep) or the wrong thing (chase with a stolen torch).
 *
 * ## Cost (§6)
 * - **Hunting** is O(gorgers × MAX_ENEMIES) on a scan step (every `PREY_SCAN_S`, not every step) and
 *   only inside `DEEP.ACTIVE_TILES` of the player. Both factors are constants; a Gorger nobody can
 *   witness costs one compare, like every other sleeping creature.
 * - **Fleeing** picks its next tile from four neighbours when it reaches a tile centre. It is a
 *   corridor runner, not a pathfinder — §4.11's rule that nothing here solves the labyrinth holds.
 */

import { TILE, DIR_DX, DIR_DY } from '../maze/constants.js';
import { DEEP, enemyStats } from './balance.js';
import { ST_DEAD, ST_FEED, ST_FLEE, ST_IDLE, faceToward, moveEnemy, seesPoint } from './combat-prims.js';

/** Tiles CLOSER to the prey that count as progress, resetting the give-up clock. */
const PROGRESS_TILES = 0.75;

/** @typedef {import('../core/types.js').Enemy} Enemy */
/** @typedef {import('../core/types.js').EnemyState} EnemyState */
/** @typedef {import('./sim.js').SimState} SimState */

// ─── The torch ───────────────────────────────────────────────────────────────────────────────

/**
 * A Pilferer's blow connected: it has the torch, and it runs.
 * @param {SimState} state
 * @param {Enemy} e
 * @returns {void}
 */
export function stealTorch(state, e) {
  state.run.torchStolen = true;
  e.carry = true;
  state.events.push({ type: 'torchStolen', x: e.x, y: e.y });
  startFlee(e);
}

/**
 * The torch comes back — its carrier died (to the sword or to a Gorger).
 * @param {SimState} state
 * @param {Enemy} e the carrier
 * @returns {void}
 */
export function returnTorch(state, e) {
  e.carry = false;
  if (state.run.torchStolen !== true) return;
  state.run.torchStolen = false;
  state.events.push({ type: 'torchBack', x: e.x, y: e.y });
}

// ─── The Pilferer: a corridor runner ─────────────────────────────────────────────────────────

/**
 * Begin (or resume) running. The target is cleared so the first step picks one.
 * @param {Enemy} e
 * @returns {void}
 */
export function startFlee(e) {
  e.st = /** @type {EnemyState} */ (ST_FLEE);
  e.t = 0;
  e.awake = true;
  e.back = -1;
  e.lkx = -1;
  e.lky = -1;
}

/**
 * One step of a Pilferer running with the torch.
 *
 * It runs tile centre to tile centre. Arriving at one, it looks at the (at most four) open
 * neighbours and takes the one that ends up **furthest from the player**, never turning back the
 * way it came unless that is the only way out — so it follows a corridor round its bends, commits
 * at a junction, and in a dead end is cornered and has to come back past the sword. That last case
 * is the design: a chase that can always be lost is a punishment, one a dead end settles is a hunt.
 *
 * After `THIEF.TIRE_SECONDS` it gives up running and cowers where it stands — asleep, still
 * carrying, a flame in the dark to walk toward — until the player is near enough to spook it again.
 * @param {SimState} state
 * @param {Enemy} e in `ST_FLEE`; `e.t` already advanced by the caller
 * @param {number} dt
 * @returns {void}
 */
export function stepFlee(state, e, dt) {
  const level = state.levelData;
  if (level === null) return;
  const T = DEEP.THIEF;
  if (e.t >= T.TIRE_SECONDS) {
    cower(e);
    return;
  }
  const maze = level.maze;
  const w = maze.width;
  const tiles = maze.tiles;
  let tx = e.lkx - e.x;
  let ty = e.lky - e.y;
  if (e.lkx < 0 || tx * tx + ty * ty < T.ARRIVE * T.ARRIVE) {
    // Arrived (or just started): choose the next tile.
    const cx = Math.floor(e.x);
    const cy = Math.floor(e.y);
    const here = cy * w + cx;
    const p = state.player;
    let best = -1;
    let bestD2 = -1;
    for (let d = 0; d < 4; d++) {
      const ni = here + DIR_DX[d] + DIR_DY[d] * w;
      if (tiles[ni] !== TILE.FLOOR || ni === e.back) continue;
      const nx = cx + DIR_DX[d] + 0.5 - p.x;
      const ny = cy + DIR_DY[d] + 0.5 - p.y;
      const d2 = nx * nx + ny * ny;
      if (d2 > bestD2) {
        bestD2 = d2;
        best = ni;
      }
    }
    // Cornered: the only way out is the way it came.
    if (best < 0 && e.back >= 0 && tiles[e.back] === TILE.FLOOR) best = e.back;
    if (best < 0) return;
    e.back = here;
    const bx = best % w;
    e.lkx = bx + 0.5;
    e.lky = (best - bx) / w + 0.5;
    tx = e.lkx - e.x;
    ty = e.lky - e.y;
  }
  const d = Math.sqrt(tx * tx + ty * ty);
  if (d < 1e-6) return;
  const speed = /** @type {{fleeSpeed?:number, speed:number}} */ (enemyStats(e.kind)).fleeSpeed || enemyStats(e.kind).speed;
  faceToward(e, tx, ty, dt, 1.6);
  moveEnemy(state, e, (tx / d) * speed, (ty / d) * speed, dt);
}

/**
 * Stop running and hide. `cool` doubles as the rest timer: `combat.js` counts it down for every
 * living creature, and {@link carrierSpooked} will not let it run again until it reaches zero.
 * @param {Enemy} e
 * @returns {void}
 */
function cower(e) {
  e.st = /** @type {EnemyState} */ (ST_IDLE);
  e.t = 0;
  e.awake = false;
  e.hunt = 0;
  e.cool = DEEP.THIEF.REST_SECONDS;
}

/**
 * Should a cowering carrier bolt? Only once rested, and only when the player is genuinely close —
 * the ordinary wake radius (16 tiles) would have it running again before it could be seen.
 * @param {Enemy} e a sleeping carrier
 * @param {number} d2 squared distance to the player
 * @returns {boolean}
 */
export function carrierSpooked(e, d2) {
  return e.cool <= 0 && d2 <= DEEP.THIEF.SPOOK_TILES * DEEP.THIEF.SPOOK_TILES;
}

// ─── The Gorger: hunting while nobody watches ────────────────────────────────────────────────

/**
 * One step of a Gorger that has not noticed the player: look for prey, walk to it, kill it, feed.
 *
 * `cool` is the scan timer (counted down by `combat.js`), `prey` the pool index being hunted. A
 * creature killed this way leaves remains like any other but pays nothing — no score, no purse —
 * and the `predation` event is what lets the player HEAR it happen somewhere out in the dark.
 * @param {SimState} state
 * @param {Enemy[]} list the pool
 * @param {Enemy} e a sleeping gorger inside `DEEP.ACTIVE_TILES`; `e.t` already advanced
 * @param {number} dt
 * @returns {void}
 */
export function huntPrey(state, list, e, dt) {
  const level = state.levelData;
  if (level === null) return;
  if (e.st === ST_FEED) {
    if (e.t >= DEEP.FEED_SECONDS) {
      e.st = /** @type {EnemyState} */ (ST_IDLE);
      e.t = 0;
    }
    return;
  }
  let q = e.prey >= 0 && e.prey < list.length ? list[e.prey] : null;
  if (q !== null && (q.st === ST_DEAD || q.kind === 'gorger')) q = null;
  // A lock that is going nowhere has to be given up. Without this a Gorger that picked prey it
  // cannot reach — across a one-tile partition, say — hunted it for ever: it never re-scanned, so
  // it never noticed the reachable creature beside it, and because a locked Gorger counts as
  // *busy* it also stayed near-deaf to the player (`BUSY_WAKE_TILES`, 5 tiles, against an ordinary
  // creature's 16). Measured before this existed: 30 s locked, 0.080 tiles moved, and the player
  // walked to 10 tiles in plain sight without being noticed.
  if (q !== null) {
    // Progress means GETTING CLOSER TO THE PREY, not moving. The first version measured
    // displacement from where the hunt started, and a Gorger sliding along the wall of the room
    // its dinner was walled up in looked busy for ever. `lkx` carries the best distance reached so
    // far (a Gorger has no "last saw the player" to keep while it is hunting), `hunt` the seconds
    // since that improved.
    const pd = Math.sqrt((q.x - e.x) * (q.x - e.x) + (q.y - e.y) * (q.y - e.y));
    if (pd < e.lkx - PROGRESS_TILES) {
      e.lkx = pd;
      e.hunt = 0;
    } else {
      e.hunt += dt;
      if (e.hunt >= DEEP.PREY_GIVE_UP) {
        q = null;
        // …and STOP HUNTING FOR A MOMENT. Giving the lock up is not enough on its own: the very
        // next scan picks the same unreachable creature (it is still the nearest), so the Gorger
        // cycles through give-up and re-lock and stays *busy* — which is to say deaf, because a
        // busy one only notices the player inside `BUSY_WAKE_TILES`. The cool-off is a window in
        // which it has no prey, and a Gorger with no prey hears like anything else.
        e.cool = DEEP.PREY_SCAN_S * 4;
      }
    }
  }
  if (q === null) {
    e.prey = -1;
    e.hunt = 0;
    if (e.cool > 0) return;
    e.cool = DEEP.PREY_SCAN_S;
    const maze = level.maze;
    let near2 = DEEP.PREY_TILES * DEEP.PREY_TILES;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c === e || c.st === ST_DEAD || c.kind === 'gorger') continue;
      const cx = c.x - e.x;
      const cy = c.y - e.y;
      const c2 = cx * cx + cy * cy;
      // No line-of-sight test at ACQUISITION — a predator smells. It was here, and between it and
      // the 6-tile radius the creature's headline behaviour fired on 4 of 168 floors. The walk
      // still has to get there, and the walk still slides along walls like everything else.
      if (c2 >= near2) continue;
      near2 = c2;
      e.prey = i;
    }
    if (e.prey < 0) return;
    q = list[e.prey];
    // Arm the progress tracker at the distance the hunt begins from.
    e.lkx = Math.sqrt((q.x - e.x) * (q.x - e.x) + (q.y - e.y) * (q.y - e.y));
    e.hunt = 0;
  }
  const stats = enemyStats(e.kind);
  const dx = q.x - e.x;
  const dy = q.y - e.y;
  const d = Math.sqrt(dx * dx + dy * dy);
  faceToward(e, dx, dy, dt, 1);
  if (d > stats.radius + enemyStats(q.kind).radius + 0.25) {
    const v = stats.speed * DEEP.HUNT_SPEED;
    moveEnemy(state, e, (dx / d) * v, (dy / d) * v, dt);
    return;
  }
  // Caught.
  if (q.carry === true) returnTorch(state, q);
  q.hp = 0;
  q.st = /** @type {EnemyState} */ (ST_DEAD);
  q.t = 0;
  q.awake = false;
  state.events.push({ type: 'predation', kind: q.kind, x: q.x, y: q.y });
  e.prey = -1;
  e.st = /** @type {EnemyState} */ (ST_FEED);
  e.t = 0;
}

/**
 * `derived.dread`: how close the nearest living Gorger is, 0..1 — **awake or not**. The threat
 * meter says something has seen you; this one says something is *there*, and it rises while the
 * corridor is still empty. Audio rides it (the heartbeat) and the post stack breathes with it.
 * @param {SimState} state
 * @param {Enemy[]} list
 * @returns {void}
 */
export function updateDread(state, list) {
  const p = state.player;
  let near2 = Infinity;
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.kind !== 'gorger' || e.st === ST_DEAD) continue;
    const dx = e.x - p.x;
    const dy = e.y - p.y;
    const d2 = dx * dx + dy * dy;
    if (d2 < near2) near2 = d2;
  }
  const range = DEEP.DREAD_TILES;
  if (!(near2 < range * range)) {
    state.derived.dread = 0;
    return;
  }
  state.derived.dread = 1 - Math.sqrt(near2) / range;
}
