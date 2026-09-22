// @ts-check
/**
 * @file The crawler (ARCHITECTURE.md §4.11): wide, low, six legs out past a segmented shell, warm
 * chitin that takes the firelight, a low cluster of ember eyes.
 *
 * One {@link CreatureDef} — see `creature-kit.js` for the shape and `enemies.js` for the table it
 * joins. The living mesh and materials are unchanged from before the kind tables existed
 * (`enemies.test.mjs` pins their hash); the **body** (`fall` > 0) is the Deep wave's (§4.13).
 */

import { C, RAMPS } from './palette.js';
import { createMesh, lathe, projectPoint } from './models.js';
import { rampPickChunky, rampPickFlat } from './textures.js';
import { groundMesh, limb, paintEyes, rollMesh, scaleMesh } from './creature-kit.js';

/** @typedef {import('./models.js').Mesh} Mesh */
/** @typedef {import('./creature-kit.js').CreatureDef} CreatureDef */

/**
 * Texel row of the crawler's model-space origin (the floor its legs stand on).
 *
 * The card fill was pulled back (1.55 → 1.38) because its antennae reached the card's edge at the
 * diagonal yaws and were clipped off; `scale` is raised in step, so the creature is the same size
 * in the world and simply has a margin to turn around in.
 */
const CRAWLER_ORIGIN_ROW = 54;

/** How much the crawler's mesh is scaled up to fill its card. See {@link scaleMesh}. */
const CRAWLER_FILL = 1.38;

/** @type {import('./models.js').Material[]} */
const CRAWLER_MATS = [
  // 0 carapace: waxy, with a HARD narrow specular — a high `shine` keeps the highlight to a band
  // along the shell's ridge instead of a broad sheen, and that band is the only thing separating
  // three domes from one orange blob at the size the creature is actually seen.
  { ramp: RAMPS.chitin, albedo: 0.58, spec: 1.25, shine: 42, ambient: 0.2 },
  // 1 legs and underside: matte, and DARKER THAN THE SHELL BUT NOT DARK. Pushing this to 0.2 to
  // separate the legs did the exact opposite at corridor distance: the colormap crushes its dark end,
  // so legs, body shadow, outline and cast shadow all landed on the same two ramp steps and the
  // creature became a brown blob with two orange eyes. A lit leg has to sit a couple of ramp steps
  // ABOVE `chitinShadow`; the one-texel dark outline is what separates one limb from the next.
  { ramp: RAMPS.chitin, albedo: 0.46, spec: 0.25, shine: 18, ambient: 0.26 },
  // 2 mandibles: bone-pale against the shell, which is what makes the front end read as a head.
  { ramp: RAMPS.map, albedo: 0.92, spec: 0.5, shine: 20, ambient: 0.38 },
  // 3 abdomen and 4 head: the SAME shell, deliberately a couple of ramp steps apart from the thorax
  // and from each other. Three domes of one material merged into a single brown mass at the range
  // the creature fills the view — a specular ridge separates a segment from the air around it, not
  // from the segment behind it. Different albedos are what make it read as segmented.
  { ramp: RAMPS.chitin, albedo: 0.42, spec: 0.9, shine: 34, ambient: 0.16 },
  { ramp: RAMPS.chitin, albedo: 0.78, spec: 1.4, shine: 48, ambient: 0.26 },
];

/**
 * The crawler: three domed segments front to back, six legs out past the body, two mandibles and
 * a pair of antennae.
 *
 * The segments are separate lathes rather than one long body because a lathe is radially symmetric,
 * and a single dome would look identical from every yaw — the offsets along z are what make the
 * six views actually different. The legs do the rest.
 * @param {number} gait 0..1 phase through one stride
 * @param {number} rear 0..1 how far the front is reared up (a wind-up and a strike rear)
 * @returns {Mesh}
 */
function crawlerMesh(gait, rear) {
  const m = createMesh();
  const lift = rear * 5;
  // Abdomen, thorax, head — decreasing domes along +z (forward).
  lathe(m, [[0, 1], [7, 1.5], [9.6, 3.5], [10.2, 7], [8.6, 10], [5, 12], [0, 12.6]], 3, { segs: 16, cz: -8.5 });
  lathe(m, [[0, 1.5], [6.5, 2], [8.4, 4.5], [8.6, 8], [6.8, 10.6], [3.6, 12], [0, 12.4]], 0, { segs: 16, cz: 0.5 });
  lathe(m, [[0, 2 + lift], [4.6, 2.6 + lift], [5.8, 5 + lift], [5.4, 7.8 + lift], [3.4, 9.4 + lift], [0, 10 + lift]], 4, {
    segs: 14,
    cz: 9,
  });

  // Six legs, three a side, alternating tripod gait: a real insect moves 1/3/5 with 2/4/6, which is
  // what stops four frames of leg animation reading as a shuffle.
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1;
    for (let k = 0; k < 3; k++) {
      const tripod = (k + side) & 1;
      const ph = (gait + tripod * 0.5) * Math.PI * 2;
      const swing = Math.sin(ph);
      const step = Math.max(0, Math.cos(ph)) * 2.6;
      const zRoot = 5 - k * 6.5;
      const zTip = zRoot + swing * 4.5;
      const knee = 9 + step * 0.4;
      limb(
        m,
        [
          [sx * 5, 6, zRoot],
          [sx * 11, knee, zRoot + swing * 1.6],
          [sx * 15.5, 5.5 + step, zTip],
          [sx * 17, 0.6 + step * 1.1, zTip + swing * 1.2],
        ],
        1.35,
        1,
      );
    }
  }

  // Mandibles: forward and slightly down, opening as the creature rears.
  const open = 0.9 + rear * 2.4;
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1;
    limb(
      m,
      [
        [sx * 2.4, 5 + lift, 12],
        [sx * (2.6 + open), 4 + lift, 15.5],
        [sx * (1.6 + open * 0.6), 3 + lift, 18.5],
      ],
      1.15,
      2,
    );
  }
  // Antennae: thin, swept back, and they sway with the gait — the one soft thing on it. Kept SHORT
  // and swept upward rather than outward: at the diagonal yaws a longer pair swung out past the
  // 64-texel card and had its tips clipped, which is the one part of a silhouette nobody notices is
  // missing and everybody notices is wrong.
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1;
    const sway = Math.sin(gait * Math.PI * 2 + side) * 1.2;
    limb(
      m,
      [
        [sx * 2.6, 10 + lift, 11],
        [sx * 4.6, 14 + lift, 13 + sway],
        [sx * 6.4, 17 + lift, 14.5 + sway * 1.4],
      ],
      0.7,
      1,
    );
  }
  return m;
}

/**
 * The crawler's body (§4.13): **on its back, legs curled over its belly** — the one pose that says
 * "dead insect" at any size. A killed crawler now lies there for the whole floor, and the first
 * death frames were the standing creature pitched toward the camera, which read as a crawler
 * rearing at you from the floor.
 *
 * Built the right way up with the legs folded *under* it, then rolled over: at `fall` 0.5 it is on
 * its side, halfway through tipping; at 1 it is belly-up, and `groundMesh` rests the shell on the
 * cobbles.
 * @param {number} fall 0..1
 * @returns {Mesh}
 */
function crawlerBody(fall) {
  const m = createMesh();
  lathe(m, [[0, 1], [7, 1.5], [9.6, 3.5], [10.2, 7], [8.6, 10], [5, 12], [0, 12.6]], 3, { segs: 16, cz: -8.5 });
  lathe(m, [[0, 1.5], [6.5, 2], [8.4, 4.5], [8.6, 8], [6.8, 10.6], [3.6, 12], [0, 12.4]], 0, { segs: 16, cz: 0.5 });
  lathe(m, [[0, 2], [4.6, 2.6], [5.8, 5], [5.4, 7.8], [3.4, 9.4], [0, 10]], 4, { segs: 14, cz: 9 });
  // Legs: drawn in and folded under the belly, more tightly the further gone it is. Each pair
  // curls a little differently, because six identical hooks read as a comb.
  const curl = 0.45 + fall * 0.55;
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1;
    for (let k = 0; k < 3; k++) {
      const zRoot = 5 - k * 6.5;
      const tuck = curl * (0.85 + ((k + side) & 1) * 0.3);
      limb(
        m,
        [
          [sx * 5, 5, zRoot],
          [sx * (12 - tuck * 2), 3 - tuck * 3, zRoot + (k - 1) * 1.5],
          [sx * (10.5 - tuck * 4), -2 - tuck * 3.6, zRoot + (k - 1) * 2.5],
          // Hooked back IN toward the belly. Left reaching outward, six legs stood a body's height
          // over the shell like a cage; a dead insect's legs are clenched.
          [sx * (4.6 - tuck * 1.6), -1.4 - tuck * 2.4, zRoot + (k - 1) * 2],
        ],
        1.35,
        1,
      );
    }
    // Mandibles, slack and open.
    limb(m, [[sx * 2.4, 5, 12], [sx * 4.4, 4, 15], [sx * 4.8, 2.5, 17.5]], 1.15, 2);
  }
  rollMesh(m, fall * Math.PI * 0.97, 0, 0);
  // Flattened as it goes down. Without this the corpse is 129% of the standing crawler's height
  // and 124% of its area, while every other kind falls to 42-64% and 55-86% — because the crawler
  // is the one that is already LOW and WIDE on its feet, so rolling it over trades nothing away and
  // the death pose's higher tilt puts its whole 25-unit length on the card's vertical. A corpse
  // bigger than the thing that was alive is why the remains read as a swollen orange mound rather
  // than as a dead crawler. `enemies.test.mjs` pins the family it now belongs to.
  const squash = 1 - 0.55 * Math.sqrt(fall);
  for (let i = 1; i < m.p.length; i += 3) m.p[i] *= squash;
  for (let i = 1; i < m.n.length; i += 3) m.n[i] /= squash;
  for (let i = 0; i < m.n.length; i += 3) {
    const l = Math.hypot(m.n[i], m.n[i + 1], m.n[i + 2]) || 1;
    m.n[i] /= l;
    m.n[i + 1] /= l;
    m.n[i + 2] /= l;
  }
  return groundMesh(m, 0.5);
}

/**
 * Ramp picker: flat on the shell's big smooth lathes, chunky-dithered elsewhere (the mandibles).
 *
 * Same reasoning as the oil flask's `oilPick` — a dither across a large curved body alternates two
 * ramp steps over the whole surface, and at the two or three screen pixels a texel covers that reads
 * as a checkerboard painted on the shell rather than as a gradient.
 * @param {Uint8Array} ramp @param {number} t @param {number} x @param {number} y
 * @returns {number}
 */
function crawlerPick(ramp, t, x, y) {
  return ramp === RAMPS.chitin ? rampPickFlat(ramp, t) : rampPickChunky(ramp, t, x, y);
}

/** @type {CreatureDef} */
export const CRAWLER = Object.freeze({
  kind: 'crawler',
  // Card height in tiles. A creature fills roughly half its card, so the number is larger than the
  // height it reads at: the crawler stands about knee-high.
  scale: 1.55,
  floorRow: CRAWLER_ORIGIN_ROW,
  // Takes the sconces' amber like the cobbles do — half of what tells it from the wraith.
  warm: true,
  mats: CRAWLER_MATS,
  // Self-shadowing: its legs and mandibles cross its own shell, which is what makes a lump of
  // chitin read as a body with limbs in front of it.
  shadows: true,
  // `contact` is the solid core of the ground shadow, in MODEL texels — and the mesh has just been
  // scaled up to fill the card, so the first pass's 13 became a black slab wider than the creature
  // standing on it. A contact shadow should read as the dark where a body meets the floor, never
  // as a hole in it.
  contact: 7,
  mesh: (gait, action, fall) => scaleMesh(fall > 0 ? crawlerBody(fall) : crawlerMesh(gait, action), CRAWLER_FILL),
  // Measured 0.851 / 0.710; the bounds carry ~0.03 of slack so a re-lay of the legs does not go
  // red for nothing. See `CreatureDef` for what they mean.
  gaitMax: 0.88,
  viewMax: 0.75,
  pick: crawlerPick,
  finish(buf, f) {
    // A body's eyes are out: a corpse takes ordinary light and nothing on it glows. (They go out
    // on the way down, too — the anchors below are the STANDING head's, and the head has moved.)
    if (f.fall > 0) return;
    // Eye anchors are MODEL-space points run through the same projection the mesh was rasterised
    // with (`projectPoint`, §4.5 — the hook `textures.js` uses to hang the flame on the sconce).
    // The first pass guessed a texel row from a formula, and on the wraith the guess landed the eyes
    // in mid-air above the hood: a pair of cyan dots floating off the top of the creature.
    const lift = f.action * 5;
    const k = CRAWLER_FILL;
    const l = projectPoint(-3.2 * k, (7.5 + lift) * k, 12.5 * k, f.yaw, f.pitch, CRAWLER_ORIGIN_ROW);
    const r = projectPoint(3.2 * k, (7.5 + lift) * k, 12.5 * k, f.yaw, f.pitch, CRAWLER_ORIGIN_ROW);
    paintEyes(
      buf,
      Math.round((l.sx + r.sx) * 0.5),
      Math.round((l.sy + r.sy) * 0.5),
      Math.abs(r.sx - l.sx),
      C.eyeEmber,
      // The bloom is `eyeEmber` too, not `fireEmber`. `fireEmber` is the flame ramp's second step
      // and carries no `PALETTE_GLOW` flag, so the four bloom texels were fogged away with the rest
      // of the carapace and the crawler arrived as a shape with two dots rather than eyes-first:
      // measured, two surviving glow texels on the card and ZERO after a 40 px box downsample.
      // There is no dimmer ember with the flag (the palette is at 255 of 256 and a second warm glow
      // step is not worth the last slot), so core and bloom are the same colour and the eye is a
      // five-texel point of ember instead of a one-texel one.
      C.eyeEmber,
      f.facing,
    );
  },
});
