// @ts-check
/**
 * @file The Pilferer (`'thief'`, ARCHITECTURE.md §4.13): small and quick. Its strike does no damage
 * — it takes the torch and runs, and what the player then chases is a flame bobbing away down the
 * corridor over a pair of very large ears.
 *
 * It must read as **quick and cowardly, not dangerous**, so everything about it is the opposite of
 * the Gorger: knee-to-waist high, a head too big for its body, ears too big for its head, long thin
 * arms held UP over it (that is where the torch goes — `carryRow` tells the renderer where the
 * hands are), bandy legs, and two lamp-like pale-yellow eyes (`eyePale`, a glow colour, so in the
 * dark it is two eyes and a flame and nothing else).
 *
 * Green skin (`RAMPS.moss`) in a brown sack (`RAMPS.wood`): the palette had five free slots when
 * this was painted, and both ramps were already there. The sack matters — a creature painted in one
 * ramp from head to foot is a silhouette, and at this size the break between tunic and limbs is
 * what makes it a *figure*.
 *
 * One {@link CreatureDef}; see `creature-kit.js` for the shape and `enemies.js` for the table.
 */

import { C, RAMPS } from './palette.js';
import { createMesh, lathe, projectPoint } from './models.js';
import { SIZE, rampPickFlat } from './textures.js';
import { centreMesh, groundMesh, joinMesh, limb, pitchMesh, scaleMesh } from './creature-kit.js';

/** @typedef {import('./models.js').Mesh} Mesh */
/** @typedef {import('./creature-kit.js').CreatureDef} CreatureDef */

/** Texel row of the floor its feet slap along. */
const THIEF_ORIGIN_ROW = 58;

/** Mesh scale onto the card. Authored at card size, like the Gorger. */
const THIEF_FILL = 1;

/**
 * Model height of its raised hands — where the stolen torch sits. Exported (as a card row, below)
 * because the renderer hangs the flame billboard on it.
 */
const THIEF_HAND_Y = 48;

/**
 * Texel row of the Pilferer's card its raised hands reach: the foot of the carried flame.
 * (Approximate by construction — the hands bob with the run and the flame bobs on its own clock;
 * a flame that tracked the hands to the texel would need a frame per gait phase.)
 */
export const THIEF_CARRY_ROW = THIEF_ORIGIN_ROW - Math.round(THIEF_HAND_Y * THIEF_FILL * Math.cos(0.2));

/** @type {import('./models.js').Material[]} */
const THIEF_MATS = [
  // 0 skin: matte, with enough ambient that the shadow side of so small a thing is not a hole.
  { ramp: RAMPS.moss, albedo: 0.66, spec: 0.18, shine: 10, ambient: 0.3 },
  // 1 the sack it wears.
  { ramp: RAMPS.wood, albedo: 0.62, spec: 0.05, ambient: 0.3 },
  // 2 ears and nose, a step brighter: they are thin, and a thin dark thing disappears.
  { ramp: RAMPS.moss, albedo: 0.86, spec: 0.2, shine: 10, ambient: 0.36 },
];

/**
 * The Pilferer, alive.
 * @param {number} gait 0..1 phase through one scampering stride
 * @param {number} action 0..1 how far the arms are thrown FORWARD to snatch (a wind-up, a strike)
 * @returns {Mesh}
 */
function thiefMesh(gait, action) {
  const m = createMesh();
  const ph = gait * Math.PI * 2;
  // It runs bent-kneed and bouncing: the whole body rides up and down twice a stride.
  const bounce = Math.abs(Math.sin(ph)) * 1.6;
  const lean = 0.3 + action * 0.25;

  // ── Legs ── short, bandy, big flat feet.
  for (let side = -1; side <= 1; side += 2) {
    const a = ph + (side < 0 ? 0 : Math.PI);
    const swing = Math.sin(a) * 5;
    const lift = Math.max(0, Math.cos(a)) * 3.4;
    limb(m, [[side * 3.4, 13 + bounce, -1], [side * 7, 7.5 + bounce * 0.5 + lift * 0.5, 2 + swing * 0.4], [side * 5.6, 1.6 + lift, swing]], 2.1, 0);
    limb(m, [[side * 5.6, 1.4 + lift, swing - 1], [side * 6.6, 1.2 + lift, swing + 5.5]], 1.9, 0);
  }

  // ── Body ── a small sack of a torso, pitched forward: it never stands up straight.
  const torso = createMesh();
  lathe(torso, [[0, 10], [5.6, 11], [7.2, 15.5], [6.4, 21], [4.2, 25.5], [0, 27]], 1, { segs: 14 });
  joinMesh(m, pitchMesh(torso, lean, 11, 0));

  // ── Head ── oversized, carried forward of the shoulders.
  const hy = 33 + bounce;
  const hz = 5 + lean * 8;
  lathe(m, [[0, hy - 9], [6, hy - 8], [9, hy - 4], [9.6, hy], [8.2, hy + 5], [4.6, hy + 8.2], [0, hy + 9]], 0, { segs: 16, cz: hz });
  // Nose: long and pointed, out of the middle of the face.
  limb(m, [[0, hy - 2.2, hz + 8.5], [0, hy - 3.6, hz + 14]], 1.5, 2);
  // Ears: enormous, and HORIZONTAL — out sideways and a little back, drooping at the tips, flapping
  // with the run. The first pass swept them up and out, where they were indistinguishable from the
  // raised arms beside them: the creature read as a head with four antlers. Ears go out, arms go
  // up, and the two silhouettes stay apart.
  for (let side = -1; side <= 1; side += 2) {
    const flap = Math.sin(ph * 2 + (side < 0 ? 0 : 1)) * 1.3;
    limb(m, [[side * 8.4, hy + 1.5, hz - 1], [side * 15, hy + 3.4 + flap * 0.4, hz - 3]], 2.8, 2);
    limb(m, [[side * 15, hy + 3.4 + flap * 0.4, hz - 3], [side * 21.5, hy + 2 + flap, hz - 5.5]], 1.5, 2);
  }

  // ── Arms ── long and thin, UP over its head with the hands nearly meeting (that is where the
  // torch is carried), or thrown forward and LOW to snatch as `action` rises. They rise behind the
  // ears and clear of the skull: routed past the head rather than through it, or all that shows
  // from the front is a pair of hands sitting on top of a head.
  for (let side = -1; side <= 1; side += 2) {
    const wobble = Math.sin(ph + (side < 0 ? 0 : Math.PI)) * 1.6 * (1 - action);
    const sy = 24.5 + bounce;
    /** @type {[number, number, number]} */
    const shoulder = [side * 5.6, sy, 1 + lean * 4];
    /** @type {[number, number, number]} */
    const elbow = [side * (13.4 - action * 3), sy + 13 - action * 11 + wobble, -2.5 + lean * 4 + action * 12];
    /** @type {[number, number, number]} */
    const hand = [side * (4.6 + wobble * 0.3 + action * 1.5), THIEF_HAND_Y + bounce - action * 27, 1 + lean * 4 + action * 20];
    limb(m, [shoulder, elbow, hand], 1.7, 0);
    lathe(m, [[0, hand[1] - 2.4], [2.7, hand[1] - 1], [2.7, hand[1] + 1.4], [0, hand[1] + 2.6]], 2, { segs: 8, cx: hand[0], cz: hand[2] });
  }
  return m;
}

/**
 * The Pilferer's body (§4.13): **flat on its back**, arms flung out past its head, feet in the air
 * and then not. The standing mesh tipped over backwards: its raised arms become arms stretched
 * along the floor, which is the one thing a small dead thing with its arms up can look like.
 * @param {number} fall 0..1
 * @returns {Mesh}
 */
function thiefBody(fall) {
  const m = thiefMesh(0.25, 0);
  pitchMesh(m, -fall * 1.5, 0, 0);
  return groundMesh(centreMesh(m), 0);
}

/** @type {CreatureDef} */
export const THIEF = Object.freeze({
  kind: 'thief',
  // Hands-up it spans ~52 of the card's 64 rows; 0.7 stands the top of its head at ~0.45 tiles —
  // waist-high to the player — and the torch it carries at ~0.57.
  scale: 0.7,
  floorRow: THIEF_ORIGIN_ROW,
  warm: true,
  mats: THIEF_MATS,
  // No self-shadowing: nothing on it is big enough to throw a shadow a texel wide, and the shadow
  // map is the expensive half of a frame's paint.
  shadows: false,
  contact: 5,
  mesh: (gait, action, fall) => scaleMesh(fall > 0 ? thiefBody(fall) : thiefMesh(gait, action), THIEF_FILL),
  // Flat everywhere: every surface on it is a few texels across, where a dither is just noise.
  // Measured 0.801 / 0.793 - the best gait in the game, which is what a bandy-legged scamper with
  // its arms up buys. See `CreatureDef`.
  gaitMax: 0.83,
  viewMax: 0.82,
  pick: (ramp, t) => rampPickFlat(ramp, t),
  finish(buf, f) {
    if (f.fall > 0) return; // eyes out
    if (f.facing <= 0.08) return;
    const k = THIEF_FILL;
    const ph = f.gait * Math.PI * 2;
    const hy = 33 + Math.abs(Math.sin(ph)) * 1.6;
    const hz = 5 + (0.3 + f.action * 0.25) * 8;
    // A wide, thin, slightly lopsided mouth: a dark line under the nose. It is most of what makes
    // the face a *face* — and a closed line, not teeth: this thing is not going to bite anybody.
    if (f.facing > 0.55) {
      const mc = projectPoint(0, (hy - 5.6) * k, (hz + 7.6) * k, f.yaw, f.pitch, THIEF_ORIGIN_ROW);
      const half = Math.round(3.6 * f.facing);
      for (let dx = -half; dx <= half; dx++) {
        const x = Math.round(mc.sx) + dx;
        const y = Math.round(mc.sy) - (Math.abs(dx) === half ? 1 : 0);
        if (x < 0 || x >= SIZE || y < 0 || y >= SIZE || buf[(y << 6) | x] === 0) continue;
        buf[(y << 6) | x] = C.mossShadow;
      }
    }
    // BIG eyes: a 2×2 pale core in a ring of ember, four texels across on a head of nineteen — a
    // pair of lamps. Both colours glow (`PALETTE_GLOW`), so the whole eye survives the dark, and
    // from the far end of a corridor the Pilferer is two lamps low down and nothing else.
    // Painted over the creature only, so an eye never spills into the transparency key.
    for (const side of [-1, 1]) {
      const at = projectPoint(side * 4.1 * k, (hy + 1) * k, (hz + 8.4) * k, f.yaw, f.pitch, THIEF_ORIGIN_ROW);
      const ex = Math.round(at.sx - 0.5);
      const ey = Math.round(at.sy - 0.5);
      for (let dy = -1; dy <= 2; dy++) {
        for (let dx = -1; dx <= 2; dx++) {
          const corner = (dx === -1 || dx === 2) && (dy === -1 || dy === 2);
          if (corner) continue;
          const x = ex + dx;
          const y = ey + dy;
          if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || buf[(y << 6) | x] === 0) continue;
          const core = dx >= 0 && dx <= 1 && dy >= 0 && dy <= 1;
          buf[(y << 6) | x] = core ? C.eyePale : C.eyeEmber;
        }
      }
    }
  },
});
