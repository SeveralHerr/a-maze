// @ts-check
/**
 * @file The wraith (ARCHITECTURE.md §4.11): narrow, tall, a hanging robe with no legs, a cold
 * shroud that refuses the firelight, two cold points high in a black hood.
 *
 * One {@link CreatureDef} — see `creature-kit.js` for the shape and `enemies.js` for the table it
 * joins. The living mesh and materials are unchanged from before the kind tables existed
 * (`enemies.test.mjs` pins their hash); the **body** (`fall` > 0) is the Deep wave's (§4.13).
 */

import { C, RAMPS } from './palette.js';
import { createMesh, lathe, projectPoint } from './models.js';
import { rampPickChunky, rampPickFlat } from './textures.js';
import { groundMesh, joinMesh, limb, paintEyes, pitchMesh, rimLight, rollMesh, scaleMesh, scaleMeshXYZ, tatterHem, voidCowl } from './creature-kit.js';

/** @typedef {import('./models.js').Mesh} Mesh */
/** @typedef {import('./creature-kit.js').CreatureDef} CreatureDef */

/** The wraith is already nearly card-height; it only needs a nudge. */
const WRAITH_FILL = 1.12;

/** Texel row of the wraith's model-space origin (the floor its hem drifts over). */
const WRAITH_ORIGIN_ROW = 60;

/** @type {import('./models.js').Material[]} */
const WRAITH_MATS = [
  // 0 robe: matte and cold, with a low ambient so the folds go genuinely black in the creases.
  { ramp: RAMPS.shroud, albedo: 0.52, spec: 0.08, ambient: 0.18 },
  // 1 hood: darker still — the cowl has to read as a hole, not as a hat.
  { ramp: RAMPS.shroud, albedo: 0.26, spec: 0.05, ambient: 0.12 },
  // 2 hands: bone, and the palest thing on the creature. It is the only part with any warmth, so it
  // is where the eye goes after the cowl — which is right, because it is the part that reaches.
  { ramp: RAMPS.map, albedo: 1.0, spec: 0.45, shine: 16, ambient: 0.45 },
];

/**
 * The wraith: a tall robed column with no legs, a deep cowl, and two long arms.
 *
 * It is built around a single vertical lathe because that is exactly what it is — a hanging robe —
 * and the asymmetry that makes its six views differ comes from the arms and the cowl's opening.
 * @param {number} gait 0..1 drift phase
 * @param {number} reach 0..1 how far the arms are thrown forward (a wind-up and a strike reach)
 * @returns {Mesh}
 */
function wraithMesh(gait, reach) {
  const m = createMesh();
  const phase = gait * Math.PI * 2;
  // TWO phases, a quarter cycle apart. With one, `sin(0)` and `sin(π)` are both zero and gait frames
  // 0 and 2 came out byte-identical: the wraith had a four-frame walk with two frames in it, which
  // reads as a stutter rather than as drifting. The hover rides the sine, the sway rides the cosine,
  // so all four frames are distinct and the motion still loops seamlessly.
  const drift = Math.sin(phase);
  const sway = Math.cos(phase);
  const hover = 2 + drift * 0.9;
  // Robe: a wide, ragged hem narrowing to the shoulders. The hem's radius breathes with the drift,
  // which at 240p is the whole of "it is floating".
  const hem = 10.5 + sway * 0.8;
  lathe(
    m,
    [
      [hem, hover],
      [9.6, hover + 4],
      [8.2, hover + 10],
      [7.2, hover + 17],
      [7, hover + 23],
      [7.6, hover + 28],
      [6.4, hover + 31],
    ],
    0,
    { segs: 18 },
  );
  // Shoulders and cowl. The cowl is swept only across the back and sides (`a0`/`a1`), so the front
  // of the hood is a genuine hole in the geometry rather than a dark-painted face — which is what
  // makes the two eyes inside it read as being *in* something.
  lathe(m, [[6.4, hover + 31], [7.4, hover + 34], [7, hover + 39], [4.4, hover + 43], [0, hover + 45]], 1, {
    segs: 16,
    a0: 0.55,
    a1: Math.PI * 2 - 0.55,
  });
  // The inner face of the cowl, so looking into it shows a lining rather than the world behind.
  lathe(m, [[0, hover + 33], [5, hover + 34.5], [5.4, hover + 39], [3.4, hover + 42]], 1, { segs: 14 });

  // Folds: thin ribs standing a little proud of the robe, running from the hem to the shoulder.
  // A lathe is radially symmetric, so without these the robe rasterises as ONE smooth gradient —
  // a flat blue-grey slab with a silhouette and nothing inside it. The ribs break the light into
  // vertical bands, which is what cloth looks like at this resolution.
  for (let k = 0; k < 7; k++) {
    // Spread across the front and sides only; the back of a robe nobody sees need not have folds.
    const a = -2.1 + (k / 6) * 4.2 + sway * 0.09;
    const sn = Math.sin(a);
    const cs = Math.cos(a);
    // Each fold leans a little, so they are not seven parallel stripes.
    const lean = ((k % 3) - 1) * 0.18;
    limb(
      m,
      [
        [sn * (hem - 0.6), hover + 1.5, cs * (hem - 0.6)],
        [sn * 8.6 + lean, hover + 11, cs * 8.6],
        [sn * 7.4 + lean * 1.6, hover + 21, cs * 7.4],
        [sn * 7.1, hover + 29, cs * 7.1],
      ],
      1.15,
      0,
    );
  }

  // Arms: out of the shoulders, forward and down, thrown out as it reaches.
  for (let side = 0; side < 2; side++) {
    const sx = side === 0 ? -1 : 1;
    // The two arms swing in opposition, and on the cosine, so an arm is at its extreme exactly when
    // the hover is at its middle — which is what makes the drift read as a gait rather than a bob.
    const swayY = sway * 1.4 * (side === 0 ? 1 : -1);
    const fz = reach * 11;
    limb(
      m,
      [
        [sx * 5.5, hover + 30, 1],
        [sx * (8.5 - reach * 1.5), hover + 24 + swayY + reach * 4, 3 + fz * 0.45],
        [sx * (9.4 - reach * 3), hover + 18 + swayY + reach * 9, 5.5 + fz],
      ],
      2.4,
      0,
    );
    // The hand: bigger than the first pass and pushed clear of the sleeve, which read as a pocket
    // sewn to the robe rather than as something reaching for you. Splayed fingers make the shape
    // read as a HAND at the half-dozen texels it occupies — a plain blob does not.
    const hx = sx * (9.6 - reach * 3.2);
    const hy = hover + 15.8 + swayY + reach * 9.6;
    const hz = 7.4 + fz * 1.1;
    limb(m, [[hx, hy + 2.2, hz - 1], [hx, hy, hz]], 2.1, 2);
    for (let f = 0; f < 3; f++) {
      const spread = (f - 1) * 1.9;
      limb(m, [[hx + spread * 0.6, hy - 0.4, hz + 0.4], [hx + spread, hy - 3.2, hz + 1.2]], 0.85, 2);
    }
  }
  return m;
}

/**
 * The wraith's remains (§4.13): **an empty robe pooled on the floor**, the cowl fallen forward off
 * the top of it, two sleeves flung out with the bone hands still in them.
 *
 * There was never a body inside, so there is no body to leave — and a heap of cloth is a shape
 * nothing else in the dungeon makes, which matters now that it lies there for the whole floor. The
 * first death frames were the standing column pitched 66° toward the camera: a wraith leaning at
 * you out of the cobbles.
 *
 * `fall` < 1 is the robe on its way down (the standing mesh crumpling); 1 is the heap.
 * @param {number} fall 0..1
 * @returns {Mesh}
 */
function wraithBody(fall) {
  if (fall < 1) {
    // Going down: the column loses its height and spreads, and tips forward as it goes.
    const m = wraithMesh(0.5, 0.35);
    scaleMeshXYZ(m, 1 + fall * 0.25, 1 - fall * 0.62, 1 + fall * 0.25);
    rollMesh(m, fall * 0.35, 0, 0);
    return groundMesh(m, 0);
  }
  const m = createMesh();
  // The pooled robe: a low mound, wider than it is deep.
  const mound = createMesh();
  lathe(mound, [[15, 0], [14.6, 1.6], [12, 4.2], [8, 6.6], [4, 8], [0, 8.6]], 0, { segs: 18 });
  joinMesh(m, scaleMeshXYZ(mound, 1.12, 1, 0.82));
  // Folds radiating from the crown to the hem: without them the mound is one smooth gradient — a
  // grey pebble. The ribs break the light into bands, which is what cloth looks like at this size.
  for (let k = 0; k < 9; k++) {
    const a = (k / 9) * Math.PI * 2 + 0.3;
    const sn = Math.sin(a);
    const cs = Math.cos(a);
    const kink = ((k % 3) - 1) * 1.6;
    limb(
      m,
      [
        [sn * 2, 8.2, cs * 1.6],
        [sn * 9 + kink, 6.2, cs * 7.2],
        [sn * 16.4, 0.9, cs * 12.2 + kink],
      ],
      1.25,
      0,
    );
  }
  // The cowl, fallen off the top of the heap: built upright on a pivot a rim's-width above the
  // floor, then tipped back so its crown lies away from the eye and its mouth faces it. `finish`
  // sinks the same void into that mouth the living hood has.
  const cowl = createMesh();
  lathe(cowl, [[6.6, COWL_PIVOT_Y], [7.4, COWL_PIVOT_Y + 3], [7, COWL_PIVOT_Y + 8], [4.4, COWL_PIVOT_Y + 12], [0, COWL_PIVOT_Y + 14]], 1, {
    segs: 16,
    cx: COWL_X,
    cz: COWL_Z,
  });
  joinMesh(m, pitchMesh(cowl, -COWL_TIP, COWL_PIVOT_Y, COWL_Z));
  // Two sleeves flung out across the floor, a bone hand at the end of each.
  /** @type {ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>} */
  const sleeves = [
    [[6, 5.5, 3], [13, 3, 8], [19.5, 1.8, 11]],
    [[-3, 5.5, -3], [-11, 3, -6.5], [-18.5, 1.8, -7.5]],
  ];
  for (const path of sleeves) {
    limb(m, path, 2.3, 0);
    const [hx, hy, hz] = path[2];
    const out = hx > 0 ? 1 : -1;
    limb(m, [[hx, hy, hz], [hx + out * 2.4, hy - 0.4, hz + 0.6]], 1.9, 2);
    for (let f = 0; f < 3; f++) {
      const spread = (f - 1) * 1.7;
      limb(m, [[hx + out * 2.6, hy - 0.4, hz + spread * 0.5], [hx + out * 5.6, hy - 0.9, hz + spread]], 0.85, 2);
    }
  }
  return groundMesh(m, 0);
}

/** How far the fallen cowl is tipped back (radians about x), and the centre of its mouth. */
const COWL_TIP = 1.2;
const COWL_X = -8;
const COWL_Z = 8;
/** A rim's-width above the floor, so the tipped rim rests ON the cobbles instead of under them. */
const COWL_PIVOT_Y = 6.4;

/**
 * Ramp picker: flat on the robe's big smooth lathe, chunky-dithered on the bone hands.
 * (`oilPick`'s reasoning: a dither across a large curved surface reads as a checkerboard.)
 * @param {Uint8Array} ramp @param {number} t @param {number} x @param {number} y
 * @returns {number}
 */
function wraithPick(ramp, t, x, y) {
  return ramp === RAMPS.shroud ? rampPickFlat(ramp, t) : rampPickChunky(ramp, t, x, y);
}

/** @type {CreatureDef} */
export const WRAITH = Object.freeze({
  kind: 'wraith',
  // 1.15, not 1.55: a wraith fills three quarters of its card, so 1.55 made it 1.16 tiles tall —
  // TALLER THAN THE CORRIDOR. Its hood was cut off by the top of the view at the range it is
  // actually fought, which is the one part of it a player needs to see. At 1.15 it stands about
  // 0.85 tiles: a head above the player's eye, comfortably under the ceiling.
  scale: 1.15,
  floorRow: WRAITH_ORIGIN_ROW,
  // Cold by construction: it takes none of the sconces' amber, the way a gem does not.
  warm: false,
  mats: WRAITH_MATS,
  // No self-shadowing: it is one smooth robe with nothing to cast onto it, and the shadow map is
  // the expensive half of a frame's paint.
  shadows: false,
  contact: 5.5,
  mesh: (gait, action, fall) => scaleMesh(fall > 0 ? wraithBody(fall) : wraithMesh(gait, action), WRAITH_FILL),
  // Measured 0.930 / 0.913, and both are the loosest in the game ON PURPOSE. This creature has no
  // legs and no front-to-back asymmetry to give: it is a hooded column that DRIFTS, its hem
  // tatters and its hover is most of its animation. The bounds still bite - they are below 0.95,
  // so a wraith that stopped moving entirely, or lost its hem, would fail them.
  gaitMax: 0.95,
  viewMax: 0.94,
  pick: wraithPick,
  finish(buf, f) {
    const k = WRAITH_FILL;
    if (f.fall >= 1) {
      // The heap: the fallen cowl is still a HOLE, so it still gets its void — and nothing else.
      // No eyes (they are out), no rim light (a body takes ordinary light; the rim is what made a
      // living wraith separate from a cold wall, and a heap on the floor has the floor behind it).
      const at = projectPoint(COWL_X * k, COWL_PIVOT_Y * k, COWL_Z * k, f.yaw, f.pitch, WRAITH_ORIGIN_ROW);
      voidCowl(buf, at.sx, at.sy - f.slide * Math.sin(f.pitch), 4.8 * k, 4.2 * k);
      return;
    }
    if (f.fall > 0) {
      rimLight(buf, C.shroudPale);
      return;
    }
    tatterHem(buf, f.seed ^ 0x51aa, WRAITH_ORIGIN_ROW - 6, f.stipple);
    const hover = 2 + Math.sin(f.gait * Math.PI * 2) * 0.9;
    // Just inside the mouth of the cowl, which is the one place on this creature a viewer looks.
    const eyeY = (hover + 37.5) * k;
    const l = projectPoint(-2.6 * k, eyeY, 3.6 * k, f.yaw, f.pitch, WRAITH_ORIGIN_ROW);
    const r = projectPoint(2.6 * k, eyeY, 3.6 * k, f.yaw, f.pitch, WRAITH_ORIGIN_ROW);
    const ex = (l.sx + r.sx) * 0.5;
    const ey = (l.sy + r.sy) * 0.5;
    // The cowl is a HOLE, and a hole has to be painted as one: a dark ellipse sunk into the hood
    // before the eyes go in. Without it the hood was a flat dark lump with two lights stuck on the
    // front, and the whole point of this creature is that you cannot see what is inside it.
    if (f.facing > 0.12) voidCowl(buf, ex, ey, 6.2 * k * f.facing, 4.6 * k);
    // Both the core and the bloom are `eyeCold`: `arcCyan` is the portal ramp's step and has no
    // `PALETTE_GLOW` flag, so the bloom fogged out with the shroud and left a one-texel eye. Marking
    // `arcCyan` itself would make every portal arc self-lit, which is exactly why the eye colours
    // are their own entries (see `palette.js`).
    paintEyes(buf, Math.round(ex), Math.round(ey), Math.abs(r.sx - l.sx), C.eyeCold, C.eyeCold, f.facing);
    // A rim light down the wraith's lit edges. It is separated from the world by colour TEMPERATURE
    // alone, which works on the warm Keep and disappears on the cold Cistern and Glacier, where the
    // dungeon is the same blue-grey it is. A bright edge is a separation that does not depend on
    // what the creature happens to be standing in front of.
    rimLight(buf, C.shroudPale);
  },
});
