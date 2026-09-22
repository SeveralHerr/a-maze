// @ts-check
/**
 * @file Unit tests for the procedural texture painter (run: `node src/renderer/textures.test.mjs`).
 *
 * What these guard, and why each one matters:
 * - **Determinism** — the same seed must repaint byte-identically in Node and in the browser, or
 *   a saved seed would not replay the same dungeon.
 * - **Palette purity** — the raycaster shades through an indexed colormap, so a texel that is not
 *   a palette index would render as an arbitrary colour or a transparent hole.
 * - **Seamlessness** — floor and ceiling tiles repeat on both axes and walls repeat horizontally.
 *   A seam shows up in game as a hard line down every tile edge, so it is measured here rather
 *   than left to the eye.
 * - **Alpha discipline** — world surfaces must be fully opaque; sprites must have a transparent
 *   background, or they would be drawn as squares.
 */

import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

import { C, PALETTE, PALETTE_RGB, PALETTE_SIZE, RAMPS, isPaletteColor } from './palette.js';
import { MAP_FLOOR_ROW, SIZE, TORCH_FRAMES, TORCH_VIEWS, createTextures } from './textures.js';

const AREA = SIZE * SIZE;

/** Surfaces that tile against their neighbours; sprites are excluded. */
const SURFACE_KEYS = /** @type {const} */ (['wall', 'floor', 'ceiling']);
const SPRITE_KEYS = /** @type {const} */ (['torch', 'portal', 'gem', 'oil', 'sparkle', 'map']);
const ALL_KEYS = [...SURFACE_KEYS, ...SPRITE_KEYS];

const set = createTextures(1234);

/**
 * Perceived luminance of a texel, for seam measurement.
 * @param {Uint8Array} indices
 * @param {number} x
 * @param {number} y
 * @returns {number}
 */
function lum(indices, x, y) {
  const i = indices[(y << 6) | x];
  return (
    0.299 * PALETTE_RGB[i * 3] + 0.587 * PALETTE_RGB[i * 3 + 1] + 0.114 * PALETTE_RGB[i * 3 + 2]
  );
}

/**
 * Mean absolute luminance step between two rows or columns.
 * @param {Uint8Array} indices
 * @param {'x'|'y'} axis 'x' compares two columns, 'y' two rows
 * @param {number} a first line index
 * @param {number} b second line index
 * @returns {number} mean |Δ luminance| along the line
 */
function edgeStep(indices, axis, a, b) {
  let sum = 0;
  for (let k = 0; k < SIZE; k++) {
    sum +=
      axis === 'x'
        ? Math.abs(lum(indices, a, k) - lum(indices, b, k))
        : Math.abs(lum(indices, k, a) - lum(indices, k, b));
  }
  return sum / SIZE;
}

/**
 * Seam step divided by the mean step between interior neighbours. A texture whose wrap is smooth
 * scores ≈ 1; a broken wrap scores several times that.
 *
 * Only valid for textures without structure aligned to the texture edge — see `periodicSeamStep`
 * for the ones that do have it.
 * @param {Uint8Array} indices
 * @param {'x'|'y'} axis
 * @returns {number}
 */
function seamRatio(indices, axis) {
  let interior = 0;
  for (let i = 0; i < SIZE - 1; i++) interior += edgeStep(indices, axis, i, i + 1);
  const interiorMean = interior / (SIZE - 1);
  return interiorMean > 0 ? edgeStep(indices, axis, SIZE - 1, 0) / interiorMean : 0;
}

/**
 * Seamlessness check for a texture with a hard-edged repeating structure whose period divides the
 * texture size — plank joints every 16 rows, grate bars every 16 columns.
 *
 * For those, "seamless" does not mean "smooth across the wrap": the wrap is a joint, exactly like
 * the interior joints. So the right question is whether the wrap looks like *the same kind of
 * edge* the interior ones are, which is what this compares.
 * @param {Uint8Array} indices
 * @param {'x'|'y'} axis
 * @param {number} period structural period in texels (must divide SIZE)
 * @returns {{seam:number, worstInterior:number}}
 */
function periodicSeamStep(indices, axis, period) {
  let worstInterior = 0;
  for (let k = 1; k < SIZE / period; k++) {
    const step = edgeStep(indices, axis, k * period - 1, k * period);
    if (step > worstInterior) worstInterior = step;
  }
  return { seam: edgeStep(indices, axis, SIZE - 1, 0), worstInterior };
}

test('every texture has the documented shape', () => {
  for (const key of ALL_KEYS) {
    const list = set[key];
    assert.ok(Array.isArray(list) && list.length > 0, `${key} must be a non-empty array`);
    for (const [i, tex] of list.entries()) {
      assert.equal(tex.w, SIZE, `${key}[${i}].w`);
      assert.equal(tex.h, SIZE, `${key}[${i}].h`);
      assert.equal(tex.indices.length, AREA, `${key}[${i}].indices length`);
      assert.equal(tex.pixels.length, AREA, `${key}[${i}].pixels length`);
      assert.ok(tex.indices instanceof Uint8Array);
      assert.ok(tex.pixels instanceof Uint32Array);
      assert.ok(tex.stipple === null || tex.stipple.length === AREA);
      assert.equal(typeof tex.emissive, 'boolean');
    }
  }
  assert.ok(set.wall.length >= 3, 'ARCHITECTURE §4.5 requires at least 3 wall variants');
  assert.equal(set.torch.length, TORCH_VIEWS * TORCH_FRAMES, 'four flame frames per modelled sconce view');
  assert.equal(set.oil.length, 1, 'the flask is one still frame');
  assert.ok(set.portal.length >= 4, 'portal must be animated');
  assert.equal(set.size, SIZE);
  assert.equal(set.seed, 1234);
});

test('texels are palette indices and pixels are the matching packed colours', () => {
  for (const key of ALL_KEYS) {
    for (const [i, tex] of set[key].entries()) {
      for (let p = 0; p < AREA; p++) {
        const idx = tex.indices[p];
        assert.ok(idx < PALETTE_SIZE, `${key}[${i}] texel ${p} index ${idx} out of palette`);
        assert.equal(tex.pixels[p], PALETTE[idx], `${key}[${i}] texel ${p} pixel/index mismatch`);
        assert.equal(isPaletteColor(tex.pixels[p]), true);
      }
    }
  }
});

test('world surfaces are fully opaque; sprites have transparent backgrounds', () => {
  for (const key of SURFACE_KEYS) {
    for (const [i, tex] of set[key].entries()) {
      const holes = tex.indices.reduce((n, v) => n + (v === 0 ? 1 : 0), 0);
      assert.equal(holes, 0, `${key}[${i}] has ${holes} transparent texels — walls cannot show through`);
    }
  }
  for (const key of SPRITE_KEYS) {
    for (const [i, tex] of set[key].entries()) {
      let opaque = 0;
      for (let p = 0; p < AREA; p++) if (tex.indices[p] !== 0) opaque++;
      // The last sparkle frame is deliberately almost gone — it is the tail of a fade.
      assert.ok(opaque > 40, `${key}[${i}] is nearly empty (${opaque} texels)`);
      assert.ok(opaque < AREA * 0.92, `${key}[${i}] has no transparent surround`);
    }
  }
});

test('organic surfaces wrap smoothly', () => {
  // A wall face is exactly one texture tall, so only its horizontal wrap has to match; cobbles
  // repeat on both axes. Neither has structure aligned to the texture edge, so a broken wrap would
  // show up immediately as an outlier step.
  for (const [i, tex] of set.wall.entries()) {
    assert.ok(seamRatio(tex.indices, 'x') < 2.5, `wall[${i}] has a visible vertical seam`);
  }
  for (const i of [0, 1, 2]) {
    assert.ok(seamRatio(set.floor[i].indices, 'x') < 2.5, `floor[${i}] seam in x`);
    assert.ok(seamRatio(set.floor[i].indices, 'y') < 2.5, `floor[${i}] seam in y`);
  }
  // Plank grain runs along x with no vertical structure, so the ceiling's x wrap is organic too.
  for (const [i, tex] of set.ceiling.entries()) {
    assert.ok(seamRatio(tex.indices, 'x') < 2.5, `ceiling[${i}] seam in x`);
  }
});

test('structured surfaces wrap on their period', () => {
  // Planks are 16 rows tall; 16 divides 64, so the wrap lands on a
  // joint exactly like the interior ones. The assertion is that the wrap *is* one of those joints:
  // comfortably above a mid-plank difference and no worse than the loudest interior joint. (Plank
  // tone is randomised per plank, so the joints legitimately differ in strength by up to ~2×.)
  /** Minimum luminance step that counts as a joint rather than as mid-plank grain. */
  const JOINT_MIN = 12;

  /**
   * @param {string} label
   * @param {Uint8Array} indices
   * @param {'x'|'y'} axis
   * @returns {void}
   */
  const assertPeriodicWrap = (label, indices, axis) => {
    const { seam, worstInterior } = periodicSeamStep(indices, axis, 16);
    assert.ok(
      seam <= worstInterior * 2,
      `${label}: wrap joint (${seam.toFixed(1)}) is harsher than every interior joint (${worstInterior.toFixed(1)})`,
    );
    assert.ok(
      seam >= JOINT_MIN,
      `${label}: wrap (${seam.toFixed(1)}) is not a joint at all — the structure does not line up`,
    );
  };

  for (const [i, tex] of set.ceiling.entries()) assertPeriodicWrap(`ceiling[${i}]`, tex.indices, 'y');

  // The detector has to have teeth: shifting a texture off its period must fail the same check.
  const rolled = new Uint8Array(AREA);
  const SHIFT = 3;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) rolled[(y << 6) | x] = set.ceiling[0].indices[(((y + SHIFT) & 63) << 6) | x];
  }
  assert.ok(
    periodicSeamStep(rolled, 'y', 16).seam < JOINT_MIN,
    'control: a texture shifted off its period must fail the same check',
  );
});

test('the grate is set into the cobbles: iron and void inside, the shared cobble ring outside', () => {
  // Every floor variant meets every other at a tile seam (tilesets.test.mjs measures the edges), so
  // the grate cannot run to the tile edge: it is a framed opening in the middle of the cobbles.
  const grate = set.floor[2].indices;
  const iron = new Set([...RAMPS.iron, C.void, C.stoneShadow, C.oilDark, C.mossDeep]);
  const cobble = new Set([...RAMPS.cobble, ...RAMPS.moss]);
  let inside = 0;
  let outside = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const c = grate[(y << 6) | x];
      if (x >= 20 && x < 44 && y >= 20 && y < 44) inside += iron.has(c) ? 1 : 0;
      else if (x < 12 || x >= 52 || y < 12 || y >= 52) outside += cobble.has(c) ? 1 : 0;
    }
  }
  assert.equal(inside, 24 * 24, 'the middle of the grate is all iron and void');
  assert.equal(outside, SIZE * SIZE - 40 * 40, 'the border of the grate tile is all cobbles');
  // Bars and gaps: a row through the opening alternates between them rather than being a lid.
  const row = 32;
  let voids = 0;
  for (let x = 20; x < 44; x++) if (grate[(row << 6) | x] === C.void || grate[(row << 6) | x] === C.stoneShadow) voids++;
  assert.ok(voids >= 8 && voids <= 20, `the opening shows ${voids}/24 void texels on row ${row}`);
});

test('painting is deterministic for a seed and different across seeds', () => {
  const a = createTextures(99);
  const b = createTextures(99);
  for (const key of ALL_KEYS) {
    for (let i = 0; i < a[key].length; i++) {
      assert.deepEqual(a[key][i].indices, b[key][i].indices, `${key}[${i}] is not deterministic`);
      assert.deepEqual(a[key][i].pixels, b[key][i].pixels, `${key}[${i}] pixels differ`);
    }
  }
  const c = createTextures(100);
  assert.notDeepEqual(a.wall[0].indices, c.wall[0].indices, 'different seeds must paint differently');
});

test('a non-finite seed falls back to the shipping look instead of throwing', () => {
  const nan = createTextures(Number.NaN);
  const dflt = createTextures();
  assert.deepEqual(nan.wall[0].indices, dflt.wall[0].indices);
});

test('animation frames actually differ from each other', () => {
  for (const key of /** @type {const} */ (['torch', 'portal', 'gem', 'oil', 'sparkle'])) {
    const frames = set[key];
    for (let i = 1; i < frames.length; i++) {
      assert.notDeepEqual(
        frames[i].indices,
        frames[i - 1].indices,
        `${key} frames ${i - 1} and ${i} are identical — the animation would stall`,
      );
    }
  }
});

test('emissive art is flagged, and only glow art carries a stipple mask', () => {
  for (const t of set.torch) assert.equal(t.emissive, true);
  for (const t of set.portal) assert.equal(t.emissive, true);
  for (const t of set.wall) assert.equal(t.emissive, false);
  // The flame, the portal and the gem all wear a stippled halo — a gem four to six tiles off is
  // otherwise a 5–8 px sliver in the gloom. The gem's crystal itself stays solid.
  assert.ok(set.torch.some((t) => t.stipple !== null), 'flame halo should be stippled');
  assert.ok(set.portal.every((t) => t.stipple !== null), 'portal glow should be stippled');
  assert.ok(set.gem.every((t) => t.stipple !== null), 'the gem should carry a stippled halo');
  for (const t of set.gem) {
    const st = /** @type {Uint8Array} */ (t.stipple);
    // The middle column of the crystal, from the crown to the pavilion, is never dissolved.
    for (let y = 20; y <= 44; y++) assert.equal(st[(y << 6) | 32], 0, `the crystal is stippled at row ${y}`);
  }
  // A stippled texel must be a drawn texel, or the mask would do nothing.
  for (const t of [...set.portal, ...set.gem]) {
    const st = /** @type {Uint8Array} */ (t.stipple);
    for (let p = 0; p < AREA; p++) {
      if (st[p] === 1) assert.notEqual(t.indices[p], 0, `stipple on a transparent texel at ${p}`);
    }
  }
});

test('the map scroll is a dim, solid, still parchment roll with a red ribbon (§4.8)', () => {
  assert.ok(Array.isArray(set.map), 'map must be an array like every other field');
  assert.equal(set.map.length, 1, 'the scroll is a single still frame');
  const tex = set.map[0];
  assert.equal(tex.emissive, false, 'the scroll is not a light source');
  assert.equal(tex.stipple, null, 'no stippled halo: it must be looked for');

  const parchment = new Set(RAMPS.map);
  const ribbon = new Set(RAMPS.seal);
  let paper = 0;
  let red = 0;
  let lowest = -1;
  let minX = SIZE;
  let maxX = -1;
  let minY = SIZE;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const idx = tex.indices[(y << 6) | x];
      if (idx === 0) continue;
      assert.ok(parchment.has(idx) || ribbon.has(idx), `texel ${x},${y} (index ${idx}) is not parchment or ribbon`);
      if (parchment.has(idx)) paper++;
      else red++;
      if (y > lowest) lowest = y;
      if (y < minY) minY = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  assert.ok(paper > 400, `too little parchment (${paper} texels) to read as a roll`);
  assert.ok(red > 30 && red < paper / 3, `the ribbon is an accent: ${red} red vs ${paper} parchment texels`);
  assert.equal(lowest, MAP_FLOOR_ROW, 'the raycaster rests MAP_FLOOR_ROW on the floor, so the art must end there');
  // A roll lying on its side: much wider than tall, and in the lower half of the sprite.
  assert.ok(maxX - minX + 1 >= (lowest - minY + 1) * 2, 'the scroll must be a landscape roll');
  assert.ok(minY > SIZE / 2, 'the scroll lies low in its sprite so it can rest on the floor');

  // Dim: nothing brighter than the parchment's own highlight, and none of the glow colours.
  const lumOf = (/** @type {number} */ i) =>
    0.299 * PALETTE_RGB[i * 3] + 0.587 * PALETTE_RGB[i * 3 + 1] + 0.114 * PALETTE_RGB[i * 3 + 2];
  for (const idx of new Set(tex.indices)) {
    if (idx === 0) continue;
    assert.ok(lumOf(idx) <= lumOf(C.goldLight), `index ${idx} is brighter than the dim-art ceiling`);
    assert.ok(![C.white, C.fireCore, C.fireHot, C.gemSpec, C.goldPale].includes(idx), `glow colour ${idx} in the scroll`);
  }

  const again = createTextures(1234).map[0];
  assert.deepEqual(again.indices, tex.indices, 'the scroll repaints identically for a seed');
});

/**
 * Luminance of stone ramp step `k`.
 * @param {number} k
 * @returns {number}
 */
function stoneLum(k) {
  const i = RAMPS.stone[k];
  return 0.299 * PALETTE_RGB[i * 3] + 0.587 * PALETTE_RGB[i * 3 + 1] + 0.114 * PALETTE_RGB[i * 3 + 2];
}

/**
 * The painter's contract: the joint grid owns stone steps 0–2 and a block face never goes below
 * step 3 (`FACE_MIN_STEP` in `textures.js`). Anything at or above this luminance is face.
 *
 * DERIVED, not guessed, and that matters — the old classifier was a hard-coded `45`, which falls
 * between step 1 (L36) and step 2 (L51), i.e. *inside* the mortar bed. Half of every joint row was
 * therefore counted as face and half of every dark face as mortar, which is why neither of the two
 * tests below could see a joint band that had grown to 5 texels of a 16-texel course.
 */
const FACE_LUM = (stoneLum(2) + stoneLum(3)) / 2;

/**
 * Rows of a wall texture that are course joints: most of the row is joint-toned.
 * @param {Uint8Array} indices
 * @returns {number[]} joint row indices
 */
function mortarRows(indices) {
  /** @type {number[]} */
  const rows = [];
  for (let y = 0; y < SIZE; y++) {
    let dark = 0;
    for (let x = 0; x < SIZE; x++) if (lum(indices, x, y) < FACE_LUM) dark++;
    if (dark > SIZE * 0.6) rows.push(y);
  }
  return rows;
}

test('every wall variant puts its bed joints on the same rows, so courses run unbroken along a wall', () => {
  // The variants used to carry their own course phases (and the raycaster slid tiles vertically) to
  // stop lit bevels fusing into rails down a corridor; the joints then jumped height at every tile
  // seam. Now the rails are broken per block (bevel strength, tone, grain) and the joints must agree.
  // The shared table is four 16-texel courses starting on row 8, with the 2-texel bed joint at the
  // bottom of each: joints on rows 6-7, 22-23, 38-39 and 54-55.
  const phase = (/** @type {number} */ y) => (y - 8) & 15;
  const joint = (/** @type {number} */ y) => phase(y) >= 14;
  for (const i of [0, 1, 2, 3]) {
    const rows = mortarRows(set.wall[i].indices);
    // Every row that reads as a joint must be ON the shared bed — no variant may put one anywhere
    // else, and no *face* row may read as one either. The old bound allowed phase 11, three rows of
    // slack, because the face painter floored its two shading rows onto the bed's own tones and they
    // read as joint; with `FACE_MIN_STEP` they cannot, so this is now exact.
    for (const r of rows) assert.ok(phase(r) >= 14, `wall[${i}] has a joint on row ${r}, off the shared courses`);
    if (i < 2) {
      // Moss hides some mortar on the mossy and vined variants. The plain wall must show every joint
      // row; the cracked one carries a trace of moss (0.12) that may creep over part of one joint
      // (its two rows), never more.
      let missing = 0;
      for (let y = 0; y < SIZE; y++) if (joint(y) && !rows.includes(y)) missing++;
      assert.ok(missing <= (i === 0 ? 0 : 2), `wall[${i}] is missing ${missing} joint rows (${rows.join(',')})`);
    } else {
      assert.ok(rows.length >= 6, `wall[${i}] shows too few joints (${rows.join(',')})`);
    }
  }
  const plain = mortarRows(set.wall[0].indices);
  // The eye sits at exactly half the wall height, so texel row 32 is on the horizon at every distance.
  // A joint there is a dead-straight line across every wall on screen (it shipped once), so the rows
  // around the eye line must be block face.
  for (let y = 29; y <= 35; y++) assert.ok(!plain.includes(y), `a course joint sits at eye level (row ${y})`);
  // …and the bed is exactly two texels of every 16-texel course, not three and not five.
  assert.equal(plain.length, 8, `the plain wall shows ${plain.length} joint rows, not 4 courses × 2 (${plain.join(',')})`);
  // The bond still wraps: the course that starts on row 56 continues through row 0.
  assert.ok(!plain.includes(0) && !plain.includes(SIZE - 1), 'the wrapping course must be continuous block face');
});

test('block bevels vary in strength, so the shared joints cannot fuse into bright rails', () => {
  // With every joint at the same height, a uniform lit top edge would run the length of a corridor
  // as one bright line per course. Measure the top-edge row of each course: its tone must vary.
  const indices = set.wall[0].indices;
  /** @type {Set<number>} */
  const tones = new Set();
  for (const edge of [8, 24, 40, 56]) {
    for (let x = 0; x < SIZE; x += 3) tones.add(Math.round(lum(indices, x, edge)));
  }
  assert.ok(tones.size >= 4, `the lit top edges use only ${tones.size} tones — they would read as rails`);
});

test('block faces carry single-texel grain', () => {
  // Close up a face covers hundreds of screen pixels, and the flat weathering patches alone read as
  // smeared concrete. Count flecks: a texel one stone-ramp step off a flat run above and below it.
  const stone = Array.from(RAMPS.stone);
  for (const i of [0, 1]) {
    const t = set.wall[i].indices;
    const at = (/** @type {number} */ x, /** @type {number} */ y) => t[((y & 63) << 6) | (x & 63)];
    let flecks = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const c = at(x, y);
        const step = stone.indexOf(c);
        const up = at(x, y - 1);
        const upStep = stone.indexOf(up);
        if (step < 2 || upStep < 2 || up === c || at(x, y + 1) !== up) continue;
        if (Math.abs(upStep - step) !== 1) continue;
        if (at(x - 1, y) === up || at(x + 1, y) === up) flecks++;
      }
    }
    // Twelve blocks per texture; the painter scatters 22–37 flecks on each, of which the ones with a
    // flat run above and below are measurable here — ~80 per variant. The gauntlet called the faces
    // "big flat blotches" at the old 8–14 per block, so this floor is deliberately well above them.
    assert.ok(flecks >= 60, `wall[${i}] has only ${flecks} grain flecks`);
  }
});

test('wall blocks are landscape, not square, and not slabs', () => {
  // A tile's 64 texels of width compress to 10-25 screen pixels on a grazing corridor wall while its
  // 64 texels of height stay 60-240, so a square block lands on screen as a thin portrait sliver —
  // but a face much past 2:1 stops reading as masonry and starts reading as a brick or a slab, which
  // is what the gauntlet measured at 2.2–3:1. The reference's blocks are ~1.4–1.6:1; the painter now
  // lays three 20–24-texel cells per course (faces 17–21 × 13). Measure face runs along each course.
  const indices = set.wall[0].indices;
  const joints = mortarRows(indices);
  /** @type {number[]} */
  const courseHeights = [];
  /** @type {number[]} */
  const runs = [];
  for (let k = 0; k < joints.length; k++) {
    const next = joints[(k + 1) % joints.length] + (k + 1 === joints.length ? SIZE : 0);
    const gap = next - joints[k] - 1;
    if (gap < 5) continue; // adjacent mortar rows of the same joint
    courseHeights.push(gap);
    const mid = (joints[k] + 1 + (gap >> 1)) & (SIZE - 1);
    let run = 0;
    // Walk twice around the row so a run crossing the wrap is counted whole.
    for (let x = 0; x < SIZE * 2; x++) {
      const face = lum(indices, x & (SIZE - 1), mid) >= FACE_LUM;
      if (face) run++;
      else {
        if (run > 0 && x - run >= SIZE >> 1 && x - run < SIZE + (SIZE >> 1)) runs.push(run);
        run = 0;
      }
    }
  }
  assert.ok(courseHeights.length >= 3, `expected at least 3 courses, found ${courseHeights.length}`);
  runs.sort((a, b) => a - b);
  const medianRun = runs[runs.length >> 1];
  const meanHeight = courseHeights.reduce((a, b) => a + b, 0) / courseHeights.length;
  assert.ok(
    medianRun >= meanHeight * 1.2,
    `blocks are ${medianRun}×${meanHeight.toFixed(1)} texels — not landscape enough to survive foreshortening`,
  );
  assert.ok(
    medianRun <= meanHeight * 2,
    `blocks are ${medianRun}×${meanHeight.toFixed(1)} texels — long slabs, not the reference's ~1.5:1 masonry`,
  );
});

test('walls use the whole stone ramp, and no variant is a ramp step off its siblings', () => {
  // A wall that came out flat would still pass every structural test above, so assert the tonal
  // spread the art direction calls for: dark joints, mid faces and light bevels.
  //
  // BOTH ends, and this is the point. The old version of this test had only lower bounds —
  // `dark > 5 %` and `light > 5 %` — so a wall that was far TOO dark passed it unchanged: dark at
  // 47 % is as green as dark at 6 %. It duly stayed green while `baseT`'s ±0.25 spread, drawn
  // independently for only ~9 interior blocks a variant, put wall[0]'s median texel luminance a
  // whole ramp step (51) below wall[1..3]'s (73). The raycaster picks the variant per tile by hash,
  // so a corridor alternated tile by tile between light stone and near-black and read as patchwork.
  for (let v = 0; v < 4; v++) {
    const ix = set.wall[v].indices;
    // Distinct FACE tones, not distinct colours: the colour count moves whenever the joint grid or
    // the moss does, which is not what "flat" means.
    /** @type {Set<number>} */
    const faceSteps = new Set();
    let dark = 0;
    let light = 0;
    for (const idx of ix) {
      const step = RAMPS.stone.indexOf(idx);
      if (step >= 3) faceSteps.add(step);
      const l = 0.299 * PALETTE_RGB[idx * 3] + 0.587 * PALETTE_RGB[idx * 3 + 1] + 0.114 * PALETTE_RGB[idx * 3 + 2];
      if (l < FACE_LUM) dark++;
      else if (l > 120) light++;
    }
    assert.ok(faceSteps.size >= 5, `wall[${v}] paints its faces in only ${faceSteps.size} tones — too flat for stonework`);
    assert.ok(dark > AREA * 0.05, `wall[${v}] has no joint grooves`);
    assert.ok(light > AREA * 0.05, `wall[${v}] has no lit block faces`);
    // The UPPER bound the old test was missing: a wall that is mostly joint is not masonry. Two
    // texels of every 16-texel course plus a one-texel head joint every ~21 is ~17 %; 28 % is the
    // band the reference's masonry sits in, and the shipped-and-failing build measured 41-55 %.
    assert.ok(dark < AREA * 0.28, `wall[${v}] is ${((dark / AREA) * 100) | 0} % joint tone — tiles on a mesh, not masonry`);
  }
  // Cross-variant parity: every variant's median must land in the same band, and the spread across
  // the four must be under one ramp step (the smallest difference a player could read as patchwork).
  const medians = [0, 1, 2, 3].map((v) => {
    const l = Array.from(set.wall[v].indices, (idx) =>
      0.299 * PALETTE_RGB[idx * 3] + 0.587 * PALETTE_RGB[idx * 3 + 1] + 0.114 * PALETTE_RGB[idx * 3 + 2],
    ).sort((a, b) => a - b);
    return l[l.length >> 1];
  });
  for (const [v, m] of medians.entries()) {
    assert.ok(m >= 80 && m <= 130, `wall[${v}]'s median texel luminance is ${m.toFixed(0)}, outside the 80-130 band`);
  }
  const spread = Math.max(...medians) - Math.min(...medians);
  const oneStep = stoneLum(5) - stoneLum(4);
  assert.ok(
    spread < oneStep,
    `variant medians span ${spread.toFixed(0)} luminance (${medians.map((m) => m.toFixed(0)).join('/')}) — over one ramp step (${oneStep.toFixed(0)}), so a corridor reads as patchwork`,
  );
});

test('the dark band between two courses is at most 3 texels of 16', () => {
  // THE defect this wave was failed for. `paintBlock` darkened the last TWO rows and columns of
  // every face and floored the result at ramp step 2 — one step above the bed's own steps 0-1 — so
  // the contiguous dark band was 2 shadow + 3 bed = 5 texels of a 16-texel course (31 %), against
  // ~10-13 % measured off the reference plate's masonry. Rendered, that is not coursed stone: it is
  // light tiles floating on a near-black mesh, and it was the dominant read in every shipped frame.
  //
  // Walk each column of each variant twice round (so a run crossing the wrap is counted whole) and
  // measure the longest run of joint-toned texels. Head-joint columns — the ~1 in 21 that ARE a
  // vertical joint top to bottom — are excluded; this measures the band a block face sits between.
  const stone = Array.from(RAMPS.stone);
  // The last bed row of each of the four courses (`COURSES` starts at row 8 with a 16-texel pitch).
  const BEDS = [7, 23, 39, 55];
  for (let v = 0; v < 4; v++) {
    const ix = set.wall[v].indices;
    const isJoint = (/** @type {number} */ x, /** @type {number} */ y) => {
      const step = stone.indexOf(ix[((y & (SIZE - 1)) << 6) | (x & (SIZE - 1))]);
      return step >= 0 && step <= 2;
    };
    /** @type {number[]} */
    const bands = [];
    for (let x = 0; x < SIZE; x++) {
      for (const bed of BEDS) {
        // Skip a column that is a HEAD joint here: it is a vertical joint by design, not the band
        // between two faces, and it is what makes a naive longest-run measurement useless.
        if (isJoint(x, bed - 8) || isJoint(x, bed + 8)) continue;
        let run = 0;
        for (let y = bed; run <= SIZE && isJoint(x, y); y--) run++;
        for (let y = bed + 1; run <= SIZE && isJoint(x, y); y++) run++;
        bands.push(run);
      }
    }
    bands.sort((a, b) => a - b);
    const median = bands[bands.length >> 1];
    const worst = bands[bands.length - 1];
    assert.ok(
      median <= 3,
      `wall[${v}]'s course band is ${median} of 16 texels (${((median / 16) * 100) | 0} %) — the reference's is 10-13 %`,
    );
    assert.ok(worst <= 4, `wall[${v}]'s worst course band is ${worst} texels — a face is dissolving into the joint grid`);
    // Coverage last, so a band failure reports the band rather than the sample count: when the bond
    // is this broken, most columns are joint-toned and the head-joint filter rejects them.
    assert.ok(bands.length > SIZE * 2, `wall[${v}] gave only ${bands.length} face-to-face joints to measure`);
  }
});

test('no world surface wears the ordered dither as a visible chessboard', () => {
  // `rampPickChunky` resolves a tone between two ramp steps with a 2x2 ordered dither. That is the
  // right tool for a gradient at low magnification and the wrong one anywhere a texel is six or more
  // screen pixels, because the two alternating steps stop reading as a blend and start reading as a
  // chessboard painted on the stone. The wall painter documents this at `rampPickFlat` and avoids
  // it for its block faces and its bed joint — but the floor's wet sheen and the ceiling's plank
  // grain still went through the dithered pick, and the near floor and near ceiling are exactly the
  // surfaces that cover hundreds of screen pixels at exactly that range.
  //
  // Invisible above ~2x magnification, so it is counted rather than looked at: a 2x2 quad of two
  // alternating indices (a == d, b == c, a != b) is a dither cell and nothing else produces one in
  // quantity. Measured before the fix: floor 215/172/158, ceiling 135/131. After: 28/23/11, 12/5.
  /** @param {Uint8Array} ix @returns {number} */
  const ditherQuads = (ix) => {
    let n = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const a = ix[(y << 6) | x];
        const b = ix[(y << 6) | ((x + 1) & (SIZE - 1))];
        const c = ix[(((y + 1) & (SIZE - 1)) << 6) | x];
        const d = ix[(((y + 1) & (SIZE - 1)) << 6) | ((x + 1) & (SIZE - 1))];
        if (a !== b && a === d && b === c) n++;
      }
    }
    return n;
  };
  for (const key of SURFACE_KEYS) {
    for (const [v, tex] of set[key].entries()) {
      const n = ditherQuads(tex.indices);
      assert.ok(
        n <= 60,
        `${key}[${v}] carries ${n} ordered-dither cells — a visible chessboard at the range this surface is viewed from`,
      );
    }
  }
});

test('a joint keeps a readable separation from fog, so a corridor does not crush to black', () => {
  // The distance half of the same defect. The bed used to be painted at `rampPickFlat(stone, 0.015 +
  // n * 0.14)`, which quantises to steps 0-1 only: #11161f (L22) and #1d2433 (L36). The fog colour
  // is #0a0e18 (L14), and level 0 of every tint block of the raycaster's colormap IS that fog
  // colour — so the joints were 8 and 22 luminance units above pure fog while the faces sat at
  // L51-L204. The joints crushed to fog several tiles before the faces did and the wall stopped
  // being masonry: disconnected light patches on black.
  //
  // Measured on the texture rather than on a frame, because this is a property of the paint — the
  // colormap can only scale what it is handed. `raycaster.test.mjs` checks the rendered consequence.
  const fogLum =
    0.299 * PALETTE_RGB[C.fog * 3] + 0.587 * PALETTE_RGB[C.fog * 3 + 1] + 0.114 * PALETTE_RGB[C.fog * 3 + 2];
  for (let v = 0; v < 4; v++) {
    const lums = Array.from(set.wall[v].indices, (idx) =>
      0.299 * PALETTE_RGB[idx * 3] + 0.587 * PALETTE_RGB[idx * 3 + 1] + 0.114 * PALETTE_RGB[idx * 3 + 2],
    ).sort((a, b) => a - b);
    const p02 = lums[Math.floor(lums.length * 0.02)];
    assert.ok(
      p02 >= fogLum * 2,
      `wall[${v}]'s darkest 2 % sits at L${p02.toFixed(0)}, only ${(p02 / fogLum).toFixed(2)}x the fog colour (L${fogLum.toFixed(0)}) — the joints will crush to fog before the faces do`,
    );
  }
});

test('the modelled sconce changes silhouette across its views, and its flame follows the cup', () => {
  // Frame 0 of each view: the iron (non-fire) texels must differ view to view, or the "3D" fan
  // would be one billboard repeated.
  const fire = new Set(RAMPS.fire);
  /** @param {number} v */
  const iron = (v) => set.torch[v * TORCH_FRAMES].indices.map((c) => (c !== 0 && !fire.has(c) ? c : 0));
  for (let v = 1; v < TORCH_VIEWS; v++) assert.notDeepEqual(iron(v), iron(v - 1), `sconce views ${v - 1} and ${v} match`);
  // The outermost views are mirror images in silhouette: the cup sits to opposite sides of centre.
  /** @param {number} v */
  const fireCentre = (v) => {
    const ix = set.torch[v * TORCH_FRAMES].indices;
    let sx = 0;
    let n = 0;
    for (let p = 0; p < AREA; p++) if (fire.has(ix[p])) (sx += p & 63), n++;
    return sx / n;
  };
  assert.ok(fireCentre(0) < 30 && fireCentre(TORCH_VIEWS - 1) > 34, `flame centres ${fireCentre(0)} / ${fireCentre(TORCH_VIEWS - 1)}`);
});

test('the flask casts a floor shadow: void texels, dithered only at the edge', () => {
  for (const [f, t] of set.oil.entries()) {
    let solid = 0;
    let edge = 0;
    for (let p = 0; p < AREA; p++) {
      if (t.stipple !== null && t.stipple[p] === 1) {
        assert.equal(t.indices[p], C.void, `oil[${f}] stipples a non-shadow texel at ${p}`);
        edge++;
      } else if (t.indices[p] === C.void) solid++;
    }
    assert.ok(solid > 20 && edge > 10, `oil[${f}] shadow: ${solid} solid, ${edge} dithered texels`);
  }
});

test('every floor pickup is bright enough to be SEEN on a dark floor', async () => {
  // The kinds are read out of the renderer's own item dispatch, not transcribed here. That dispatch
  // is the source of truth for "what gets drawn lying on the floor", and a hand-written copy of it
  // drifts in exactly the member nobody remembered to add. The floor assertion below is what stops
  // a regex that has quietly stopped matching from passing this test vacuously.
  const src = await readFile(new URL('./raycaster.js', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const isGem = '), src.indexOf('const d = Math.sqrt(d2);'));
  const kinds = [...new Set([...block.matchAll(/kind !== '(\w+)'|kind === '(\w+)'/g)].map((m) => m[1] || m[2]))];
  assert.ok(kinds.length >= 4, `only ${kinds.length} pickup kinds found in the renderer's dispatch: the pattern has gone stale`);

  const set = createTextures();
  const luma = (/** @type {number} */ i) =>
    PALETTE_RGB[i * 3] * 0.3 + PALETTE_RGB[i * 3 + 1] * 0.59 + PALETTE_RGB[i * 3 + 2] * 0.11;
  const report = [];
  for (const kind of kinds) {
    const frames = set[kind];
    assert.ok(Array.isArray(frames) && frames.length > 0, `the renderer draws '${kind}' but the texture set has no art for it`);
    const tex = frames[0];
    let n = 0;
    let total = 0;
    for (let i = 0; i < SIZE * SIZE; i++) {
      const v = tex.indices[i];
      // The cast shadow is stippled and lies on the floor: it is not the object, and counting it
      // drags every mean toward the floor's own value.
      if (v === 0 || (tex.stipple !== null && tex.stipple[i] === 1)) continue;
      n++;
      total += luma(v);
    }
    const mean = total / n;
    report.push(`${kind} ${mean.toFixed(0)}`);
    // A pickup lies on a floor whose own mean luma is around 40, lit by a torch that is running
    // out. The pickaxe shipped at 43 — the darkest pickup in the game, and the SPARSEST as well
    // (547 lit texels in a 46x45 box, 26% fill, against the flask's 55%), which is two independent
    // reasons to walk past it. Value is the half that can give; the shape of a pick cannot.
    assert.ok(mean >= 60, `the '${kind}' pickup's mean luma is ${mean.toFixed(0)}: it disappears into the floor (${report.join(', ')})`);
  }
});
