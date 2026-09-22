// @ts-check
/**
 * @file The player's sword (ARCHITECTURE.md §4.11): fourteen first-person poses, modelled with
 * `models.js` and rasterised into ordinary 64×64 sprite frames.
 *
 * Moved out of `enemies.js` unchanged in the Deep wave (§4.13), when that file had to make room for
 * two more creatures; `enemies.js` re-exports everything here, so no importer moved.
 * `enemies.test.mjs` pins a hash over every pose, taken before the move.
 */

import { RAMPS } from './palette.js';
import { box, createMesh, lathe, renderMesh } from './models.js';
import { AREA, SIZE, rampPickChunky, rampPickFlat } from './textures.js';
import { rollMesh, scaleMeshXYZ, spinMesh } from './creature-kit.js';
import { addFist } from './hand.js';

/** @typedef {import('./models.js').Mesh} Mesh */

/**
 * Sword poses, in swing order. The renderer picks one from the attack state machine.
 *
 * Fourteen, not eight. Eight frames over a 0.44 s swing is one pose every 55 ms, and at that rate
 * the blade TELEPORTS between two widely separated angles in the two frames that matter — the eye
 * reads a cut as a sequence of stills rather than as one movement. Fourteen puts the fast part of
 * the arc on ~30 ms steps, which is where it stops reading as a slideshow.
 */
export const SWORD_FRAMES = 14;

/**
 * The sword's anchor and its length, in texels.
 *
 * The origin is the pommel. It sits a little below the card so the fist is out of frame, but only a
 * little: pushing it to row 68 of a 64-row sprite spent every row on steel and took the crossguard
 * and grip with it, and what reached the screen was a blade sliding in from the corner with nothing
 * holding it. A sword reads as a sword because it has a guard. The swing rolls the whole thing about
 * this origin, so the tip traces a circle of radius `SWORD_REACH`, and 44 is the longest blade whose
 * point stays on the card across the whole arc — `enemies.test.mjs` pins it, because a pose that
 * clips is invisible as a bug and very visible as a sword with no point.
 */
const SWORD_ORIGIN_ROW = 62;
const SWORD_REACH = 54;

/** @type {import('./models.js').Material[]} */
const SWORD_MATS = [
  // 0 blade. A LOW ambient on purpose: the lens section now produces the value structure, and a
  // high ambient floods it back out. The diffuse term across four differently-angled faces is what
  // draws the edge, the flat and the spine, and the narrow specular puts a glint on whichever face
  // is square to the light as the sword turns through the swing.
  { ramp: RAMPS.steel, albedo: 0.82, spec: 1.4, shine: 46, ambient: 0.16 },
  // 1 fuller (the groove down the blade): the same metal, several steps darker, because a groove is
  // in shadow from almost every direction.
  { ramp: RAMPS.steel, albedo: 0.3, spec: 0.35, shine: 26, ambient: 0.12 },
  // 2 guard and pommel: AGED bronze, not gold. At 0.78/0.34 the brass sat several stops above the
  // steel and the eye went to the guard every time — on the sprite sheet it was the brightest,
  // most saturated thing in the frame, which is the wrong place for the brightest thing on a sword.
  // Dropped until it reads as a warm accent at the blade's root instead of as the subject.
  { ramp: RAMPS.gold, albedo: 0.26, spec: 0.14, shine: 30, ambient: 0.08 },
  // 3 grip: bound leather.
  { ramp: RAMPS.wood, albedo: 0.5, spec: 0.1, ambient: 0.3 },
  // 4 gauntlet: cool and matte, so the hand sits UNDER the blade in value and never competes with
  // it — but not DARK. At 0.62 with a low ambient it crushed into one silhouette and read as a grey
  // lump; a hand has to have a lit side to be a hand.
  { ramp: RAMPS.gauntlet, albedo: 0.86, spec: 0.5, shine: 22, ambient: 0.34 },
  // 5 knuckles and thumb: a step brighter again, because they are the shapes doing the reading.
  { ramp: RAMPS.gauntlet, albedo: 1.05, spec: 0.7, shine: 26, ambient: 0.4 },
  // 6 cutting edge and 7 spine: the two ends of the blade's value range, pinned rather than lit.
  // The high ambient on the edge and the low one on the spine are the point — they hold the band
  // apart from the flat at every angle the swing passes through, including the ones where the lamp
  // is behind the blade.
  { ramp: RAMPS.steel, albedo: 1.3, spec: 1.8, shine: 60, ambient: 0.62 },
  { ramp: RAMPS.steel, albedo: 0.34, spec: 0.2, shine: 30, ambient: 0.1 },
];

/**
 * The sword, built pointing up the screen with its pommel at the model origin. The swing rolls and
 * slides the whole thing (see {@link rollMesh}), so the geometry itself never changes.
 * @returns {Mesh}
 */
function swordMesh() {
  const m = createMesh();

  // ── Blade ──
  // A LATHE swept over four segments, then squashed flat. Four segments make the cross-section a
  // diamond; squashing z turns that into a lens — a sharp edge down each side, two shallow faces
  // between them, and a ridge along the middle.
  //
  // This is the whole fix for a blade that read as a grey wedge. The previous one was stacked
  // BOXES, and a box's front is a single flat quad: one surface normal, therefore exactly one tone
  // across the entire width of the blade, no matter what the material does. A lens section gives
  // four differently-angled faces, so the light itself produces a bright cutting edge, a mid flat
  // and a dark spine — the value structure that reads as "sharp" at a dozen texels across.
  const blade = createMesh();
  lathe(
    blade,
    // The PROFILE is a sword's, not a dagger's: near-parallel edges for two thirds of the length,
    // then the taper. The first lens blade was 9.4 across over 43 long — 4.6:1, which is a gladius,
    // and on the sheet it read as a fat triangular spearhead. An arming sword is nearer 7:1, so the
    // edges come in to 3.4 and hold there until y=38 before the point starts.
    [
      [2.4, 11],
      [3.3, 14],
      [3.4, 22],
      [3.4, 32],
      [3.2, 38],
      [2.5, 45],
      [1.2, SWORD_REACH - 2],
      [0.15, SWORD_REACH],
    ],
    0,
    { segs: 4, capBottom: true },
  );
  // Flattened to a quarter of its width: a blade, not a spike.
  scaleMeshXYZ(blade, 1, 1, 0.26);
  m.p.push(...blade.p);
  m.n.push(...blade.n);
  m.t.push(...blade.t);

  // ── The three bands ──
  // A blade this size is SEVEN TEXELS across. The lens section was supposed to let the light draw a
  // bright cutting edge, a mid flat and a dark spine; at seven texels it does not — each of the four
  // faces lands on one or two texels, the colormap rounds them to the same ramp step, and the whole
  // blade comes out one flat grey. Diagnosed by magnifying the sheet to the texel, which is the only
  // way to see it: at sprite-sheet scale the lens version looks like it is working.
  //
  // So the bands are geometry now. Three strips laid along the front of the lens, each with its own
  // material, tapering with it: a bright edge down the left, the dark fuller down the middle, and a
  // shadowed spine on the right. Explicit value structure is what pixel-art blades have always done,
  // and it is robust to the light direction — which matters, because the sword rolls through ninety
  // degrees and a lit edge that depends on the lamp angle would wash out halfway through the swing.
  for (let k = 0; k < 4; k++) {
    const y0 = 13 + k * 9.5;
    const y1 = y0 + 9.5;
    // Follows the lathe's own taper, so the strips stay on the blade rather than hanging off it.
    const w = 3.3 - k * 0.42;
    box(m, -w, y0, 0.55, -w + 1.15, y1, 1.02, 6);
    box(m, -0.5, y0, 0.7, 0.5, y1, 1.12, 1);
    box(m, w - 1.5, y0, 0.5, w, y1, 0.95, 7);
  }

  // ── Crossguard ──
  // Swept forward at the tips, which is what makes it read as a guard rather than as a crossbar.
  //
  // Sized and placed against the blade rather than by eye. It used to span 20.8 units across a
  // 9.4-unit blade and sit at y 8.4-14.2 — wrapping OVER the blade's base at y=11 — so on the sheet
  // the sword read as a fat gold banana with a grey shard behind it. A guard belongs BELOW the
  // blade and a little wider than it: 15.6 across, topping out at 10.6 where the blade begins.
  box(m, -5.2, 8.0, -1.5, 5.2, 10.4, 1.5, 2);
  box(m, -6.4, 8.5, -1.2, -4.7, 11.9, 1.2, 2);
  box(m, 4.7, 8.5, -1.2, 6.4, 11.9, 1.2, 2);

  // ── Grip and pommel ──
  lathe(m, [[2.3, -0.4], [2.7, 1.6], [2.4, 4.4], [2.6, 7], [2.4, 9]], 3, { segs: 10, capBottom: true });
  lathe(m, [[0, -4.6], [2.9, -3.4], [3.8, -0.9], [2.8, 1.1], [0, 2]], 2, { segs: 12 });

  // ── The hand ──
  // A gauntleted fist round the grip, knuckle ridges across its back, a thumb laid along the near
  // side, and a stub of forearm running out of it. Without this the sword is a blade floating in
  // the corner of the screen: the single thing that most made it read as a sprite rather than as
  // something the player is holding.
  //
  // It is part of the same mesh, so it rolls WITH the sword — correct for a fist on a grip. The
  // forearm is deliberately a stub: a full arm rotating through 90 degrees of swing would point
  // somewhere no arm goes, and at this size a wrist leaving the card reads fine.
  // Short and broad — a fist, not a sleeve. The first pass was a long smooth cylinder running off
  // the bottom of the card, which read as a grey tube with a sword coming out of it.
  // Squashed in z, for the same reason the blade is: a lathe is a solid of revolution, so an
  // unsquashed one is a BALL, and a ball has no front for knuckles to sit on. Flattening it gives
  // the fist a back, a front and two sides — and puts its front surface at a known depth.
  addFist(m, 4, 5);
  return m;
}

/**
 * Where the sword sits for one frame of the swing.
 *
 * The eight poses are the whole animation, and the shape of the list is the feel of the weapon:
 * one resting pose, two of the blade coming up and back (the wind-up the player learns to read),
 * two fast frames across the middle of the view, then three of it settling back — so the swing
 * accelerates into the cut and decelerates out of it rather than running at a constant rate.
 * `kick` is what the renderer adds on top as screen-space recoil.
 * @param {number} i 0…`SWORD_FRAMES`−1
 * @returns {{roll:number, dx:number, dy:number, yaw:number}}
 */
function swordPose(i) {
  /** @type {ReadonlyArray<readonly [number, number, number, number]>} */
  const poses = [
    // roll (radians, + = anticlockwise on screen), the screen point the blade's MIDDLE sits on
    // (mx, my in texels), and yaw (how much of the flat is turned toward the eye).
    //
    // The placement is derived, not typed: `dx`/`dy` are solved below so that the middle of the
    // blade lands on (mx, my) whatever the roll is. Hand-typing the grip offset per pose meant
    // every change to the arc silently pushed the tip off the card — five of fourteen poses were
    // clipped that way — because the grip is the one end of the sword whose position nobody is
    // looking at. Anchoring the middle keeps both ends in frame by construction.
    //
    // …in frame only if `mx` leaves room for half a blade each side of it: the tip lands at
    // `mx - 27·sin(roll)`, so a near-horizontal pose has about five texels of play and no more. The
    // cut used to be written as `mx` marching 40 → 30 → 20 → 15, which put the point of the frame
    // that CONNECTS at x −5.9 and of the follow-through at −11.9 — off a 64-texel card, sixteen
    // texels of blade the art never drew, about 126 screen pixels at the shipped scale. It was
    // invisible for as long as the yaw was foreshortening those same frames by 39%; fixing the
    // foreshortening made the clipping appear, which is the usual way one bug hides another.
    // Travel across the VIEW is the card's job (`WEAPON_SWEEP` slides the whole card left as the
    // swing runs); travel across the CARD is a rotation and a descent, which is what this is now.
    //
    // The shape of the list IS the weapon: one rest, four winding back and up over the shoulder
    // (the telegraph the player reads), four tearing down across the view, then five settling home.
    [0.46, 38, 40, 0.5], //  0 rest: blade up across the lower right
    [0.30, 41, 37, 0.42], //  1 wind: drawing back
    [0.12, 43, 34, 0.34], //  2 wind
    [-0.08, 45, 32, 0.26], //  3 wind
    [-0.22, 46, 31, 0.2], //  4 wind peak: cocked past vertical — the frame the player reads
    [0.30, 39, 32, 0.42], //  5 strike: breaking forward
    [0.86, 31, 24, 0.62], //  6 strike: through the middle of the view
    [1.28, 30, 30, 0.86], //  7 strike: the frame that connects
    [1.50, 31, 38, 0.92], //  8 follow-through: nearly horizontal, flat to the eye
    [1.28, 31, 41, 0.86], //  9 recover
    [1.02, 30, 42, 0.78], // 10 recover
    [0.82, 30, 42, 0.68], // 11 recover
    [0.62, 35, 42, 0.58], // 12 recover
    [0.50, 37, 41, 0.52], // 13 recover, nearly home
  ];
  const q = poses[i < 0 ? 0 : i >= poses.length ? poses.length - 1 : i];
  const roll = q[0];
  // Solve the grip offset that puts the blade's middle on (mx, my). Model x is screen x measured
  // from the card's centre column; model y is measured UP from `SWORD_ORIGIN_ROW`.
  const half = SWORD_REACH * 0.5;
  const dx = q[1] - SIZE / 2 + Math.sin(roll) * half;
  const dy = SWORD_ORIGIN_ROW - q[2] - Math.cos(roll) * half;
  return { roll, dx, dy, yaw: q[3] };
}

/**
 * Where the pose's geometry PUTS the point, in card coordinates — before the 64x64 card gets the
 * last word on it.
 *
 * The companion to {@link measureSwordTip}, and the pair is the whole point: one says where the
 * sword was meant to end, the other where the art actually ends, and a gap between them is a blade
 * the card has clipped. `enemies.test.mjs` asserts they agree, because "the tip is on a drawn
 * texel" is true of a measured tip by construction and says nothing at all about whether the sword
 * has a point on it.
 * @param {number} i frame
 * @returns {{x:number, y:number}}
 */
export function modelSwordTip(i) {
  const q = swordPose(i);
  // The pommel in card coordinates, then the reach out along the blade's roll.
  const px = SIZE / 2 + q.dx;
  const py = SWORD_ORIGIN_ROW - q.dy;
  return { x: px - Math.sin(q.roll) * SWORD_REACH, y: py - Math.cos(q.roll) * SWORD_REACH };
}

/**
 * Sword poses the cut passes through — the frames where the blade is genuinely moving faster than
 * the eye can resolve, and therefore the ones the renderer strokes a motion smear between.
 *
 * The smear itself is no longer baked into these sprites (see {@link SWORD_TIPS}); this is the
 * slice of the swing it is drawn across.
 * @type {ReadonlyArray<number>}
 */
export const SWORD_SMEAR_FRAMES = Object.freeze([5, 6, 7, 8]);

/**
 * Paint one sword pose.
 * @param {number} i frame
 * @param {Uint8Array} stipple out-param for the motion trail
 * @returns {Uint8Array}
 */
export function paintSword(i, stipple) {
  const buf = new Uint8Array(AREA);
  const pose = swordPose(i);
  // The flat is turned toward the eye by SPINNING the blade about its own axis, while it still runs
  // up +y, and only then rolled. It used to be handed to `renderMesh` as a yaw — a rotation about
  // the axis of the world — which is the same thing only while the sword is upright. By the frame
  // that connects the blade has rolled 73 degrees and a yaw of 0.86 was swinging its LENGTH out of
  // the screen plane: measured off the cards, the blade ran 46 texels from guard to point at the
  // wind peak and 28 at the moment it lands, a 39% loss of drawn steel, so the sword visibly
  // retracted as it struck. Spin, then roll, then render square on.
  const mesh = rollMesh(spinMesh(swordMesh(), pose.yaw), pose.roll, pose.dx, pose.dy);
  renderMesh(
    mesh,
    SWORD_MATS,
    {
      yaw: 0,
      pitch: 0.12,
      originRow: SWORD_ORIGIN_ROW,
      // Lit from the player's own torch: below and in front, which is the one light source the
      // first-person view actually has and the reason the blade's underside catches the most.
      light: [-0.35, 0.55, 1],
      shadows: true,
      outline: true,
    },
    (ramp, t, x, y) => (ramp === RAMPS.steel ? rampPickFlat(ramp, t) : rampPickChunky(ramp, t, x, y)),
    buf,
  );
  return buf;
}

/**
 * Smear a half-shaded arc behind the blade on the frames where it is moving fastest.
 * @param {Uint8Array} buf
 * @param {Uint8Array} stipple
 * @param {number} frame
 * @returns {void}
 */
/** The pommel's texel on the card: the fallback anchor when a frame has no guard on it. */
const SWORD_PIVOT_X = SIZE / 2;

/** The crossguard's palette indices — the blade's root, findable in any pose. */
const GUARD_RAMP = new Set(RAMPS.gold);

/**
 * Where a painted pose's point actually is: the drawn texel furthest from the pommel.
 *
 * Measured off the RASTERISED frame, not solved from the pose's model. The two disagree, and by a
 * lot: the model puts the point of poses 7–9 at x −6 to −12, which is **off the left edge of the
 * 64-texel card**, so the art has the blade clipped there and its real point sits at x 4–8. The
 * renderer strokes the motion smear along this path, so a 16-texel error is a 48-pixel one on
 * screen — and that is precisely what made the trail read as a white cloud floating beside the
 * sword instead of a streak coming off its point. A tip solved from geometry the card then crops is
 * a number about a sword that was never drawn.
 * @param {Uint8Array} indices a painted 64×64 pose
 * @returns {{x:number, y:number}}
 */
export function measureSwordTip(indices) {
  // Furthest from the GUARD, which is measured off the frame too — the brass crossbar is the one
  // landmark on the card that is unambiguously the blade's root, and finding it costs one pass.
  //
  // The anchor used to be a fixed point, the pommel's texel at the bottom of the card, on the
  // assumption that every pose rolls about it. The poses also SLIDE, and once the follow-through
  // was rolled flat and its grip pushed right, the drawn texel furthest from that fixed point was
  // the stub of WRIST at (62, 36) — 39.7 texels away against the point's 38.9. The renderer would
  // have stroked the cut's motion streak off the back of the player's hand. An anchor assumed is an
  // anchor that goes wrong on exactly the pose that moved.
  const gold = GUARD_RAMP;
  let ax = 0;
  let ay = 0;
  let an = 0;
  for (let i = 0; i < indices.length; i++) {
    if (!gold.has(indices[i])) continue;
    ax += i & 63;
    ay += i >> 6;
    an++;
  }
  const ox = an > 0 ? ax / an : SWORD_PIVOT_X;
  const oy = an > 0 ? ay / an : SWORD_ORIGIN_ROW;
  let bx = SWORD_PIVOT_X;
  let by = SWORD_ORIGIN_ROW;
  let best = -1;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (indices[(y << 6) | x] === 0) continue;
      const dx = x - ox;
      const dy = y - oy;
      const d = dx * dx + dy * dy;
      if (d > best) {
        best = d;
        bx = x;
        by = y;
      }
    }
  }
  return { x: bx, y: by };
}
