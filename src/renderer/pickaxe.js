// @ts-check
/**
 * @file The pickaxe pickup (`ItemKind` `'pick'`, ARCHITECTURE.md §4.13): a single-use tool that
 * knocks the wall ahead into floor, found in secret chambers and on the odd dead end.
 *
 * Modelled with `models.js` and rasterised once into an ordinary 64×64 sprite frame, exactly like
 * the oil flask: a still image standing on the floor with its shadow painted in, so it neither
 * spins nor bobs (a bob would lift the shadow off the cobbles with it).
 *
 * Read order at 240p, which is what the shapes are sized for: the long pale **T** says "tool"; the
 * head's two tapering, curved steel arms — far wider than the haft is thick — say "pick" rather
 * than "hammer" or "cross"; the bright tips say "steel". It leans, head up, because a pickaxe lying
 * flat is a line on the floor at the range a pickup has to be spotted from.
 *
 * Imports `models.js` and `palette.js` only. The ramp quantiser is **handed in** rather than
 * imported, because it lives in `textures.js` and `textures.js` imports this file: a cycle between
 * the two would make module evaluation order part of the contract.
 */

import { C, RAMPS } from './palette.js';
import { createMesh, lathe, renderMesh, tube } from './models.js';

/** @typedef {import('./models.js').Mesh} Mesh */

/**
 * Texel row the pickaxe's art rests on (the foot of the haft). The raycaster anchors this row to
 * the floor with the map scroll's formula, so it is exported rather than re-derived there.
 */
export const PICK_FLOOR_ROW = 56;

/** Yaw of the single still view, radians: enough of a turn that the head's two arms differ in length. */
const PICK_YAW = 0.5;

/** How far the whole tool leans over, radians (a roll in the screen plane, baked into the mesh). */
const PICK_LEAN = -0.3;

/** @type {import('./models.js').Material[]} */
const PICK_MATS = [
  // 0 haft: ash, matte.
  { ramp: RAMPS.wood, albedo: 0.95, spec: 0.12, shine: 12, ambient: 0.42 },
  // 1 head: forged steel with a hard narrow highlight, so the arms read as metal and not as bone.
  // BRIGHT: at 0.62 the head came out the colour of the iron grate and the whole tool read as a
  // dark scythe. It is the steel that has to catch the eye across a chamber.
  { ramp: RAMPS.steel, albedo: 0.95, spec: 1.3, shine: 36, ambient: 0.36 },
  // 2 the eye of the head (the collar the haft passes through) and the grip binding: darker, so
  // the joint between wood and steel is a visible line.
  { ramp: RAMPS.steel, albedo: 0.3, spec: 0.4, shine: 20, ambient: 0.16 },
  // 3 the two points: pinned bright — they are the part that says "sharp".
  { ramp: RAMPS.steel, albedo: 1.15, spec: 1.6, shine: 50, ambient: 0.5 },
];

/**
 * The pickaxe, built upright with the foot of its haft at the model origin, then leaned.
 * @returns {Mesh}
 */
function pickaxeMesh() {
  const m = createMesh();
  // Haft: a slightly swelling shaft, thicker at the head where it is wedged.
  lathe(m, [[0, 0], [2.3, 0.4], [2.1, 6], [2.0, 22], [2.4, 36], [2.7, 40]], 0, { segs: 10 });
  // Grip binding near the foot.
  lathe(m, [[2.5, 3], [2.8, 4.5], [2.8, 9], [2.5, 10.5]], 2, { segs: 10 });
  // The eye: a squat collar round the top of the haft.
  lathe(m, [[0, 36.5], [3.6, 37], [4, 39.5], [3.6, 42.5], [0, 43]], 2, { segs: 12 });
  // The two arms: curved down toward their points, tapering. Built as several short tubes of
  // falling radius, because `tube` has one radius per call and a constant-width arm is a crowbar.
  for (let side = -1; side <= 1; side += 2) {
    /** @type {Array<[number, number, number]>} */
    const spine = [];
    for (let k = 0; k <= 6; k++) {
      const u = k / 6;
      // A shallow arc: out along x, drooping with the square of the distance.
      // (5, not 9: a deeper droop turned the head into a scythe blade.)
      spine.push([side * (3 + u * 19), 40.5 - u * u * 5, 0]);
    }
    for (let k = 0; k < 6; k++) {
      const r = 3 - k * 0.4;
      tube(m, [spine[k], spine[k + 1]], r, k >= 5 ? 3 : 1, 6);
    }
    // The point: one last short, very thin run.
    const tip = spine[6];
    tube(m, [tip, [tip[0] + side * 3.2, tip[1] - 2.8, 0]], 0.7, 3, 5);
  }
  // Lean the whole tool (a roll about z, which `renderMesh` has no angle for).
  const c = Math.cos(PICK_LEAN);
  const s = Math.sin(PICK_LEAN);
  for (let i = 0; i < m.p.length; i += 3) {
    const x = m.p[i];
    const y = m.p[i + 1];
    m.p[i] = x * c - y * s;
    m.p[i + 1] = x * s + y * c;
    const nx = m.n[i];
    const ny = m.n[i + 1];
    m.n[i] = nx * c - ny * s;
    m.n[i + 1] = nx * s + ny * c;
  }
  // The lean carries the head sideways; slide the tool back so the whole thing sits mid-card.
  for (let i = 0; i < m.p.length; i += 3) m.p[i] -= 7;
  return m;
}

/**
 * Paint the pickaxe into a fresh 64×64 index buffer.
 * @param {Uint8Array} stipple out-param: half-shade shadow texels are marked 1
 * @param {(ramp: Uint8Array, t: number, x: number, y: number) => number} pick ramp quantiser
 *   (`textures.js` hands in `rampPickFlat`)
 * @returns {Uint8Array}
 */
export function paintPickaxe(stipple, pick) {
  const buf = new Uint8Array(64 * 64);
  renderMesh(
    pickaxeMesh(),
    PICK_MATS,
    {
      yaw: PICK_YAW,
      // Seen from a little above, like the flask: the eye is half a tile up and this is on the floor.
      pitch: 0.24,
      originRow: PICK_FLOOR_ROW,
      // Higher than the flask's lamp: this is a tall thin object, and under the flask's light its
      // shadow was a streak running off the right edge of the card.
      light: [-0.3, 1.5, 0.4],
      shadows: true,
      outline: true,
      ground: { index: C.void, contact: 5, stipple },
    },
    pick,
    buf,
  );
  return buf;
}
