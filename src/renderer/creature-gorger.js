// @ts-check
/**
 * @file The Gorger (ARCHITECTURE.md §4.13): huge, hunched and heavy. It hunts the *other*
 * creatures, the player hears it long before they see it, and when they do see it it has to be
 * worth the dread — so it very nearly fills the corridor.
 *
 * | what reads, in order          | how                                                          |
 * |-------------------------------|--------------------------------------------------------------|
 * | mass                          | a hump-backed egg of a torso, ~0.95 tiles tall, broader at    |
 * |                               | the shoulder than the wraith is anywhere                      |
 * | it walks on its knuckles      | forelimbs thicker than the wraith's whole arm, planted wide   |
 * | the wrong kind of mouth       | a small low-slung head over a **vertical** maw that runs down |
 * |                               | the chest, ringed with bone-pale teeth                        |
 * | it is looking at you          | a cluster of small ember eyes — glow colours, so they arrive  |
 * |                               | out of the dark before the body does (`PALETTE_GLOW`)          |
 * | temperature                   | bruised purple-brown hide: not the crawler's warm chitin, not |
 * |                               | the wraith's cold shroud                                       |
 *
 * One {@link CreatureDef}; see `creature-kit.js` for the shape and `enemies.js` for the table.
 * Authored directly at card size (`GORGER_FILL` is 1): this creature was designed against the
 * 64-texel card from the start, where the first two were scaled up to fit it afterwards.
 */

import { C, RAMPS } from './palette.js';
import { createMesh, lathe, projectPoint } from './models.js';
import { SIZE, putClip, rampPickChunky, rampPickFlat } from './textures.js';
import { centreMesh, groundMesh, joinMesh, liftMesh, limb, pitchMesh, scaleMesh, scaleMeshXYZ } from './creature-kit.js';

/** @typedef {import('./models.js').Mesh} Mesh */
/** @typedef {import('./creature-kit.js').CreatureDef} CreatureDef */
/** @typedef {import('./creature-kit.js').CreatureFrame} CreatureFrame */

/**
 * Texel row of the floor under the MIDDLE of it. Not the bottom of the card: the view is pitched,
 * so anything forward of the origin is drawn lower than the origin row, and its fists are planted
 * a quarter of a card in front of it. At 60 the knuckles were off the bottom edge.
 */
const GORGER_ORIGIN_ROW = 56;

/** Mesh scale onto the card. 1: authored at card size (see the file header). */
const GORGER_FILL = 1;

/** @type {import('./models.js').Material[]} */
const GORGER_MATS = [
  // 0 hide: a wet, heavy skin. A broad soft specular (low `shine`) puts a sheen along the hump,
  // which is the line that says "back" from every yaw.
  // (Kept NARROW and weak: the ramp's top step is a cold grey, and at spec 0.55 / shine 12 a
  // quarter of the torso was that grey — a rubber ball, not a hide.)
  { ramp: RAMPS.hide, albedo: 0.5, spec: 0.34, shine: 26, ambient: 0.2 },
  // 1 head, lips and spines: the same hide, two steps down, so the head reads as set INTO the
  // shoulders rather than as a lump on the front of them.
  { ramp: RAMPS.hide, albedo: 0.36, spec: 0.3, shine: 10, ambient: 0.14 },
  // 2 teeth: bone, the palest thing on it, and the only warm one. Teeth ONLY — the claws answered
  // to this material too, which made a set of bone claws the brightest thing on the creature,
  // brighter than the six ember eyes that are supposed to win its silhouette. A predator's eyes go
  // first; the claws are material 5.
  { ramp: RAMPS.map, albedo: 1.0, spec: 0.4, shine: 18, ambient: 0.42 },
  // 3 forelimbs: a step brighter than the torso, because they are in front of it and a limb the
  // same tone as the body behind it is not a limb at 240p.
  { ramp: RAMPS.hide, albedo: 1.0, spec: 0.3, shine: 24, ambient: 0.26 },
  // 4 head: its OWN material, not the lips-and-spines one it used to share. Two reasons. A reviewer
  // could not measure the head at all while three different parts answered to one index; and at
  // albedo 0.36 a skull thrust out in front of the torso was DARKER than the mass behind it, which
  // is backwards for the part nearest the light. Brightest of the hide materials after the
  // forelimbs, so the read down the front of the creature is forelimbs, then head, then torso.
  { ramp: RAMPS.hide, albedo: 0.86, spec: 0.34, shine: 20, ambient: 0.3 },
  // 5 claws: bone like the teeth, four fifths of their albedo. Three hang off each fist at the
  // bottom of the card, where nothing else is bright, and at the teeth's 1.0 they out-shone the six
  // ember eyes that are supposed to win the silhouette. 0.62 was tried first and went too far the
  // other way - off a real frame the claws fell to `mapShadow`/`mapDark` and the fists lost their
  // points entirely. 0.8 keeps them bone and leaves the eyes, which are `PALETTE_GLOW` and never
  // dim, the brightest thing on the creature at every distance.
  { ramp: RAMPS.map, albedo: 0.8, spec: 0.35, shine: 16, ambient: 0.3 },
];

/**
 * Where the pieces of the pose are, shared by the mesh and by the painted passes (the maw and the
 * eyes are hung on these with `projectPoint`, so they cannot drift off the geometry).
 * @typedef {Object} GorgerPose
 * @property {number} hunch    radians the torso is pitched forward
 * @property {number} headY    model y of the centre of the head
 * @property {number} headZ    model z of the centre of the head
 * @property {number} mawTop   model y of the top of the maw
 * @property {number} mawBot   model y of the bottom of the maw
 * @property {number} mawZ     model z of the maw's surface
 * @property {number} gape     half-width of the maw, model units
 */

/**
 * @param {number} action 0..1 how far it has reared
 * @returns {GorgerPose}
 */
function gorgerPose(action) {
  return {
    hunch: 0.34 - action * 0.3,
    headY: 28 + action * 7,
    headZ: 24 - action * 4,
    mawTop: 27 + action * 6,
    mawBot: 9 + action * 3,
    mawZ: 17.5 - action * 4,
    gape: 3.6 + action * 3.2,
  };
}

/**
 * How far the mass rides up and down over one stride, model units.
 *
 * WHY it exists: without it the Gorger's consecutive gait frames shared 0.944 of their silhouette
 * head-on (the worst of the four kinds - the Pilferer is 0.801), which on screen is a creature
 * *sliding* down the corridor with its arms moving. A knuckle-walker's body drops onto each planted
 * fist and is levered up by the next, so the bob runs at **twice** the stride frequency: two
 * forelimbs, two dips a cycle. Small - 2.6 of the ~50 units the body stands tall, about 5 % -
 * because the read wanted is weight, not a bounce. At 2.6 the mean consecutive-frame silhouette IoU
 * over all six views is 0.834 (0.876 at its worst view), against 0.911 / 0.949 with no bob at all.
 */
const GORGER_BOB = 2.6;

/**
 * The bob at a gait phase: 0 at rest, `-GORGER_BOB` at the bottom of a dip. It only ever goes
 * DOWN, and that is a clearance decision, not a style one - a symmetric bob put the hump 1.015
 * tiles up a 1.000-tile corridor on two frames of every four (`enemies.test.mjs` gates it).
 *
 * ONE function, because the mesh and the painted passes (the maw, the eye cluster) have to agree
 * about where the body is or the mouth slides off the chest.
 * @param {number} gait 0..1
 * @returns {number} model units, 0 down to -`GORGER_BOB`
 */
function gorgerBob(gait) {
  return (Math.cos(gait * Math.PI * 4) - 1) * 0.5 * GORGER_BOB;
}

/**
 * Where the back spines are rooted, as `[y, torso radius at y]` on the upright torso profile —
 * crown to rump.
 */
const GORGER_SPINE = Object.freeze([
  [47, 9.6],
  [42, 15],
  [36, 18.4],
  [29, 20],
  [22, 20.3],
  [15, 17.8],
]);

/**
 * The Gorger, alive.
 * @param {number} gait 0..1 phase through one knuckle-walking stride
 * @param {number} action 0..1 reared up (a wind-up, a strike, and feeding)
 * @returns {Mesh}
 */
function gorgerMesh(gait, action) {
  const m = createMesh();
  const pose = gorgerPose(action);
  const ph = gait * Math.PI * 2;
  // The whole mass rolls a little from side to side as it walks: a heavy thing shifts its weight.
  const sway = Math.sin(ph) * 1.1;
  // Everything carried ON the body - torso, spines, head, lips - is built into `upper` and lifted by
  // the stride bob as one piece; the limbs stay where they were planted (see `GORGER_BOB`).
  const upper = createMesh();

  // ── Torso ── an egg, built upright and pitched forward into a hunch, so the top of the lathe
  // becomes the shoulder hump and the back slopes away behind it.
  const torso = createMesh();
  lathe(torso, [[0, 7], [11, 8], [17.5, 14], [20.5, 23], [19.5, 33], [15, 42], [8.5, 48], [0, 50]], 0, { segs: 20 });
  scaleMeshXYZ(torso, 1, 1, 0.82);
  joinMesh(upper, pitchMesh(torso, pose.hunch, 9, -2));

  // ── Spines ── a ragged row down the back. They break the hump's outline, which from the side
  // and from behind is otherwise a smooth dome — i.e. a boulder.
  // Staggered either side of the midline and kept LOW: a single row of tall ones collapses, seen
  // from the front, into one post on top of the hump — and the creature becomes a pumpkin.
  // Each is planted ON the back: a point of the torso's rear midline, carried through the same
  // squash and pitch the torso got. (The first pass guessed the positions and buried all but one
  // of them inside the hump, which is how the back views came out as a boulder.) Bone-tipped, so
  // the row reads from behind — which is how a Gorger hunting something else is usually seen.
  const hc = Math.cos(pose.hunch);
  const hs = Math.sin(pose.hunch);
  for (let k = 0; k < GORGER_SPINE.length; k++) {
    const [y, r] = GORGER_SPINE[k];
    const bx = (k & 1 ? 2.6 : -2.6) + sway * 0.3;
    /** @param {number} out @param {number} up @returns {[number, number, number]} */
    const at = (out, up) => {
      const py = y + up - 9;
      const pz = -(r * 0.82 + out) + 2;
      return [bx * (1 + out * 0.08), py * hc - pz * hs + 9, py * hs + pz * hc - 2];
    };
    limb(upper, [at(-1.5, 0), at(2.2, 1.2)], 2.4 - k * 0.22, 1);
    limb(upper, [at(2.2, 1.2), at(5.2 - k * 0.4, 2.6)], 1.3 - k * 0.1, 2);
  }

  // ── Head ── small for the body, LOW, and thrust a long way out in FRONT of the chest.
  //
  // The head cannot break this creature's OUTLINE and no amount of moving it will: the torso is an
  // egg of radius 20 and the skull is radius 7.4, so from every yaw the head falls inside the
  // silhouette. Measured, headZ 20 -> 28 -> 32 moves the front-vs-back silhouette IoU by 0.000 and
  // dropping headY to 21 with it moves it by +0.002 (the wrong way). What a forward head buys is
  // DEPTH: at headZ 30 the skull stands ~13 texels clear of the pitched torso's front face instead
  // of ~5, so with `shadows: true` it throws a shadow back onto the chest and reads as a head
  // instead of as a bulge. Its own material (4) finishes the job, and the SILHOUETTE is separated
  // by the limbs, which is where the measurement said the lever actually is.
  //
  // 24 and not further, because forward is SIDEWAYS at an oblique yaw: a point z ahead of the
  // origin lands 0.866 z to the right at the 60-degree view, so headZ 30 put the skull's flank at
  // card column 65 of 64. Everything below that reaches forward is bounded the same way, and
  // `enemies.test.mjs` now measures all four kinds for it instead of the two it used to.
  lathe(
    upper,
    [[0, pose.headY - 7], [5, pose.headY - 6], [7.4, pose.headY - 2], [7.2, pose.headY + 3], [4.8, pose.headY + 6.4], [0, pose.headY + 7.4]],
    4,
    { segs: 14, cz: pose.headZ },
  );

  // ── Lips ── two ridges down the chest either side of the maw. The maw itself is painted (it is a
  // hole, like the wraith's cowl); these give it edges that catch the light.
  for (let side = -1; side <= 1; side += 2) {
    limb(
      upper,
      [
        [side * (pose.gape * 0.5 + 1.2), pose.mawTop + 1, pose.mawZ - 1.5],
        [side * (pose.gape + 2.4), (pose.mawTop + pose.mawBot) * 0.5, pose.mawZ + 1],
        [side * (pose.gape * 0.5 + 1.2), pose.mawBot - 1, pose.mawZ - 3.5],
      ],
      2.3,
      1,
    );
  }
  joinMesh(m, liftMesh(upper, gorgerBob(gait)));

  // ── Forelimbs ── the thickest thing on it after the torso, planted on their knuckles out past
  // the shoulders. Alternating stride; rearing lifts both off the floor and spreads them.
  for (let side = -1; side <= 1; side += 2) {
    const a = ph + (side < 0 ? 0 : Math.PI);
    const swing = Math.sin(a) * 4 * (1 - action);
    // 9, not 3.2. At 3.2 a fist rose a twentieth of the creature's height and the walk read as a
    // slide; 9 lifts it clear of the floor between plants, which is what a knuckle-walk looks like.
    const lift = Math.max(0, Math.cos(a)) * 9 * (1 - action) + action * 27;
    const spread = action * 3;
    const sx = side * (14.5 + spread * 0.4);
    const ex = side * (19 + spread);
    const wx = side * (18 + spread * 1.6);
    /** @type {[number, number, number]} */
    const shoulder = [sx + sway, 37 + action * 4, 5];
    /** @type {[number, number, number]} */
    const elbow = [ex + sway * 0.5, 21 + lift * 0.75, 9 + swing * 0.4 + action * 3];
    /** @type {[number, number, number]} */
    // Planted forward of the shoulder, and only just. Mass forward of the origin is drawn LOW from
    // the front and HIGH from behind, which is the one lever that measurably separates this
    // creature's front from its back - and it is also the lever the card cannot afford, because
    // forward is sideways at an oblique yaw (see the head). At z 22 the front-vs-back silhouette
    // IoU came down to 0.798 and the fists and claws were sheared off by the right edge of the card
    // at two of the six views. So the fists stay near where they were and the separation is bought
    // BEHIND the creature instead, by the hind feet, which are narrower and cost half as much.
    const wrist = [wx, 6.8 + lift, 12 + swing + action * 5];
    limb(m, [shoulder, elbow], 5.6, 3);
    limb(m, [elbow, wrist], 4.9, 3);
    // The fist: a blob bigger than the wrist, which is what makes the arm read as ending in a
    // weight rather than in a point.
    lathe(m, [[0, wrist[1] - 5.6], [4.2, wrist[1] - 4.8], [5.4, wrist[1] - 1.4], [4.5, wrist[1] + 2.2], [0, wrist[1] + 3.3]], 3, {
      segs: 12,
      cx: wrist[0],
      cz: wrist[2] + 1,
    });
    // Three claws off the front of it.
    for (let c = -1; c <= 1; c++) {
      limb(
        m,
        [
          [wrist[0] + c * 2.2, wrist[1] - 3.2, wrist[2] + 3.4],
          [wrist[0] + c * 2.7, wrist[1] - 5.2, wrist[2] + 6.2],
        ],
        1.0,
        5,
      );
    }
  }

  // ── Hind legs ── short and bowed, mostly hidden by the mass in front of them; they matter from
  // the side and from behind, where without them it is a slug.
  for (let side = -1; side <= 1; side += 2) {
    const a = ph + (side < 0 ? Math.PI : 0);
    const swing = Math.sin(a) * 3;
    const lift = Math.max(0, Math.cos(a)) * 2;
    // Set BACK (z -14/-16, was -8/-6) instead of under the middle. With the forelimbs planted
    // forward the creature needed a rear footprint to match, and mass BEHIND the origin is drawn
    // high from the front and low from behind - the same lever as the fists, pulling the other way.
    // The two together take the front-vs-back silhouette IoU to 0.784.
    limb(m, [[side * 9 + sway, 15, -9], [side * 13.5, 8 + lift, -16 + swing * 0.5], [side * 12.5, 2.6 + lift, -18 + swing]], 4.6, 0);
    lathe(m, [[0, lift], [4.8, 0.6 + lift], [5.4, 2.8 + lift], [3, 5 + lift], [0, 5.6 + lift]], 0, { segs: 10, cx: side * 12.5, cz: -16 + swing });
  }
  return m;
}

/**
 * The Gorger's body (§4.13): **face down where it fell**, the hump a low mound, both forelimbs
 * flung out flat along the floor, the head turned on its side in front.
 *
 * Pitched forward, not rolled onto its side: a creature this broad on its side is as tall as it was
 * wide, and a corpse that still stands half a tile high reads as something crouching.
 * @param {number} fall 0..1
 * @returns {Mesh}
 */
function gorgerBody(fall) {
  const m = createMesh();
  const torso = createMesh();
  lathe(torso, [[0, 7], [11, 8], [17.5, 14], [20.5, 23], [19.5, 33], [15, 42], [8.5, 48], [0, 50]], 0, { segs: 20 });
  // It goes down AND slumps: the height comes out of it as the pitch goes in.
  scaleMeshXYZ(torso, 1 + fall * 0.08, 1 - fall * 0.12, 0.82 - fall * 0.22);
  joinMesh(m, pitchMesh(torso, 0.34 + fall * 1.05, 9, -2));
  for (let k = 0; k < 5; k++) {
    const t = k / 4;
    // Along the (now nearly horizontal) back.
    const bz = 24 - t * 30 - (1 - fall) * 14;
    const by = 12 + fall * 9 + (1 - fall) * (30 - t * 12) - t * 3;
    limb(m, [[0, by - 1.5, bz], [0.8, by + 3.4 - t, bz - 2]], 1.9 - t * 0.5, 1);
  }
  // The head, fallen forward onto the floor.
  const hy = 33 - fall * 26;
  const hz = 17 + fall * 13;
  lathe(m, [[0, hy - 7], [5, hy - 6], [7.4, hy - 2], [7.2, hy + 3], [4.8, hy + 6.4], [0, hy + 7.4]], 4, { segs: 14, cz: hz, cx: fall * 4 });
  // Forelimbs flung out: flat along the floor at full fall.
  for (let side = -1; side <= 1; side += 2) {
    const out = side * (19.5 + fall * 4);
    /** @type {[number, number, number]} */
    const wrist = [out, 6.5 - fall * 2.6, 13 + fall * (side < 0 ? 8 : 3)];
    limb(m, [[side * 14.5, 37 - fall * 27, 5 + fall * 8], [side * (20.5 + fall * 3), 21 - fall * 16, 9 + fall * 8]], 5.6, 3);
    limb(m, [[side * (20.5 + fall * 3), 21 - fall * 16, 9 + fall * 8], wrist], 4.9, 3);
    lathe(m, [[0, wrist[1] - 4], [4.6, wrist[1] - 3.4], [6, wrist[1] - 0.5], [5, wrist[1] + 2.6], [0, wrist[1] + 3.4]], 3, {
      segs: 12,
      cx: wrist[0],
      cz: wrist[2] + 1,
    });
    for (let c = -1; c <= 1; c++) {
      limb(m, [[wrist[0] + c * 2.6, wrist[1] - 1.6, wrist[2] + 5.5], [wrist[0] + c * 3.4, wrist[1] - 2.6, wrist[2] + 9.2]], 1.05, 5);
    }
  }
  for (let side = -1; side <= 1; side += 2) {
    limb(m, [[side * 9, 15 - fall * 8, -9], [side * (14 + fall * 4), 8 - fall * 4, -10 - fall * 4], [side * (13 + fall * 7), 2.6, -8 - fall * 9]], 4.8, 0);
  }
  // A seventh smaller at full fall, and the fling pulled in with it. Sprawled, the body is longer
  // than it stood wide, and at the three-quarter yaw the death frames are painted at the flung
  // forelimb ran off the LEFT edge of the card - which `enemies.test.mjs` never looked for, because
  // it iterated a hand-written `['crawler', 'wraith']` and this creature was not in it. Nobody
  // measures a corpse; everybody notices an arm with a flat end.
  return groundMesh(centreMesh(scaleMesh(m, 1 - fall * 0.14)), 0);
}

/**
 * The maw: a vertical hole down the chest, black at the centre, ringed with teeth.
 *
 * Painted over the creature only, like the wraith's cowl, so it can never spill into the
 * transparency key. The teeth are single bone texels alternating down both edges with their points
 * turned inward — at the size this is seen, two columns of pale dots either side of a black slit is
 * exactly what "teeth" is.
 * @param {Uint8Array} buf
 * @param {number} cx @param {number} top @param {number} bottom texels
 * @param {number} half half-width, texels, already foreshortened by the view
 * @returns {void}
 */
function paintMaw(buf, cx, top, bottom, half) {
  if (!(half > 0.9) || !(bottom - top > 4)) return;
  const bone = RAMPS.map;
  const y0 = Math.max(0, Math.round(top));
  const y1 = Math.min(SIZE - 1, Math.round(bottom));
  for (let y = y0; y <= y1; y++) {
    const t = (y - y0) / (y1 - y0); // 0 top → 1 bottom
    // A leaf shape: pointed at both ends, widest a little above the middle.
    const w = half * Math.sin(Math.PI * Math.pow(t, 0.85)) + 0.35;
    const from = Math.round(cx - w);
    const to = Math.round(cx + w);
    for (let x = from; x <= to; x++) {
      if (x < 0 || x >= SIZE) continue;
      const i = (y << 6) | x;
      if (buf[i] === 0) continue;
      const edge = x === from || x === to;
      if (edge && to - from >= 3 && ((y - y0) & 1) === 0) {
        // A tooth: pale at the root, and (when the maw is wide enough) a darker point inside it.
        buf[i] = bone[bone.length - 1];
        const inner = x === from ? x + 1 : x - 1;
        if (to - from >= 6) putClip(buf, inner, y, bone[bone.length - 3]);
      } else if (edge) {
        buf[i] = C.sealShadow; // gum
      } else if (buf[i] !== bone[bone.length - 3] || ((y - y0) & 1) === 1) {
        // The throat: the darkest red at the rim, black down the middle.
        buf[i] = Math.abs(x - cx) > w * 0.55 ? C.sealShadow : C.void;
      }
    }
  }
}

/** The eye cluster, as model-space offsets from the head's centre: `[x, y, z]`. Not symmetrical. */
const GORGER_EYES = Object.freeze([
  [-2.6, 3.4, 6.4],
  [2.4, 3.8, 6.5],
  [-5, 1.2, 5.2],
  [4.8, 0.6, 5.4],
  [-0.8, 0.8, 7.2],
  [1.6, -1.4, 7],
]);

/**
 * Ramp picker: flat on the hide (big smooth lathes), chunky-dithered on teeth and claws.
 * @param {Uint8Array} ramp @param {number} t @param {number} x @param {number} y
 * @returns {number}
 */
function gorgerPick(ramp, t, x, y) {
  return ramp === RAMPS.hide ? rampPickFlat(ramp, t) : rampPickChunky(ramp, t, x, y);
}

/** @type {CreatureDef} */
export const GORGER = Object.freeze({
  kind: 'gorger',
  // The body spans 55 of the card's 64 rows, so 1.14 stands it at 0.980 tiles: its hump is under
  // the 1-tile ceiling by a hand's breadth and at 0.998 tiles across it fills the corridor wall to
  // wall. `enemies.test.mjs` measures both, for every kind, against the corridor - a creature
  // taller than the ceiling has its head cut off by the top of the view at exactly the range it is
  // fought, which is what happened to the wraith the first time.
  scale: 1.14,
  floorRow: GORGER_ORIGIN_ROW,
  // It does NOT take the sconces' amber, and this is the single most player-visible number in the
  // file. The hide ramp is authored purple (hues 257/284/305/325), but `warm: true` reads the
  // colormap's top sconce-tint step, where the channel multipliers are r x1.38 / g x0.86 / b x0.45
  // with a blue gamma of 1.45: after that a texel's blue has to exceed 3.5x its red to still look
  // blue, which no bruise does. Measured off the painted card through the REAL colormap
  // (`enemies.test.mjs`, `gorgerHueShare`), the Gorger's lit texels at warm step 7 were **0.0 %**
  // purple and 99.2 % coral - a bright pink monster. At step 0 the same texels are 85.8 % purple
  // and the 9.5 % that is warm is the bone in its mouth, which should be.
  //
  // Pre-boosting blue in the ramp instead was tried and MEASURED: `hideMid` 0x553452 -> 0x3f2a6a
  // and `hideLight` 0x7c4f69 -> 0x5c3f7a made it WORSE, not better (56.4 % purple against 85.8 %),
  // because it drags the dark end of the ramp below hue 250 where the untinted gammas already take
  // it. Nothing survives step 7, so the only fix is not to read step 7. The wraith already refuses
  // the firelight for the same kind of reason; the Gorger now refuses it too, and standing in an
  // amber pool it is the one cold-purple thing in the frame - which is exactly the temperature
  // §4.13 gave it.
  warm: false,
  mats: GORGER_MATS,
  // Self-shadowing: the forelimbs and the head are in front of the torso, and the shadow they
  // throw back onto it is what separates them from it.
  shadows: true,
  contact: 9,
  mesh: (gait, action, fall) => scaleMesh(fall > 0 ? gorgerBody(fall) : gorgerMesh(gait, action), GORGER_FILL),
  // Measured 0.830 (worst view 0.878) and 0.789. The art this replaced measured 0.911 / 0.949 and
  // 0.817, so both bounds are RED for what shipped - which is the only reason to believe them. The
  // gait came from `GORGER_BOB` plus a real knuckle lift; the view separation came from planting
  // the hind feet behind the rump, because the head cannot break an egg of radius 20 and the card
  // cannot afford the fists any further forward. See `CreatureDef`.
  gaitMax: 0.86,
  viewMax: 0.81,
  pick: gorgerPick,
  finish(buf, f) {
    // A body: the maw is shut against the floor and the eyes are out.
    if (f.fall > 0) return;
    if (f.facing <= 0.1) return;
    const k = GORGER_FILL;
    const pose = gorgerPose(f.action);
    // The mouth and the eyes are on the BODY, and the body rides the stride bob (`gorgerBob`). Read
    // from the same function the mesh does, or the maw walks up and down the chest on its own.
    const bob = gorgerBob(f.gait);
    const top = projectPoint(0, (pose.mawTop + bob) * k, pose.mawZ * k, f.yaw, f.pitch, GORGER_ORIGIN_ROW);
    const bot = projectPoint(0, (pose.mawBot + bob) * k, (pose.mawZ - 3) * k, f.yaw, f.pitch, GORGER_ORIGIN_ROW);
    const l = projectPoint(-pose.gape * k, (18 + bob) * k, pose.mawZ * k, f.yaw, f.pitch, GORGER_ORIGIN_ROW);
    const r = projectPoint(pose.gape * k, (18 + bob) * k, pose.mawZ * k, f.yaw, f.pitch, GORGER_ORIGIN_ROW);
    paintMaw(buf, (top.sx + bot.sx) * 0.5, top.sy, bot.sy, Math.abs(r.sx - l.sx) * 0.5);
    // Eyes: a glow texel with one more under it — a cluster of 3×3 blooms this close together
    // merged into one orange smear. The one under it is `eyeEmber` as well, NOT `fireEmber`: the
    // flame ramp carries no `PALETTE_GLOW` flag, so half of every eye used to fog away with the
    // hide and the six-eye cluster arrived as three.
    const want = f.facing > 0.75 ? GORGER_EYES.length : f.facing > 0.4 ? 4 : 2;
    for (let e = 0; e < want; e++) {
      const [ox, oy, oz] = GORGER_EYES[e];
      const at = projectPoint(ox * k, (pose.headY + oy + bob) * k, (pose.headZ + oz) * k, f.yaw, f.pitch, GORGER_ORIGIN_ROW);
      const x = Math.round(at.sx);
      const y = Math.round(at.sy);
      if (x < 0 || y < 0 || x >= SIZE || y >= SIZE - 1 || buf[(y << 6) | x] === 0) continue;
      // The leading PAIR is 2 texels wide and 3 deep, the four behind it 1 by 2. Not decoration: a
      // single texel is
      // 0.2 of an output pixel once the card is sampled down to the 30 px a creature across a room
      // actually occupies, so six single-texel eyes disappeared entirely (measured: 12 glow texels
      // on the card, ZERO surviving a 30 px box downsample) and the promise that this thing arrives
      // eyes-first was kept by none of them. A 2x3 block fills a whole output pixel however the
      // grid falls, so the two that matter survive (20 on the card, 8 at 40 px, 2 at 30 px); the
      // other four keep the cluster from reading as a PAIR of lamps, which is the Pilferer's read
      // and not this one's.
      const wide = e < 2 ? 1 : 0;
      for (let dy = 0; dy <= 1 + wide; dy++) {
        for (let dx = 0; dx <= wide; dx++) {
          const px = x + dx;
          const py = y + dy;
          if (px >= SIZE || buf[(py << 6) | px] === 0) continue;
          buf[(py << 6) | px] = C.eyeEmber;
        }
      }
    }
  },
});
