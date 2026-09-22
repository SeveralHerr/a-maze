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
import { addFist } from './hand.js';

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
  //
  // The pickup was once the darkest thing on the floor (mean luma 43 against the oil flask's 76 and
  // a gem's 133, on a floor whose own mean is around 40) and the sparsest with it — 547 lit texels
  // in a 46x45 box, 26% fill, against the flask's 55%, because a pick is mostly the gap between its
  // arms. It was brightened for that, correctly. But the brightening was applied to the HAFT as a
  // flat lift — albedo 1.35 over an ambient of 0.78 — and `tone = albedo * (amb + (1 - amb) * diff)`
  // then has a MINIMUM of 1.053 at diff 0. The whole haft clamped to the top of the wood ramp for
  // every texel under every light: measured, 100% of every one of the eight swing poses on
  // `woodHilite` alone, 1 of the ramp's 6 body steps, against 7/7 for the head beside it and 7/7
  // for the sword. A bright silhouette with a dark edge is a shape, not a material — the same
  // sentence that condemned this head's ambient of 0.66 two rounds earlier, left standing on the
  // wood because only the steel was re-measured.
  //
  // 0.78 -> 0.20 lets the light draw the haft again: 5-6 of 6 body steps on every pose, no step
  // holding more than 47%. The ambient is LOWER than the head's 0.26 on purpose — ash is matte and
  // takes no specular to speak of, so its shape has to come from the diffuse term alone.
  { ramp: RAMPS.wood, albedo: 1.05, spec: 0.12, shine: 12, ambient: 0.2 },
  // 1 head: forged steel with a hard narrow highlight, so the arms read as metal and not as bone.
  //
  // At 0.62 albedo the head came out the colour of the iron grate and the tool read as a dark
  // scythe; at 1.15 with an ambient FLOOR of 0.66 it read as a white one. An ambient that high is
  // the whole head sitting near the top of the ramp before the light has said anything, and the
  // measurement showed exactly that: 87% of the pick's steel was either the outline (40%) or the
  // ramp's top two steps (47%), with 14% left for everything between. A silhouette with a bright
  // edge is a shape, not a material — the sword over the same texels runs 37/26/14/8/8/4/3 across
  // the whole ramp. Dropped until the LIGHT draws the head instead of the ambient, which also puts
  // the mining tool back under the blade in brightness where it belongs (it averaged 92-97 against
  // the sword's 68-75). The floor pickup's own brightness is guarded separately, by
  // `textures.test.mjs` — that is the gate that made this bright in the first place and it still
  // holds.
  { ramp: RAMPS.steel, albedo: 0.9, spec: 1.3, shine: 36, ambient: 0.26 },
  // 2 the eye of the head (the collar the haft passes through) and the grip binding: darker, so
  // the joint between wood and steel is a visible line.
  { ramp: RAMPS.steel, albedo: 0.34, spec: 0.4, shine: 20, ambient: 0.3 },
  // 3 the two points: still the brightest thing on the tool — they are the part that says "sharp" —
  // but a point, not a coat of paint. Its ambient is the head's plus a step, so the points read
  // against the arms rather than merging with them into one white crescent.
  { ramp: RAMPS.steel, albedo: 1.08, spec: 1.6, shine: 50, ambient: 0.36 },
  // 4 gauntlet and 5 knuckles: only the first-person swing uses these, and they are the SAME two
  // materials the sword's hand is drawn with — the player has one pair of hands, and two tools whose
  // gauntlets were tuned separately would be two different hands.
  { ramp: RAMPS.gauntlet, albedo: 0.86, spec: 0.5, shine: 22, ambient: 0.34 },
  { ramp: RAMPS.gauntlet, albedo: 1.05, spec: 0.7, shine: 26, ambient: 0.4 },
];

/**
 * The same tool, lit for the FLOOR.
 *
 * A pickup lying in a dark chamber and a pickaxe held up in front of a torch are two different
 * jobs, and one material list cannot do both: the pickup has to be legible across a room at 240p
 * (`textures.test.mjs` holds it above mean luma 60, because it once shipped at 43 and was the
 * darkest thing on the floor), while the held tool must not out-shine the sword the player fights
 * with. Sharing the list meant every step that made the icon readable made the head in the hand a
 * whiter crescent, and the two gates simply traded. Only the steel differs — the haft, the binding
 * and both gauntlet materials are shared, because the player has one pair of hands and one pick.
 * @type {import('./models.js').Material[]}
 */
const PICK_ITEM_MATS = PICK_MATS.map((m, i) =>
  // 0 haft: the pickup keeps the flat, bright ash the held tool just gave up, and this is a
  // measurement rather than an oversight. The floor sprite is ONE view, and in it the haft's
  // normals barely vary: swept across albedo 1.05-1.30 and ambient 0.20-0.44, the pickup's haft
  // never fell below 93% of its body on a single ramp step — the light has nothing to draw with
  // here, unlike the eight swing poses where the same change buys 5-6 steps. Spreading it is
  // therefore all cost and no shape: every value that moved the haft off the ramp's top also took
  // the sprite's mean luma from 69.7 to 57.1 at best, under the 60 that `textures.test.mjs` holds
  // it above precisely because it once shipped at 43 and was walked past. Banding this needs
  // EXPLICIT value structure — a drawn shadow strip down one side — not a lighting change, and
  // that is a geometry job this pass did not open. Recorded in STATUS as an open issue.
  i === 0
    ? { ...m, albedo: 1.35, ambient: 0.78 }
    : i === 1
      ? { ...m, albedo: 1.1, ambient: 0.48 }
      : i === 3
        ? { ...m, albedo: 1.2, ambient: 0.54 }
        : m,
);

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
    PICK_ITEM_MATS,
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

// ─── The first-person swing (§4.13) ────────────────────────────────────────────

/**
 * Frames in the dig stroke. Eight, not fourteen: a dig has no telegraph to sell — the wall is down
 * before the first frame is on screen — so the whole list is the blow and its recovery.
 */
export const PICK_SWING_FRAMES = 8;

/**
 * Where the fist sits on the card, and how far the head is from it, in texels.
 *
 * 30, not the pickup's 40. The head and the fist are a fixed distance apart, so the reach is the
 * constraint on whether BOTH can be on a 64-texel card: at 40 every pose that put the head where a
 * raised pick belongs put the fist at x 73, and the tool came out as a head with no hand on it —
 * which is the exact defect this animation exists to fix, reintroduced at the other end.
 */
const SWING_ORIGIN_ROW = 58;
const SWING_REACH = 30;

/** How far the pickup's geometry is shrunk to reach `SWING_REACH`. */
const SWING_SCALE = 0.75;

/**
 * The pickaxe as a HELD tool: the same geometry the pickup is built from, upright about the grip,
 * with no lean and no slide (both of those exist to pose the thing standing on a floor), plus the
 * gauntlet closed around the haft.
 * @returns {Mesh}
 */
function pickSwingMesh() {
  const m = createMesh();
  // Haft, running up +y out of the fist. Shorter at the foot than the pickup's, because a hand is
  // wrapped round that end and a stub of haft below the fist is all that shows.
  lathe(m, [[0, -6], [2.3, -4], [2.1, 6], [2.0, 22], [2.4, 36], [2.7, 40]], 0, { segs: 10 });
  // The eye: a squat collar round the top of the haft.
  lathe(m, [[0, 36.5], [3.6, 37], [4, 39.5], [3.6, 42.5], [0, 43]], 2, { segs: 12 });
  // The two arms: curved down toward their points, tapering — the shape that says "pick" rather
  // than "hammer" (see the pickup's note).
  for (let side = -1; side <= 1; side += 2) {
    /** @type {Array<[number, number, number]>} */
    const spine = [];
    for (let k = 0; k <= 6; k++) {
      const u = k / 6;
      spine.push([side * (3 + u * 19), 40.5 - u * u * 5, 0]);
    }
    for (let k = 0; k < 6; k++) tube(m, [spine[k], spine[k + 1]], 3 - k * 0.4, k >= 5 ? 3 : 1, 6);
    const tip = spine[6];
    tube(m, [tip, [tip[0] + side * 3.2, tip[1] - 2.8, 0]], 0.7, 3, 5);
  }
  // The tool shrinks to `SWING_REACH`; the hand does NOT — it is a hand, and it is the same size
  // whichever tool it is holding.
  for (let i = 0; i < m.p.length; i++) m.p[i] *= SWING_SCALE;
  return addFist(m, 4, 5);
}

/**
 * Where the pickaxe sits for one frame of the stroke.
 *
 * The placement is DERIVED, exactly as the sword's is: `dx`/`dy` are solved so the head lands on
 * the screen point (mx, my) whatever the roll is. Hand-typing the grip offset per pose is how five
 * of the sword's fourteen poses ended up with the tip off the card — the grip is the one end of the
 * tool nobody is looking at, so it is the one end that must not be the anchor.
 * @param {number} i 0…`PICK_SWING_FRAMES`−1
 * @returns {{roll:number, dx:number, dy:number, yaw:number}}
 */
function pickPose(i) {
  /** @type {ReadonlyArray<readonly [number, number, number, number]>} */
  const poses = [
    // roll (radians, + = anticlockwise on screen), the screen point the HEAD sits on, and yaw.
    // The stroke runs from the upper RIGHT down across the middle of the view, the same way the
    // sword's does: two tools that cut in opposite directions read as two different hands.
    // The yaws stay SHALLOW (0.3 at most). A pick is read by its two arms, and past about 0.4 the
    // far one foreshortens into the near one and the head becomes a hammer.
    [-0.55, 47, 26, 0.3], // 0 raised, head high and out to the right
    [-0.30, 44, 22, 0.26], // 1 cocked: the last of the lift
    [0.05, 36, 22, 0.2], // 2 breaking forward
    [0.40, 27, 28, 0.15], // 3 driving down
    [0.70, 19, 36, 0.1], // 4 the blow, head across the middle of the view
    [0.50, 23, 34, 0.15], // 5 the rebound off the stone
    [0.20, 32, 29, 0.2], // 6 recovering
    [-0.30, 43, 25, 0.26], // 7 back toward rest
  ];
  const q = poses[i < 0 ? 0 : i >= poses.length ? poses.length - 1 : i];
  const roll = q[0];
  const dx = q[1] - 32 + Math.sin(roll) * SWING_REACH;
  const dy = SWING_ORIGIN_ROW - q[2] - Math.cos(roll) * SWING_REACH;
  return { roll, dx, dy, yaw: q[3] };
}

/**
 * Paint one frame of the first-person dig into a fresh 64×64 index buffer.
 * @param {number} i 0…`PICK_SWING_FRAMES`−1
 * @param {Uint8Array} stipple out-param (unused: a held tool casts no ground shadow)
 * @param {(ramp: Uint8Array, t: number, x: number, y: number) => number} pick ramp quantiser
 * @returns {Uint8Array}
 */
export function paintPickSwing(i, stipple, pick) {
  const buf = new Uint8Array(64 * 64);
  const pose = pickPose(i);
  const mesh = pickSwingMesh();
  // Roll about the fist, then slide, exactly as the sword's poses do.
  const c = Math.cos(pose.roll);
  const sn = Math.sin(pose.roll);
  for (let k = 0; k < mesh.p.length; k += 3) {
    const x = mesh.p[k];
    const y = mesh.p[k + 1];
    mesh.p[k] = x * c - y * sn + pose.dx;
    mesh.p[k + 1] = x * sn + y * c + pose.dy;
    const nx = mesh.n[k];
    const ny = mesh.n[k + 1];
    mesh.n[k] = nx * c - ny * sn;
    mesh.n[k + 1] = nx * sn + ny * c;
  }
  renderMesh(
    mesh,
    PICK_MATS,
    {
      yaw: pose.yaw,
      pitch: 0,
      originRow: SWING_ORIGIN_ROW,
      // From the upper left, like the sword's: the two tools are in the same hand in the same
      // corridor, and a lamp that moved between them would read as two different scenes.
      // …and toward the eye (+z 1.1, not 0.6). A pick's head is TWO arms, and at the yaws the stroke
      // turns through, the near one is edge-on to a side light and came out as dark grey against a
      // dark corridor — so the tool read as a one-armed adze. A lamp with the player in it lights
      // both arms, which is also where the torch actually is.
      light: [-0.55, 0.8, 1.1],
      shadows: false,
      outline: true,
    },
    pick,
    buf,
  );
  return buf;
}
