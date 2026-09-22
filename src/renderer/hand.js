// @ts-check
/**
 * @file The gauntleted fist the player's first-person tools are held in (ARCHITECTURE.md §4.11,
 * §4.13).
 *
 * A module of its own, and a LEAF one — it imports `models.js` and nothing else. It started inside
 * `sword.js`, but `sword.js` imports `textures.js` for its ramp quantisers and `textures.js` imports
 * `pickaxe.js`, so the moment the pickaxe wanted the same hand the three of them formed a cycle and
 * `sword.js` threw `Cannot access 'SIZE' before initialization` at import time. The hand is not a
 * sword part; it is the thing both tools are held in, and it belongs where neither has to reach
 * through the other to get it.
 *
 * There is one hand because the player has one pair of hands. Two tools whose gauntlets were
 * modelled and lit separately would read as two different people holding them.
 */

import { createMesh, lathe, tube } from './models.js';

/** @typedef {import('./models.js').Mesh} Mesh */

/**
 * Add a gauntleted fist, closed around a grip that runs up the model's +y axis through the origin.
 *
 * Short and broad — a fist, not a sleeve. The first pass was a long smooth cylinder running off the
 * bottom of the card, which read as a grey tube with a sword coming out of it. Squashed in z for
 * the same reason a blade is: a lathe is a solid of revolution, so an unsquashed one is a BALL, and
 * a ball has no front for knuckles to sit on. Flattening it gives the fist a back, a front and two
 * sides — and puts its front surface at a known depth, which is what lets the knuckles sit proud of
 * it instead of inside it.
 *
 * The caller says which of ITS materials hold the gauntlet, because the two tools keep their own
 * material lists.
 * @param {Mesh} m appended to, and returned
 * @param {number} matFist material index for the fist and the wrist
 * @param {number} matKnuckle material index for the knuckles and thumb (a step brighter, because
 *   they are the shapes doing the reading)
 * @returns {Mesh} `m`
 */
export function addFist(m, matFist, matKnuckle) {
  const fist = createMesh();
  lathe(fist, [[3.8, 0.8], [5.4, 2.6], [5.6, 5.6], [4.8, 8.4], [3.2, 9.4]], matFist, { segs: 12, capBottom: true });
  // Squash in z, about the model origin. Written out rather than reached for from `creature-kit`:
  // that module imports `textures.js`, which is the cycle this file exists to break.
  for (let i = 2; i < fist.p.length; i += 3) fist.p[i] *= 0.72;
  for (let i = 2; i < fist.n.length; i += 3) fist.n[i] /= 0.72;
  for (let i = 0; i < fist.n.length; i += 3) {
    const l = Math.hypot(fist.n[i], fist.n[i + 1], fist.n[i + 2]) || 1;
    fist.n[i] /= l;
    fist.n[i + 1] /= l;
    fist.n[i + 2] /= l;
  }
  m.p.push(...fist.p);
  m.n.push(...fist.n);
  m.t.push(...fist.t);
  // Knuckle ridges across the FRONT of the fist (+z, toward the eye). They were at z=3.4 on a fist
  // whose surface reached z=5.6, so every ridge was BURIED inside the body it was meant to sit on
  // and the hand rendered as a featureless grey lump. The fist's front is now at z≈4.0, so they go
  // just proud of it.
  for (let k = 0; k < 4; k++) {
    const y = 2.7 + k * 1.75;
    const half = 3.5 - k * 0.35;
    tube(m, [[-half, y, 4.1], [half, y, 4.1]], 1.0, matKnuckle, 6);
  }
  // The thumb, laid across the grip on the near side: the detail that says "fist" rather than "tube".
  tube(m, [[-3.6, 8.4, 3.0], [-0.8, 5.8, 4.6], [1.5, 3.2, 4.4]], 1.55, matKnuckle, 6);
  // A stub of wrist, and no more: an arm long enough to see is an arm long enough to point somewhere
  // no arm goes once the tool has rolled ninety degrees.
  lathe(m, [[4.4, -3.4], [4.9, -1.6], [4.2, 0.6]], matFist, { segs: 10 });
  return m;
}
