// @ts-check
/**
 * @file The shared kit every New Descent creature is built with (ARCHITECTURE.md §4.11, §4.13):
 * mesh transforms `models.js` has no angle for, the limb primitive, and the 2-D passes painted over
 * a rasterised creature — eyes, a rim light, a hood's void, a tattered hem.
 *
 * Split out of `enemies.js` in the Deep wave, when two creatures became four: a creature is now one
 * **descriptor** ({@link CreatureDef}) in its own file, `enemies.js` is the table of them plus the
 * one painter that reads it, and this file is what the descriptors share. Nothing here knows what
 * kinds exist.
 *
 * Node-safe and deterministic: no DOM, no randomness of its own.
 */

import { C, PALETTE_GLOW } from './palette.js';
import { tube } from './models.js';
import { SIZE, h01, putClip } from './textures.js';

/** @typedef {import('./models.js').Mesh} Mesh */
/** @typedef {import('./models.js').Material} Material */
/** @typedef {import('../core/types.js').EnemyKind} EnemyKind */

/**
 * What one frame's painter is told about the view it is finishing.
 * @typedef {Object} CreatureFrame
 * @property {number} yaw      radians; 0 = facing the camera
 * @property {number} pitch    radians; the pitch the mesh was rasterised with
 * @property {number} gait     0..1 phase through one stride
 * @property {number} action   0..1 rear / reach / lunge (a wind-up and a strike)
 * @property {number} fall     0 alive · 0..1 falling · 1 a body on the floor
 * @property {number} facing   0..1 how front-on the view is (`max(0, cos yaw)`)
 * @property {number} slide    how far a body was slid back along the view axis to stay on its card
 *   (`keepOnCard`); 0 for the living. A pass that hangs paint on a model point lifts its row by
 *   `slide · sin(pitch)`
 * @property {number} seed     this kind's own seed
 * @property {Uint8Array} stipple the frame's stipple mask (the ground shadow's penumbra)
 */

/**
 * One creature kind: everything `enemies.js` needs to paint it and `raycaster.js` needs to stand
 * it in the world. **A table row, not a branch** — adding a kind is adding one of these.
 * @typedef {Object} CreatureDef
 * @property {EnemyKind} kind
 * @property {number} scale      the billboard's height in tiles (`ENEMY_ART[kind].scale`)
 * @property {number} floorRow   texel row of the card the creature stands on
 * @property {boolean} warm      true when it takes the sconces' amber like the cobbles do; false
 *   for a creature that is cold by construction (the wraith)
 * @property {ReadonlyArray<Material>} mats
 * @property {boolean} shadows   self-shadowing (the expensive half of a frame's paint)
 * @property {number} contact    radius, model texels, of the solid contact shadow
 * @property {number} gaitMax    the largest mean consecutive-gait-frame silhouette IoU this kind's
 *   walk may show, averaged over one view and taken at its WORST view. Declared per kind rather
 *   than shared because the four do not make the same promise: the Pilferer scampers (0.801) and
 *   the wraith deliberately drifts with no legs at all (0.930), so one number over all of them
 *   either exempts the walkers or forbids the drifter. A kind above its own bound is SLIDING down
 *   the corridor with its limbs moving, which is what the Gorger shipped doing at 0.949
 * @property {number} viewMax    the largest front-vs-back silhouette IoU this kind may show. A
 *   creature that looks the same coming and going tells the player nothing about which way it is
 *   facing. Per kind for the same reason: a hooded column has almost no front/back asymmetry to
 *   give (0.913) and a six-legged crawler has plenty (0.710)
 * @property {(gait:number, action:number, fall:number) => Mesh} mesh  the posed mesh, already
 *   scaled to fill the card; `fall` > 0 asks for the dying / dead body
 * @property {(ramp:Uint8Array, t:number, x:number, y:number) => number} pick  ramp quantiser
 * @property {(buf:Uint8Array, frame:CreatureFrame) => void} finish  the painted passes: eyes, hem…
 */

// ─── Mesh helpers ────────────────────────────────────────────────────────────────────────────

/**
 * Rotate a mesh about the z axis (the screen plane) and translate it, in place.
 *
 * `models.js` renders a yaw and a pitch but no **roll**, and a sword swing is very largely a roll:
 * the blade comes over high and right and falls across the view. Baking the roll into the geometry
 * before rasterising is what buys it, and it costs nothing at runtime — these meshes are built once,
 * at paint time, and thrown away.
 * @param {Mesh} m
 * @param {number} angle radians, positive = anticlockwise on screen
 * @param {number} dx texels
 * @param {number} dy texels
 * @returns {Mesh} the same mesh
 */
export function rollMesh(m, angle, dx, dy) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  for (let i = 0; i < m.p.length; i += 3) {
    const x = m.p[i];
    const y = m.p[i + 1];
    m.p[i] = x * c - y * s + dx;
    m.p[i + 1] = x * s + y * c + dy;
    const nx = m.n[i];
    const ny = m.n[i + 1];
    m.n[i] = nx * c - ny * s;
    m.n[i + 1] = nx * s + ny * c;
  }
  return m;
}

/**
 * Rotate a mesh about the **y** axis (its own upright axis), in place.
 *
 * The companion to {@link rollMesh}, and the difference between them is the difference between
 * turning a blade's flat toward the eye and pointing the whole sword away from it. `renderMesh`'s
 * `yaw` rotates about the axis of the WORLD, which is the same thing only while the model still
 * stands upright; once a sword has been rolled 86 degrees, yawing it swings its length out of the
 * screen plane and the blade foreshortens by `cos(yaw)`. Spin first, roll second, render at yaw 0,
 * and the flat turns while the length stays.
 * @param {Mesh} m
 * @param {number} angle radians
 * @returns {Mesh} the same mesh
 */
export function spinMesh(m, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  for (let i = 0; i < m.p.length; i += 3) {
    const x = m.p[i];
    const z = m.p[i + 2];
    m.p[i] = x * c + z * s;
    m.p[i + 2] = -x * s + z * c;
    const nx = m.n[i];
    const nz = m.n[i + 2];
    m.n[i] = nx * c + nz * s;
    m.n[i + 2] = -nx * s + nz * c;
  }
  return m;
}

/**
 * Scale a whole mesh about the model origin, in place.
 *
 * The creatures are authored at whatever size reads well as geometry and then scaled to **fill the
 * 64-texel card**, because the card's rows are the creature's resolution: the first pass of the
 * crawler used 18 of 64 rows, so three quarters of its sprite was empty air and the thing that
 * reached the screen was 18 texels of detail stretched over a monster. Filling the card is worth
 * more than any amount of tuning the billboard's world height.
 * @param {Mesh} m
 * @param {number} k
 * @returns {Mesh} the same mesh
 */
export function scaleMesh(m, k) {
  for (let i = 0; i < m.p.length; i++) m.p[i] *= k;
  return m;
}

/**
 * Scale a mesh unevenly about the model origin, in place, fixing the normals as it goes.
 *
 * This is what turns a lathe into a **blade**. A surface of revolution swept over four segments has
 * a diamond cross-section; squash one axis and it becomes a lens — two angled faces a side meeting
 * at a sharp edge, which is exactly a sword's section. A normal does not scale like a position
 * (it scales by the inverse), so it is corrected and renormalised here rather than left to point
 * somewhere plausible-looking and light wrongly.
 * @param {Mesh} m
 * @param {number} sx @param {number} sy @param {number} sz
 * @returns {Mesh} the same mesh
 */
export function scaleMeshXYZ(m, sx, sy, sz) {
  const ix = 1 / sx;
  const iy = 1 / sy;
  const iz = 1 / sz;
  for (let i = 0; i < m.p.length; i += 3) {
    m.p[i] *= sx;
    m.p[i + 1] *= sy;
    m.p[i + 2] *= sz;
    let nx = m.n[i] * ix;
    let ny = m.n[i + 1] * iy;
    let nz = m.n[i + 2] * iz;
    const l = Math.hypot(nx, ny, nz) || 1;
    m.n[i] = nx / l;
    m.n[i + 1] = ny / l;
    m.n[i + 2] = nz / l;
  }
  return m;
}

/**
 * A rounded limb: a tube whose ends are closed by a short taper, so a leg does not end in a
 * visible open pipe at the two or three screen pixels it occupies.
 * @param {Mesh} m
 * @param {ReadonlyArray<readonly [number, number, number]>} path
 * @param {number} radius
 * @param {number} mat
 * @returns {void}
 */
export function limb(m, path, radius, mat) {
  tube(m, path, radius, mat, 6);
}

/**
 * Rotate a mesh about the x axis (tip it forward or back), in place.
 *
 * `renderMesh`'s pitch tips the whole *view*; this tips one *part* — a lathe is a solid of
 * revolution about the vertical, so a hunched back or a slumped corpse is a lathe built upright
 * and then pitched over before it joins the rest of the body.
 * @param {Mesh} m
 * @param {number} angle radians, positive = the top moves toward +z (the front)
 * @param {number} py @param {number} pz the pivot, model units
 * @returns {Mesh} the same mesh
 */
export function pitchMesh(m, angle, py, pz) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  for (let i = 0; i < m.p.length; i += 3) {
    const y = m.p[i + 1] - py;
    const z = m.p[i + 2] - pz;
    m.p[i + 1] = y * c - z * s + py;
    m.p[i + 2] = y * s + z * c + pz;
    const ny = m.n[i + 1];
    const nz = m.n[i + 2];
    m.n[i + 1] = ny * c - nz * s;
    m.n[i + 2] = ny * s + nz * c;
  }
  return m;
}

/**
 * Raise or drop a mesh along y, in place.
 *
 * The primitive `scale`/`pitch`/`roll`/`spin` left out, and the one a **gait bob** needs: a heavy
 * creature's mass rises and falls over its planted limbs, so the torso (and everything hung on it)
 * moves while the feet stay where they were put. Normals are unchanged — a translation does not
 * turn a surface.
 * @param {Mesh} m
 * @param {number} dy texels, positive = up
 * @returns {Mesh} the same mesh
 */
export function liftMesh(m, dy) {
  for (let i = 1; i < m.p.length; i += 3) m.p[i] += dy;
  return m;
}

/**
 * Append one mesh to another (vertex indices rebased).
 * @param {Mesh} into
 * @param {Mesh} part
 * @returns {Mesh} `into`
 */
export function joinMesh(into, part) {
  const base = into.p.length / 3;
  for (let i = 0; i < part.p.length; i++) into.p.push(part.p[i]);
  for (let i = 0; i < part.n.length; i++) into.n.push(part.n[i]);
  for (let i = 0; i < part.t.length; i += 4) into.t.push(part.t[i] + base, part.t[i + 1] + base, part.t[i + 2] + base, part.t[i + 3]);
  return into;
}

/**
 * Drop a mesh onto the floor: translate it so its lowest vertex sits at `y = lift`.
 *
 * A body that has been rolled onto its side or squashed flat no longer has its feet at the origin,
 * and a corpse hovering two texels over its own shadow is the thing a player notices.
 * @param {Mesh} m
 * @param {number} [lift]
 * @returns {Mesh} the same mesh
 */
export function groundMesh(m, lift = 0) {
  let lo = Infinity;
  for (let i = 1; i < m.p.length; i += 3) if (m.p[i] < lo) lo = m.p[i];
  if (!(lo < Infinity)) return m;
  for (let i = 1; i < m.p.length; i += 3) m.p[i] += lift - lo;
  return m;
}

/**
 * Slide a mesh so the middle of its footprint (its x and z extents) sits on the model origin.
 *
 * A creature that has fallen forward has moved: its mass is now a body-length in front of where it
 * stood, and rendered about the old origin it runs off the edge of its card at every yaw but one.
 * The billboard is drawn centred on the enemy's position, so the body should be centred on it too.
 * @param {Mesh} m
 * @returns {Mesh} the same mesh
 */
export function centreMesh(m) {
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < m.p.length; i += 3) {
    if (m.p[i] < x0) x0 = m.p[i];
    if (m.p[i] > x1) x1 = m.p[i];
    if (m.p[i + 2] < z0) z0 = m.p[i + 2];
    if (m.p[i + 2] > z1) z1 = m.p[i + 2];
  }
  if (!(x0 < Infinity)) return m;
  const dx = (x0 + x1) * 0.5;
  const dz = (z0 + z1) * 0.5;
  for (let i = 0; i < m.p.length; i += 3) {
    m.p[i] -= dx;
    m.p[i + 2] -= dz;
  }
  return m;
}

/**
 * Slide a mesh back along the **view** axis, just far enough that nothing of it is drawn below
 * `maxRow` of the card. Returns how far it moved (model units; 0 when it already fitted).
 *
 * The view is pitched, so anything nearer the eye than the origin is drawn *below* the card's
 * floor row, by `depth · sin(pitch)` texels. A standing creature has almost nothing in front of its
 * feet; a body sprawled toward the camera does, and with a floor row near the bottom of the card
 * its near edge falls off the sprite. Moving it straight back changes neither where it is drawn
 * across the card nor its height off the floor — only which part of it the card's centre is over.
 * @param {Mesh} m
 * @param {number} yaw @param {number} pitch the view the mesh is about to be rasterised with
 * @param {number} originRow
 * @param {number} maxRow last card row the mesh may touch
 * @returns {number} the slide, ≥ 0
 */
export function keepOnCard(m, yaw, pitch, originRow, maxRow) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  if (!(sp > 0.01)) return 0;
  let low = -Infinity;
  for (let i = 0; i < m.p.length; i += 3) {
    const z1 = -m.p[i] * sy + m.p[i + 2] * cy;
    const row = originRow - (m.p[i + 1] * cp - z1 * sp);
    if (row > low) low = row;
  }
  if (!(low > maxRow)) return 0;
  const d = (low - maxRow) / sp;
  for (let i = 0; i < m.p.length; i += 3) {
    m.p[i] += d * sy;
    m.p[i + 2] -= d * cy;
  }
  return d;
}

// ─── Painted passes ──────────────────────────────────────────────────────────────────────────

/**
 * Palette index the ground shadow is painted in.
 *
 * Exported so `enemies.test.mjs` can measure a creature's BODY separately from the shadow it casts:
 * the body must stay inside its card (a monster with a flank clipped off is a bug), while the
 * shadow is allowed to run off the edge (a clipped shadow is just a shadow).
 */
export const SHADOW_INDEX = C.void;

/**
 * Paint glowing eyes into a finished creature buffer.
 *
 * Eyes are painted rather than modelled on purpose: they are one or two texels each, they must land
 * on the silhouette's front whatever the yaw, and a modelled eye at this size is a dark dot. Painted
 * points from the `fire` / `arcane` ramps are a **light** in the sprite, which is what a player
 * actually tracks down a corridor.
 * @param {Uint8Array} buf
 * @param {number} cx texel column of the head centre (projected, not guessed — see `eyeAnchor`)
 * @param {number} cy texel row of the head centre
 * @param {number} spread texels between the two eyes, already foreshortened by the projection
 * @param {number} bright palette index of the core; must be a `PALETTE_GLOW` colour
 * @param {number} halo palette index of the surrounding bloom; must be a `PALETTE_GLOW` colour
 * @param {number} facing 0..1 how front-on the view is (eyes vanish as it turns away)
 * @returns {void}
 */
export function paintEyes(buf, cx, cy, spread, bright, halo, facing) {
  // BOTH indices have to be self-lit, and this check is here because two of the three kinds that
  // call this got it wrong for a whole wave. `palette.js` states the promise in as many words - the
  // eye colours exist so a creature "resolves eyes-first instead of arriving fully painted" - and a
  // bloom painted in `fireEmber` (crawler) or `arcCyan` (wraith) is not a glow entry, so the
  // colormap fogs it away with the body and the eye that was supposed to arrive first is one texel.
  // Thrown, not clamped: a non-glow halo is an authoring mistake with no sensible fallback, it is
  // caught the first time the art is painted, and painting happens once per session off the hot path.
  if (PALETTE_GLOW[bright] !== 1 || PALETTE_GLOW[halo] !== 1) {
    throw new Error(`paintEyes: core ${bright} and halo ${halo} must both be PALETTE_GLOW colours`);
  }
  if (facing <= 0.08) return;
  const half = Math.max(1, Math.round(spread * 0.5));
  for (let side = -1; side <= 1; side += 2) {
    const ex = Math.round(cx + side * half);
    // A ONE-texel core with a cross-shaped bloom — not the 3×3 block the first pass drew. At the
    // range a crawler is actually fought its card is magnified several times, and a 3×3 block of
    // flat fire became two glowing red *squares*: the creature read as having windows rather than
    // eyes. A point with arms is still a point when it is six screen pixels across.
    // The bloom is painted only over the creature itself, so an eye never spills into the
    // transparency key and leaves a dot floating beside the silhouette.
    for (const [dx, dy] of EYE_BLOOM) {
      const x = ex + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) continue;
      if (buf[(y << 6) | x] === 0) continue;
      putClip(buf, x, y, halo);
    }
    if (buf[(cy << 6) | ex] !== 0 || facing > 0.6) putClip(buf, ex, cy, bright);
  }
}

/** Where an eye's bloom lands: the four orthogonal neighbours only, so the glow stays a point. */
const EYE_BLOOM = Object.freeze([[-1, 0], [1, 0], [0, -1], [0, 1]]);

/**
 * Trace a bright rim along the lit edges of a silhouette.
 *
 * A texel is on the rim when it is painted and its neighbour toward the light is not. One texel
 * wide: at 240p that is all there is room for, and more reads as an outline rather than as light.
 * @param {Uint8Array} buf
 * @param {number} index palette index of the rim
 * @returns {void}
 */
export function rimLight(buf, index) {
  // Walked back to front so a texel promoted to the rim cannot itself seed the next one.
  for (let y = SIZE - 1; y >= 1; y--) {
    for (let x = SIZE - 1; x >= 1; x--) {
      const i = (y << 6) | x;
      const here = buf[i];
      // Empty, or the creature's own cast shadow — a shadow does not have a lit edge, and rimming
      // it promoted shadow texels into body ones, which pushed the silhouette out to the card edge.
      if (here === 0 || here === SHADOW_INDEX) continue;
      // A self-lit texel is not an edge that catches the light, it IS the light, and a rim painted
      // over one is strictly worse than no rim. This cost the wraith its eyes for two waves: its
      // cowl is painted in `SHADOW_INDEX`, which counts as not-solid below, so every eye texel with
      // a void texel to its left or above it was promoted to `shroudPale` — the creature shipped
      // with 2 glow texels where 10 were painted, and the one thing it is supposed to resolve by
      // was the thing being erased. `enemies.test.mjs` gates the surviving count per kind.
      if (PALETTE_GLOW[here] === 1) continue;
      const left = buf[i - 1];
      const up = buf[i - SIZE];
      const solid = (/** @type {number} */ v) => v !== 0 && v !== SHADOW_INDEX;
      // Lit from up and to the left, matching every other model in the game.
      if (solid(left) && solid(up)) continue;
      buf[i] = index;
    }
  }
}

/**
 * Sink a dark ellipse into the hood, so the cowl reads as an opening rather than as a dark hat.
 *
 * Painted over the creature only — never into the transparency key — so the hole stays inside the
 * silhouette however the hood is turned.
 * @param {Uint8Array} buf
 * @param {number} cx @param {number} cy centre, texels
 * @param {number} rx @param {number} ry radii, texels
 * @returns {void}
 */
export function voidCowl(buf, cx, cy, rx, ry) {
  if (!(rx > 0.5) || !(ry > 0.5)) return;
  const x0 = Math.max(0, Math.floor(cx - rx));
  const x1 = Math.min(SIZE - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const y1 = Math.min(SIZE - 1, Math.ceil(cy + ry));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y << 6) | x;
      if (buf[i] === 0) continue;
      const dx = (x + 0.5 - cx) / rx;
      const dy = (y + 0.5 - cy) / ry;
      const d = dx * dx + dy * dy;
      if (d > 1) continue;
      // Black at the centre, the robe's own deepest shadow at the rim, so the hole has a lip.
      buf[i] = d > 0.55 ? C.shroudShadow : C.void;
    }
  }
}

/**
 * Tatter the bottom edge of a shape so a robe ends in rags rather than on a clean arc.
 * @param {Uint8Array} buf
 * @param {number} seed
 * @param {number} fromRow first row to erode
 * @returns {void}
 */
export function tatterHem(buf, seed, fromRow, stipple) {
  for (let x = 0; x < SIZE; x++) {
    // How deep this column's rag is cut, from a smooth-ish noise so neighbouring columns agree.
    const cut = Math.floor(h01(x, 0, seed) * 5 + h01(x >> 1, 7, seed) * 3);
    for (let k = 0; k < cut; k++) {
      const y = fromRow + 6 - k;
      if (y < fromRow || y >= SIZE) continue;
      const i = (y << 6) | x;
      // Cut the robe, never the shadow underneath it: a stippled texel is the ground shadow's
      // penumbra, and eating it would leave the creature hovering over a hole.
      if (stipple[i] === 1) continue;
      buf[i] = 0;
    }
  }
}
