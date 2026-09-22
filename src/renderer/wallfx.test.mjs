// @ts-check
/**
 * @file The Deep wave's derived walls (ARCHITECTURE.md §4.13, `wallfx.js`).
 *
 * Every assertion runs over **every tileset** in `TILESETS` — the list is read from the export, not
 * transcribed — because the whole point of deriving these walls is that a tileset nobody looked at
 * gets them too, and that is exactly the one that would be wrong.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { PALETTE_GLOW, PALETTE_RGB, PALETTE_SIZE, RAMPS } from './palette.js';
import { SIZE, createTextures, finish } from './textures.js';
import { TILESETS, createTilesetTextures } from './tilesets/index.js';
import { SEAM_COLS, deriveWallFx } from './wallfx.js';

const KEEP = createTextures();
const SETS = TILESETS.map((def, i) => ({ id: def.id, set: createTilesetTextures(i, undefined, KEEP) }));
const FX_KEYS = /** @type {const} */ (['cracked', 'crumbling', 'spiked']);

/**
 * @param {Uint8Array} a @param {Uint8Array} b
 * @returns {number} texels that differ
 */
function diff(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

test('every tileset gets the three derived walls, in the exact Texture shape finish() returns', () => {
  assert.ok(SETS.length >= 7, `every tileset was enumerated (${SETS.length})`);
  for (const { id, set } of SETS) {
    assert.equal(set.tileset === undefined ? 'keep' : set.tileset, id);
    for (const key of FX_KEYS) {
      const tex = set[key];
      assert.ok(tex, `${id}.${key} exists`);
      const want = finish(tex.indices, null, false);
      assert.deepEqual(Object.keys(tex).sort(), Object.keys(want).sort(), `${id}.${key} has finish()'s keys`);
      assert.equal(tex.w, SIZE);
      assert.equal(tex.h, SIZE);
      assert.equal(tex.stipple, null);
      assert.equal(tex.emissive, false);
      assert.ok(tex.indices instanceof Uint8Array && tex.indices.length === SIZE * SIZE);
      assert.deepEqual(tex.pixels, want.pixels, `${id}.${key} pixels are the packed palette`);
    }
  }
});

test('a derived wall is on-palette, never the transparency key, and never newly self-lit', () => {
  for (const { id, set } of SETS) {
    const src = set.wall[0].indices;
    for (const key of FX_KEYS) {
      const ix = set[key].indices;
      for (let i = 0; i < ix.length; i++) {
        assert.ok(ix[i] !== 0, `${id}.${key} texel ${i} is the transparency key: a hole in the wall`);
        assert.ok(ix[i] < PALETTE_SIZE, `${id}.${key} texel ${i} is off-palette (${ix[i]})`);
        if (PALETTE_GLOW[ix[i]] === 1) {
          assert.equal(ix[i], src[i], `${id}.${key} texel ${i} became a glow colour it was not before`);
        }
      }
    }
  }
});

test('the outer seam columns are untouched, so a derived wall still meets every ordinary variant', () => {
  assert.ok(SEAM_COLS >= 3, 'the seam margin is at least the three columns the variants share');
  for (const { id, set } of SETS) {
    const src = set.wall[0].indices;
    for (const key of FX_KEYS) {
      const ix = set[key].indices;
      for (let y = 0; y < SIZE; y++) {
        for (let k = 0; k < SEAM_COLS; k++) {
          for (const x of [k, SIZE - 1 - k]) {
            assert.equal(ix[(y << 6) | x], src[(y << 6) | x], `${id}.${key} changed seam texel (${x},${y})`);
          }
        }
      }
    }
  }
});

test('each wall is visibly its own thing: damaged, more damaged, and steel', () => {
  for (const { id, set } of SETS) {
    const src = set.wall[0].indices;
    const cracked = diff(src, set.cracked.indices);
    const crumbling = diff(src, set.crumbling.indices);
    // A fracture is a few hundred texels: fewer is a hairline nobody finds, more is a repaint.
    assert.ok(cracked > 150 && cracked < 1400, `${id}: cracked changes ${cracked} texels`);
    // The same wall one blow later has to read as WORSE, not as different.
    assert.ok(crumbling > cracked * 1.5, `${id}: crumbling (${crumbling}) is clearly worse than cracked (${cracked})`);
    // Spikes are steel: a good share of the wall is drawn from the steel ramp's bright end, which
    // no masonry uses.
    const bright = new Set([...RAMPS.steel].slice(-3));
    let glints = 0;
    for (const v of set.spiked.indices) if (bright.has(v)) glints++;
    let before = 0;
    for (const v of src) if (bright.has(v)) before++;
    assert.ok(glints - before > 120, `${id}: spiked carries only ${glints - before} bright steel texels`);
  }
});

/**
 * Connected components of PAINTED steel in a spiked wall, as {x0,x1,y0,y1,n} boxes.
 *
 * "Painted" matters: `glacier`'s ice masonry is already drawn from colours the steel ramp also
 * uses, so a test that asked "is this texel a steel colour" measured the tileset rather than the
 * spikes and called a 39-texel stretch of ice a shelf. A texel counts only when the spike pass
 * CHANGED it to steel.
 * @param {Uint8Array} ind the spiked wall
 * @param {Uint8Array} src the plain wall it was derived from
 * @returns {{x0:number,x1:number,y0:number,y1:number,n:number}[]}
 */
function steelBlobs(ind, src) {
  const ramp = new Set([...RAMPS.steel]);
  const steel = { has: (/** @type {number} */ i) => ramp.has(ind[i]) && ind[i] !== src[i] };
  const seen = new Uint8Array(ind.length);
  const out = [];
  const stack = [];
  for (let i = 0; i < ind.length; i++) {
    if (seen[i] || !steel.has(i)) continue;
    const b = { x0: 63, x1: 0, y0: 63, y1: 0, n: 0 };
    stack.push(i);
    seen[i] = 1;
    while (stack.length > 0) {
      const j = /** @type {number} */ (stack.pop());
      const x = j & 63;
      const y = j >> 6;
      b.n++;
      if (x < b.x0) b.x0 = x;
      if (x > b.x1) b.x1 = x;
      if (y < b.y0) b.y0 = y;
      if (y > b.y1) b.y1 = y;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 63 || ny < 0 || ny > 63) continue;
        const k = (ny << 6) | nx;
        if (seen[k] || !steel.has(k)) continue;
        seen[k] = 1;
        stack.push(k);
      }
    }
    out.push(b);
  }
  return out;
}

/**
 * A spiked wall is a TRAP, and the three things below are what make a flat texture read as one.
 * Written against the art that failed them: the first spiked wall painted long thin cones standing
 * TIP-UP on a full-width iron strap, and on screen it read as bottles on a shelf — a wine rack, the
 * exact thing the painter's own comment set out to avoid. None of the 987 tests then passing said
 * anything about it, because none of them asked what the shape MEANT.
 *
 * Each of these is a promise about the silhouette, not about a texel. They are measured over every
 * tileset, because the one nobody looked at is the one that would be wrong.
 */
test('a spiked wall reads as a trap: no shelf, spikes that protrude, and a stain', () => {
  const ramp = new Set([...RAMPS.steel]);
  const span = 64 - 2 * SEAM_COLS;

  // The silhouette is measured on a FLAT synthetic wall, not on a tileset's masonry. `paintSpikes`
  // draws the same shapes whatever it is handed, and on a real tileset the measurement cannot tell
  // paint from stone: `glacier`'s ice is already drawn from colours the steel ramp uses, and its
  // own shadow tones land on iron too, so "is this texel steel" answered yes for 39 contiguous
  // texels of untouched ice and called it a shelf. One flat source colour outside the steel ramp
  // removes the ambiguity entirely — anything steel afterwards was painted.
  const flatIndex = (() => {
    for (let i = 1; i < PALETTE_SIZE; i++) if (!ramp.has(i) && PALETTE_GLOW[i] !== 1) return i;
    throw new Error('no non-steel palette entry to build a flat wall from');
  })();
  const flat = finish(new Uint8Array(SIZE * SIZE).fill(flatIndex), null, false);
  const { spiked } = deriveWallFx(flat, 0xdee9);
  const ind = spiked.indices;
  const src = flat.indices;
  const painted = (/** @type {number} */ i) => ramp.has(ind[i]);

  // 1. No SHELF. A continuous steel bar across the tile is the strongest horizontal line in the
  //    texture, and a horizontal line with things standing on it is a shelf whatever the things
  //    are. No row may be steel across more than half the paintable width.
  for (let y = 0; y < SIZE; y++) {
    let run = 0;
    let longest = 0;
    for (let x = SEAM_COLS; x < SIZE - SEAM_COLS; x++) {
      run = painted((y << 6) | x) ? run + 1 : 0;
      if (run > longest) longest = run;
    }
    assert.ok(longest <= span * 0.5, `row ${y} is an unbroken steel bar ${longest}/${span} wide — that is a shelf`);
  }

  // 2. The spikes PROTRUDE. A spike pointing out of the wall projects to a SQUAT triangle (it is
  //    foreshortened), not to a tall needle lying flat on the masonry.
  const blobs = steelBlobs(ind, src).filter((b) => b.n >= 20);
  assert.ok(blobs.length >= 8, `only ${blobs.length} spike-sized steel shapes on the wall`);
  for (const b of blobs) {
    const w = b.x1 - b.x0 + 1;
    const h = b.y1 - b.y0 + 1;
    // Not a needle. A spike far taller than it is wide is a rod propped against the wall; some
    //   foreshortening is what says it is coming out of it. 1.8, not 1.35: at 1.35 the shape is so
    //   squat that six texels of width have to carry three value bands, and what reached the screen
    //   was a dark cup with a white slash beside it. The tip-UP defect the first art had is caught
    //   by the taper below, not by this ratio — that art was 1.64 and would have passed either way.
    assert.ok(h <= w * 1.8, `a spike is ${w}x${h} — too tall to read as pointing OUT of the wall`);
    // …and it TAPERS to the point. A squat shape that widens downward is a wedge hanging off a
    // collar, not a spike, and it passes an aspect-ratio test unchanged — a mutation that simply
    // flipped the taper survived the assertion above. Measured as the mean painted width over the
    // blob's top third against its bottom third.
    const widthAt = (/** @type {number} */ y) => {
      let n = 0;
      for (let x = b.x0; x <= b.x1; x++) if (ramp.has(ind[(y << 6) | x])) n++;
      return n;
    };
    let head = 0;
    let tail = 0;
    const third = Math.max(1, Math.round(h / 3));
    for (let k = 0; k < third; k++) {
      head += widthAt(b.y0 + k);
      tail += widthAt(b.y1 - k);
    }
    assert.ok(head > tail * 1.6, `a spike is ${head / third} wide at its collar and ${tail / third} at its point: it does not taper`);
  }

  // 3. Each spike throws a shadow, and throws it OFF TO ONE SIDE. This is the depth cue a flat
  //    texture cannot do without: a shadow tight under an object says the object is touching the
  //    surface, one displaced down and across says it stands off it.
  //
  //    The first version counted "texels the paint darkened" and was VACUOUS — the whole-tile
  //    course shading darkens nearly every texel on its own, so deleting the cast shadow AND the
  //    rust outright still passed it. A mutation run is what said so.
  //
  //    Shadow and rust are measured APART, by warmth. They are two different marks that fall in two
  //    different directions — the shadow away from the key light, the stain straight down under
  //    gravity — and a measurement that averages them answers neither question. (It failed exactly
  //    that way: a stain pulled plumb-left dragged the combined centroid back under the steel.)
  const warmth = (/** @type {number} */ i) => {
    const r = PALETTE_RGB[i * 3];
    const g = PALETTE_RGB[i * 3 + 1];
    const b = PALETTE_RGB[i * 3 + 2];
    return (r - b) / (r + g + b || 1);
  };
  const counts = new Map();
  for (const v of ind) if (!ramp.has(v)) counts.set(v, (counts.get(v) || 0) + 1);
  const base = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]; // the course shade itself
  let sx = 0;
  let sy = 0;
  let sn = 0;
  let tx = 0;
  let ty = 0;
  let tn = 0;
  let rusted = 0;
  for (let i = 0; i < ind.length; i++) {
    const v = ind[i];
    const x = i & 63;
    const y = i >> 6;
    if (ramp.has(v)) {
      tx += x;
      ty += y;
      tn++;
    } else if (warmth(v) > warmth(base) + 0.12) {
      rusted++;
    } else if (v !== base) {
      sx += x;
      sy += y;
      sn++;
    }
  }
  assert.ok(sn > 300, `only ${sn} texels of cast shadow, against ${tn} of steel`);
  assert.ok(sx / sn > tx / tn + 0.8, `the shadow sits at x ${(sx / sn).toFixed(1)} and the steel at ${(tx / tn).toFixed(1)}: it is not thrown sideways`);
  assert.ok(sy / sn > ty / tn + 1, `the shadow sits at y ${(sy / sn).toFixed(1)} and the steel at ${(ty / tn).toFixed(1)}: it is not thrown downward`);

  // 4. …and the iron RUSTS into the stone. A shadow alone is grey, and grey on grey is what let the
  //    first spiked wall read as clean display metal. Warmer than the wall it runs down — which is
  //    a measurement, not an opinion. (Deleting the rust survived every assertion above.)
  assert.ok(rusted > 150, `only ${rusted} texels are stained warmer than the wall: the iron does not rust`);
});

test('crumbling is the SAME fracture as cracked, further gone — not a different crack', () => {
  for (const { id, set } of SETS) {
    const src = set.wall[0].indices;
    const a = set.cracked.indices;
    const b = set.crumbling.indices;
    let damaged = 0;
    let kept = 0;
    for (let i = 0; i < src.length; i++) {
      if (a[i] === src[i]) continue;
      damaged++;
      if (b[i] !== src[i]) kept++;
    }
    assert.ok(kept / damaged > 0.85, `${id}: only ${((kept / damaged) * 100).toFixed(0)}% of the crack survives into crumbling`);
  }
});

test('deriveWallFx is deterministic, seed-sensitive, and total', () => {
  const wall = KEEP.wall[0];
  const a = deriveWallFx(wall, 7);
  const b = deriveWallFx(wall, 7);
  const c = deriveWallFx(wall, 8);
  for (const key of FX_KEYS) assert.deepEqual(a[key].indices, b[key].indices, `${key} repeats`);
  assert.ok(diff(a.cracked.indices, c.cracked.indices) > 50, 'another seed is another crack');
  // The source is never written to.
  const before = wall.indices.slice();
  deriveWallFx(wall, 9);
  assert.deepEqual(wall.indices, before);
  // Garbage in: still three drawable walls, never a throw and never the key.
  for (const bad of [null, undefined, {}, { indices: new Uint8Array(3) }]) {
    const fx = deriveWallFx(/** @type {any} */ (bad), NaN);
    for (const key of FX_KEYS) {
      assert.equal(fx[key].indices.length, SIZE * SIZE);
      assert.ok(fx[key].indices.every((v) => v !== 0 && v < PALETTE_SIZE), `${key} from ${JSON.stringify(bad)}`);
    }
  }
});
