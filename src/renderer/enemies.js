// @ts-check
/**
 * @file New Descent's art: the four creatures, the stolen torch and the player's sword
 * (ARCHITECTURE.md §4.11, §4.13).
 *
 * Deliberately **not** part of `createTextures`. A Classic Descent session never fights anything, so
 * it must never pay for painting monsters; `createCombatTextures` is called lazily the first time a
 * combat run needs it and installed with `raycaster.setCombatTextures(set)`, beside the tileset's
 * `TextureSet` rather than inside it — which is what keeps the per-floor tileset swap (§4.5)
 * untouched by a set that is painted once for the whole session.
 *
 * Everything here is **modelled** (`models.js`) and rasterised into ordinary 64×64 palette sprites,
 * exactly like the oil flask and the wall sconce: there is no per-frame geometry anywhere in the
 * renderer, only an index into a frame array.
 *
 * ## A creature is a table row
 * Two creatures were `crawler ? a : b` all the way down. Four are a **table**: {@link CREATURES}
 * maps an `EnemyKind` to a {@link CreatureDef} (`creature-kit.js`) — its mesh, materials, card fill,
 * floor row, shadows, contact size and painted passes — and `paintCreature` reads the row and knows
 * nothing about any kind. Each kind lives in its own `creature-<kind>.js`; adding a fifth is adding
 * a file and a line here. `ENEMY_ART` and `CREATURE_KINDS` are derived from the table, so the
 * renderer and the tests enumerate the same kinds the painter does.
 *
 * ## How they are told apart
 * At 240p, down a corridor lit by a failing torch, hue is not a distinction a player can read —
 * shape and *temperature* are. So they are separated on both:
 *
 * |            | crawler               | wraith                  | gorger                     | thief (Pilferer)          |
 * |------------|-----------------------|-------------------------|----------------------------|---------------------------|
 * | silhouette | wide, low, legs out   | narrow, tall column     | a hump-backed mass that    | small, big head, bigger   |
 * |            |                       |                         | nearly fills the corridor  | ears, arms UP             |
 * | motion     | six-legged scuttle    | a hem that drifts       | knuckle-walk, rears up     | bandy-legged scamper      |
 * | colour     | warm chitin           | cold shroud             | bruised purple hide        | moss green in a brown sack|
 * | eyes       | low ember cluster     | two cold points in a    | a cluster of small embers  | two pale-yellow lamps     |
 * |            |                       | black hood              | over a vertical maw        |                           |
 *
 * ## Frame layout
 * A creature's frames are `[views × gait] ++ [poses]`:
 * - `ENEMY_VIEWS` (6) yaws around the full turn, so a monster that has not noticed you is seen from
 *   behind and one hunting you is seen face on;
 * - `ENEMY_FRAMES` (4) gait frames per view;
 * - then the pose frames (`ENEMY_POSE`), rendered **front-on only** — a creature that is winding up,
 *   striking, staggering or dying is looking at the player by definition, and rendering four more
 *   poses × six views would quadruple the paint cost to cover a case that does not occur.
 *
 * `enemyFrameIndex(view, pose)` is the one formula, exported so the renderer and its test cannot
 * disagree about it.
 *
 * ## Remains (§4.13)
 * A killed creature now lies where it fell for the rest of the floor, so `DIE_B` is no longer a
 * frame seen for a second: it is scenery. Every kind's `mesh(gait, action, fall)` therefore builds a
 * real **body** for `fall` > 0 — on its back, face down, a heap of cloth — instead of the standing
 * creature pitched toward the camera, and `finish` puts its eyes out.
 *
 * Node-safe and deterministic, like `textures.js`: no DOM, all randomness from `src/core/rng.js`.
 */

import { createRng } from '../core/rng.js';
import { RAMPS } from './palette.js';
import { renderMesh } from './models.js';
import { AREA, finishStippled, rampPickChunky, rampPickFlat } from './textures.js';
import { SHADOW_INDEX, keepOnCard } from './creature-kit.js';
import { CRAWLER } from './creature-crawler.js';
import { WRAITH } from './creature-wraith.js';
import { GORGER } from './creature-gorger.js';
import { THIEF, THIEF_CARRY_ROW } from './creature-thief.js';
import { FLAME_FOOT_ROW, FLAME_FRAMES, paintCarriedFlame } from './carried-flame.js';
import { SWORD_FRAMES, measureSwordTip, paintSword } from './sword.js';
import { PICK_SWING_FRAMES, paintPickSwing } from './pickaxe.js';

export { SHADOW_INDEX } from './creature-kit.js';
export { SWORD_FRAMES, SWORD_SMEAR_FRAMES, measureSwordTip } from './sword.js';
export { PICK_SWING_FRAMES } from './pickaxe.js';
export { FLAME_FRAMES } from './carried-flame.js';

/** @typedef {import('./textures.js').Texture} Texture */
/** @typedef {import('../core/types.js').EnemyKind} EnemyKind */
/** @typedef {import('./creature-kit.js').CreatureDef} CreatureDef */

/**
 * Yaw views around the full turn. Six is the fewest that still reads as *turning* rather than as
 * snapping: 60° apart, so the silhouette changes on every second step of a circle round the player.
 */
export const ENEMY_VIEWS = 6;

/** Gait frames per view. Four, phase-locked to the enemy's `anim` exactly as footsteps are. */
export const ENEMY_FRAMES = 4;

/**
 * The pose frames, after the gait grid. Order is part of `enemyFrameIndex`.
 * @type {Readonly<Record<string, number>>}
 */
export const ENEMY_POSE = Object.freeze({
  WIND: 0,
  STRIKE: 1,
  STAGGER: 2,
  DIE_A: 3,
  DIE_B: 4,
});

/** How many pose frames follow the gait grid. */
export const ENEMY_POSE_COUNT = 5;

/** Total frames per creature. */
export const ENEMY_FRAME_COUNT = ENEMY_VIEWS * ENEMY_FRAMES + ENEMY_POSE_COUNT;

/**
 * Index of a creature frame.
 *
 * The one formula both the painter and the renderer use. `pose` of −1 asks for the gait grid;
 * anything else asks for a pose frame and `view` is ignored, because poses are painted front-on
 * (see the file header).
 * @param {number} view 0…`ENEMY_VIEWS`−1
 * @param {number} pose −1 for the gait, else an `ENEMY_POSE` value
 * @param {number} [gait] 0…`ENEMY_FRAMES`−1 when `pose` is −1
 * @returns {number} an index into the creature's frame array, always in range
 */
export function enemyFrameIndex(view, pose, gait = 0) {
  if (pose >= 0) {
    const p = pose < ENEMY_POSE_COUNT ? pose | 0 : ENEMY_POSE_COUNT - 1;
    return ENEMY_VIEWS * ENEMY_FRAMES + p;
  }
  let v = view | 0;
  v = ((v % ENEMY_VIEWS) + ENEMY_VIEWS) % ENEMY_VIEWS;
  let g = gait | 0;
  g = ((g % ENEMY_FRAMES) + ENEMY_FRAMES) % ENEMY_FRAMES;
  return v * ENEMY_FRAMES + g;
}

/**
 * Every creature kind, keyed by `EnemyKind`, in `ENEMY_KINDS` order (the save format's: it appends,
 * never reorders — §4.13). THE table: the painter, `ENEMY_ART`, the renderer's per-kind constants
 * and the tests all read this and nothing else.
 * @type {Readonly<Record<EnemyKind, CreatureDef>>}
 */
export const CREATURES = Object.freeze({
  crawler: CRAWLER,
  wraith: WRAITH,
  gorger: GORGER,
  thief: THIEF,
});

/**
 * The kinds that have art, in table order. Derived, so a test that loops over it grows when the
 * table does.
 * @type {ReadonlyArray<EnemyKind>}
 */
export const CREATURE_KINDS = Object.freeze(/** @type {EnemyKind[]} */ (Object.keys(CREATURES)));

/**
 * How big each creature's billboard stands in the world, which texel row of its card is the floor
 * it stands on, and whether it takes the sconces' amber.
 *
 * These live with the art rather than in `balance.js`: they are **not** gameplay balance, they are
 * a property of the painting — move the origin row and the same numbers would put the creature
 * underground. `src/renderer` may not import `src/state` anyway (§2), and the map scroll already
 * works exactly this way (`MAP_FLOOR_ROW` + `MAP_SPRITE_SCALE`, §4.5). `raycaster.js` derives the
 * vertical offset from the pair with the scroll's formula.
 *
 * `scale` is the card's height in tiles, which is larger than the height the creature reads at by
 * however much of its card it leaves empty. Derived from {@link CREATURES}; the numbers and the
 * reasons for them are on each kind's descriptor.
 * @type {Readonly<Record<EnemyKind, {scale:number, floorRow:number, warm:boolean}>>}
 */
export const ENEMY_ART = Object.freeze(
  /** @type {Record<EnemyKind, {scale:number, floorRow:number, warm:boolean}>} */ (
    Object.fromEntries(CREATURE_KINDS.map((k) => [k, Object.freeze({ scale: CREATURES[k].scale, floorRow: CREATURES[k].floorRow, warm: CREATURES[k].warm })]))
  ),
);

/**
 * The stolen torch's billboard (§4.13): its height in tiles, the card row that rests on the
 * Pilferer's hands, and the row of the **Pilferer's** card those hands reach. The renderer turns
 * the three into a vertical offset; they live here for the reason `ENEMY_ART` does.
 * @type {Readonly<{scale:number, footRow:number, carryRow:number}>}
 */
/**
 * The stolen torch's card, and how big it is drawn in the world.
 *
 * 0.9, not 0.5. At 0.5 the flame the player has to chase stood 0.211 world tiles tall against a
 * wall sconce's 0.375 — 56% of the height and a fifth of the fire of a piece of dungeon furniture,
 * and a flame smaller than the scenery reads as scenery. `raycaster.js` derives the card's vertical
 * offset from this scale, so the flame stays on the Pilferer's raised hands at any size.
 */
export const FLAME_ART = Object.freeze({ scale: 0.9, footRow: FLAME_FOOT_ROW, carryRow: THIEF_CARRY_ROW });

/**
 * The combat art set.
 * @typedef {Object} CombatTextures
 * @property {number} seed
 * @property {Texture[]} crawler  `ENEMY_FRAME_COUNT` frames, indexed by `enemyFrameIndex`
 * @property {Texture[]} wraith   the same layout
 * @property {Texture[]} gorger   the same layout (§4.13)
 * @property {Texture[]} thief    the same layout — the Pilferer (§4.13)
 * @property {Texture[]} flame    `FLAME_FRAMES` frames of the stolen torch, emissive (§4.13)
 * @property {Texture[]} sword    `SWORD_FRAMES` first-person poses, idle → recover
 * @property {Texture[]} pick     `PICK_SWING_FRAMES` first-person dig poses (§4.13)
 * @property {{x:number,y:number}[]} tips  where each painted pose's point actually is, in card
 *   texels — MEASURED off the frame once it exists, because the point the pose's geometry asks for
 *   is off the card on three of them and the renderer strokes the motion smear along this path
 */

// ─── Painting ────────────────────────────────────────────────────────────────────────────────

/** Pitch every living creature is seen at: a little from above — the eye is half a tile up. */
const VIEW_PITCH = 0.2;

/** Last card row a body's geometry may reach (its outline takes one more). */
const BODY_MAX_ROW = 61;

/**
 * Rasterise one creature frame. Knows no kinds: everything kind-specific is on `def`.
 * @param {CreatureDef} def
 * @param {number} yaw radians
 * @param {number} gait 0..1
 * @param {number} action 0..1 rear/reach
 * @param {number} seed
 * @param {number} tilt extra pitch, radians
 * @param {number} fall 0 alive · 0..1 falling · 1 a body on the floor
 * @param {Uint8Array} stipple
 * @returns {Uint8Array}
 */
function paintCreature(def, yaw, gait, action, seed, tilt, fall, stipple) {
  const buf = new Uint8Array(AREA);
  const pitch = VIEW_PITCH + tilt;
  const mesh = def.mesh(gait, action, fall);
  // A body sprawls toward the camera, and what is nearer than the origin is drawn below the floor
  // row: slide it straight back until it is all on the card. Bodies only — the living are pinned.
  const slide = fall > 0 ? keepOnCard(mesh, yaw, pitch, def.floorRow, BODY_MAX_ROW) : 0;
  renderMesh(
    mesh,
    def.mats,
    {
      yaw,
      pitch,
      originRow: def.floorRow,
      // Lit from high and to the left, matching the flask and the sconce, so a creature standing
      // beside a dropped flask is lit from the same place it is.
      light: [-0.55, 1, 0.5],
      shadows: def.shadows,
      outline: true,
      // A cast + contact shadow on the floor, exactly as the oil flask has (§4.5 `models.js`). The
      // first pass had none, and a creature with no contact shadow reads as *pasted onto* the
      // cobbles rather than standing on them — the single thing that most made these look like
      // sprites rather than things in the room.
      ground: { index: SHADOW_INDEX, contact: def.contact, stipple },
    },
    def.pick,
    buf,
  );
  // How front-on this view is: 1 looking straight at the camera, 0 directly away. The mesh is built
  // facing +z (toward the eye at yaw 0), so this is just the cosine.
  def.finish(buf, { yaw, pitch, gait, action, fall, facing: Math.max(0, Math.cos(yaw)), slide, seed, stipple });
  return buf;
}

/**
 * The pose frames: `[pose, yaw, gait, action, tilt, fall]`.
 *
 * The two death frames are **bodies** (§4.13), seen three-quarters on and from a little higher than
 * the living — a thing on the floor is looked down at. `fall` 0.5 is halfway there; 1 is what lies
 * on the cobbles for the rest of the floor.
 * @type {ReadonlyArray<readonly [number, number, number, number, number, number]>}
 */
const POSES = Object.freeze([
  [ENEMY_POSE.WIND, 0, 0, 0.55, 0, 0],
  [ENEMY_POSE.STRIKE, 0, 0.5, 1, 0, 0],
  [ENEMY_POSE.STAGGER, 0.35, 0.25, 0.2, -0.12, 0],
  [ENEMY_POSE.DIE_A, 0.7, 0.5, 0.1, 0.06, 0.5],
  [ENEMY_POSE.DIE_B, 1.0, 0.75, 0, 0.12, 1],
]);

// ─── Public surface ──────────────────────────────────────────────────────────────────────────

/**
 * Paint the whole combat art set (ARCHITECTURE.md §4.11).
 *
 * Called lazily — once per session, on the loading screen of the first New Descent floor — so a
 * Classic Descent session never pays for it. Deterministic for a given seed, in Node and in every
 * browser, exactly like `createTextures`.
 * @param {number} [seed]
 * @returns {CombatTextures}
 */
export function createCombatTextures(seed = 0xa11a2e) {
  const job = startCombatTextures(seed);
  while (!job.done) job.step(Infinity);
  return job.set;
}

/**
 * Begin painting the set, a few frames at a time.
 *
 * The whole set is a few hundred milliseconds of rasterising, and painting it in one go inside a
 * simulation step froze the main thread for 233 ms and lost eight steps the first time a player
 * chose New Descent — against this project's own rule that nothing discards a step in unthrottled
 * play. So it is a **budgeted job**, like the fog-of-war reveal and the map's rolling sweep:
 * `main.js` spends a few frames of it per step on the loading screen, and the set is ready before
 * the first frame of play.
 *
 * `set` is filled in progressively and is safe to install at any point — a frame that has not been
 * painted yet is simply absent, and the renderer falls back to frame 0 — but `done` is what says
 * every pose exists.
 * @param {number} [seed]
 * @returns {{set: CombatTextures, done: boolean, step: (budget: number) => boolean, total: number, painted: number}}
 */
export function startCombatTextures(seed = 0xa11a2e) {
  const usedSeed = Number.isFinite(seed) ? Number(seed) : 0xa11a2e;
  const root = createRng(usedSeed);
  const fork = (/** @type {string} */ name) => root.fork(name).u32();

  /** @type {CombatTextures} */
  const set = {
    seed: usedSeed,
    crawler: new Array(ENEMY_FRAME_COUNT),
    wraith: new Array(ENEMY_FRAME_COUNT),
    gorger: new Array(ENEMY_FRAME_COUNT),
    thief: new Array(ENEMY_FRAME_COUNT),
    flame: new Array(FLAME_FRAMES),
    sword: new Array(SWORD_FRAMES),
    pick: new Array(PICK_SWING_FRAMES),
    tips: new Array(SWORD_FRAMES),
  };
  // One flat list of thunks, so the budget is simply "how many of these to run".
  /** @type {Array<() => void>} */
  const work = [];
  for (const kind of CREATURE_KINDS) {
    const def = CREATURES[kind];
    // Forked by kind NAME, so a kind's art never depends on which kinds were painted before it.
    const kseed = fork(kind);
    const frames = set[kind];
    for (let v = 0; v < ENEMY_VIEWS; v++) {
      const yaw = (v / ENEMY_VIEWS) * Math.PI * 2;
      for (let g = 0; g < ENEMY_FRAMES; g++) {
        const idx = enemyFrameIndex(v, -1, g);
        const gait = g / ENEMY_FRAMES;
        work.push(() => {
          frames[idx] = finishStippled((st) => paintCreature(def, yaw, gait, 0, kseed, 0, 0, st), false);
        });
      }
    }
    for (const [pose, yaw, gait, action, tilt, fall] of POSES) {
      const idx = enemyFrameIndex(0, pose);
      work.push(() => {
        frames[idx] = finishStippled((st) => paintCreature(def, yaw, gait, action, kseed, tilt, fall, st), false);
      });
    }
  }
  const flameSeed = fork('flame');
  for (let i = 0; i < FLAME_FRAMES; i++) {
    work.push(() => {
      set.flame[i] = finishStippled((st) => paintCarriedFlame(flameSeed, i, st), true);
    });
  }
  for (let i = 0; i < SWORD_FRAMES; i++) {
    work.push(() => {
      set.sword[i] = finishStippled((st) => paintSword(i, st), false);
      // Measured here, off the frame that was just painted — the only place both the pose and its
      // rasterisation exist at once, and the only place the answer can be true.
      set.tips[i] = measureSwordTip(set.sword[i].indices);
    });
  }
  for (let i = 0; i < PICK_SWING_FRAMES; i++) {
    work.push(() => {
      // The same quantiser split the sword uses: flat on steel so the blade's bands hold together,
      // chunky on everything else.
      set.pick[i] = finishStippled(
        (st) => paintPickSwing(i, st, (ramp, t, x, y) => (ramp === RAMPS.steel ? rampPickFlat(ramp, t) : rampPickChunky(ramp, t, x, y))),
        false,
      );
    });
  }

  let cursor = 0;
  const job = {
    set,
    total: work.length,
    painted: 0,
    done: false,
    /**
     * Paint up to `budget` more frames.
     * @param {number} budget
     * @returns {boolean} true once every frame exists
     */
    step(budget) {
      const n = budget > 0 ? budget : 1;
      for (let k = 0; k < n && cursor < work.length; k++) work[cursor++]();
      job.painted = cursor;
      job.done = cursor >= work.length;
      return job.done;
    },
  };
  return job;
}
