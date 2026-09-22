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
/** Rows past a spike tip its shadow may still be falling on. */
const SHADOW_ROWS = 4;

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
 * Hand it the FLAT wall, never a tileset's. On real masonry the shadow pass darkens stone into
 * colours the steel ramp also uses, and two neighbouring spikes come back as one blob: measuring
 * `keep` this way reported a 14x13 merged pair that does not exist — on the flat wall the same
 * seeds give fourteen separate spikes, widest ten, every time.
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
/**
 * A featureless wall in ONE mid-tone colour, for every gate that measures the SHAPE the spike pass
 * draws rather than the stone it draws on.
 *
 * Flat, because on a real tileset the measurement cannot tell paint from stone: `glacier`'s ice is
 * already drawn from colours the steel ramp uses, and its own shadow tones land on iron too, so
 * "is this texel steel" answered yes for 39 contiguous texels of untouched ice and called it a
 * shelf — and, later, reported a splay correlation of 0.13 on a field that splays perfectly. One
 * source colour outside the steel ramp removes the ambiguity entirely: anything steel afterwards
 * was painted. `paintSpikes` draws the same shapes whatever wall it is handed, so measuring the
 * shape once measures it for all seven tilesets; what varies per tileset is measured per tileset,
 * in the gates that read the shipped tiles.
 *
 * MID-TONE, not merely the first non-steel index. The first is the palette's near-black, and on a
 * near-black wall `toneTable` has nowhere darker to go, so every darken maps to itself: the flat
 * wall these gates measured had no cast shadow on it AT ALL, and the shadow assertions were reading
 * the seam columns and the course feather instead. A shadow gate needs a surface a shadow can land
 * on — one with room to darken twice and still be on the palette.
 * @returns {{flat: ReturnType<typeof finish>, ramp: Set<number>}}
 */
function flatWall() {
  const ramp = new Set([...RAMPS.steel]);
  const lum = (/** @type {number} */ i) => PALETTE_RGB[i * 3] * 0.3 + PALETTE_RGB[i * 3 + 1] * 0.59 + PALETTE_RGB[i * 3 + 2] * 0.11;
  let flatIndex = -1;
  for (let i = 1; i < PALETTE_SIZE && flatIndex < 0; i++) {
    if (ramp.has(i) || PALETTE_GLOW[i] === 1) continue;
    if (lum(i) > 90 && lum(i) < 150) flatIndex = i;
  }
  assert.ok(flatIndex > 0, 'no mid-tone non-steel palette entry to build a flat wall from');
  assert.ok(
    [...Array(PALETTE_SIZE).keys()].some((i) => !ramp.has(i) && PALETTE_GLOW[i] !== 1 && lum(i) < 60),
    'the flat wall must have room below it for two darkening steps',
  );
  return { flat: finish(new Uint8Array(SIZE * SIZE).fill(flatIndex), null, false), ramp };
}

test('a spiked wall reads as a trap: no shelf, spikes that protrude, and a stain', () => {
  const span = 64 - 2 * SEAM_COLS;
  const { flat, ramp } = flatWall();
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
    // Only the paintable span. The seam columns are untouched BY CONTRACT (asserted three tests
    // up), so they are the source wall's colour and not the course shade — which made every one of
    // them count as cast shadow. That is 498 texels, half this bucket, sitting dead centre and
    // dragging the centroid to the middle of the tile; the assertion survived only while the real
    // shadow was displaced hard enough to outvote them, and went red the moment the shadow became
    // a short one. A gate must measure the thing it guards, and the seam is not the shadow.
    if (x < SEAM_COLS || x >= SIZE - SEAM_COLS) continue;
    // …and nothing the course shading left alone. The feather that softens the seam leaves every
    // other texel of the four edge columns at the SOURCE colour, which is neither the course shade
    // nor anything the spikes painted: 120 more texels of not-shadow, hard against the tile edges.
    if (v === src[i]) continue;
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

  // …and sideways, measured PER SPIKE rather than over the tile.
  //
  // The whole-tile version of this could not answer the question and finally admitted it. Two marks
  // that are not the cast shadow land in the same bucket: the socket bruise, which is centred on
  // the spike by design and sits ABOVE it, and (until the two filters above) 618 texels of seam and
  // feather. With the shadow shortened to a torchlit length the not-shadow outvoted it, and the
  // assertion read "31.7 against 31.6" — a true statement about a number that was measuring the
  // wrong thing. Each spike is now asked about its OWN shadow, in its own neighbourhood, below its
  // own collar: is the darkness this spike casts to the RIGHT of the steel that casts it.
  // Counted at each spike's own FLANKS, four texels out, not as a centroid over a neighbourhood.
  // A window wide enough to hold a spike's shadow is also wide enough to hold the shadow of the
  // spike beside it — at a pitch of ten texels it always is — and the first version of this counted
  // the left neighbour's shadow as evidence that this spike had thrown its own to the left. Every
  // right-hand spike came back BAD with a displacement of −2, which was a true measurement of the
  // wrong thing again. Four texels off the flank is inside the spike's own gap.
  const dark = (/** @type {number} */ i) => !ramp.has(ind[i]) && ind[i] !== src[i] && ind[i] !== base && warmth(ind[i]) <= warmth(base) + 0.12;
  // Every darkened texel belongs to exactly ONE spike — the nearest — and each spike is then asked
  // only about its own. Windows do not work here at any radius: wide enough to hold a spike's own
  // shadow is wide enough to hold its neighbour's, at a pitch of ten texels it always is, and the
  // first attempt duly reported every right-hand spike as throwing its shadow LEFT, which was the
  // left neighbour's. Nearest-spike is unambiguous and needs no radius at all.
  const mid = blobs.map((b) => ({ b, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, sx: 0, sy: 0, sn: 0, tx: 0, ty: 0, tn: 0 }));
  for (let i = 0; i < ind.length; i++) {
    const x = i & 63;
    const y = i >> 6;
    if (x < SEAM_COLS || x >= SIZE - SEAM_COLS) continue;
    const steel = ramp.has(ind[i]) && ind[i] !== src[i];
    if (!steel && !dark(i)) continue;
    let own = mid[0];
    let bestD = Infinity;
    for (const m of mid) {
      const d = (m.cx - x) ** 2 + (m.cy - y) ** 2;
      if (d < bestD) {
        bestD = d;
        own = m;
      }
    }
    if (steel) {
      own.tx += x;
      own.ty += y;
      own.tn++;
    } else {
      own.sx += x;
      own.sy += y;
      own.sn++;
    }
  }
  //
  // The claim each spike has to meet on its own is the DOWNWARD one, because that is the one the
  // splay cannot take away: a shadow thrown sideways is clear of a spike leaning away from it and
  // buried under one leaning along it, so the sideways throw only survives as a tile average (it is
  // 2.35 texels, asserted above). The shadow running past the POINT is what every spike gets, and
  // it is the cue that says this iron stands off the wall rather than being painted on it.
  const shadowed = mid.filter((m) => m.sn >= 10 && m.tn > 0 && m.sy / m.sn >= m.ty / m.tn + 1.5);
  assert.ok(
    shadowed.length >= blobs.length * 0.8,
    `only ${shadowed.length} of ${blobs.length} spikes throw a shadow clear below the steel that casts it — the rest lie flat on the wall`,
  );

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

/**
 * Luma of a palette index, for the two shape gates below.
 * @param {number} v
 * @returns {number}
 */
function luma(v) {
  return 0.299 * PALETTE_RGB[v * 3] + 0.587 * PALETTE_RGB[v * 3 + 1] + 0.114 * PALETTE_RGB[v * 3 + 2];
}

/**
 * The longest unbroken run, per row, of texels distinctly darker than this tile's own median texel.
 *
 * Self-normalising on purpose: `paintSpikes` shades the WHOLE tile a step darker, so a threshold
 * taken from the source wall would call every texel of the painted one dark and answer nothing.
 * Measured against each tile's own median, "dark" means the same thing before and after.
 * @param {Uint8Array} ind
 * @returns {number[]} one longest-run per row
 */
function darkRuns(ind) {
  const sorted = [...ind].map(luma).sort((a, b) => a - b);
  const thr = sorted[sorted.length >> 1] - 8;
  const out = [];
  for (let y = 0; y < SIZE; y++) {
    let run = 0;
    let longest = 0;
    for (let x = SEAM_COLS; x < SIZE - SEAM_COLS; x++) {
      run = luma(ind[(y << 6) | x]) < thr ? run + 1 : 0;
      if (run > longest) longest = run;
    }
    out.push(longest);
  }
  return out;
}

/**
 * ## A shelf drawn in SHADOW is still a shelf
 *
 * The gate above forbids a bar of *steel* across the tile, and the art passes it: the longest steel
 * run is 8 texels of 58. It says nothing about the strongest horizontal line actually in the
 * picture, which is drawn in shadow — the bruise each socket knocks into the stone, on one row,
 * every 11 texels. On a flat wall those leave 3-texel gaps and the gate that measured a flat wall
 * saw nothing. On the real masonry the gaps land on the stone's own mortar course and the rail
 * closes: `temple` goes from a longest dark run of 0 texels at row 1 to **55 of 58**.
 *
 * So the gate has to read the tile it ships, not a synthetic one, and it has to ask how much
 * darkness the PAINT added — a wall whose own masonry is banded is not the spikes' fault.
 */
test('a spiked wall draws no shelf in shadow either: the socket row is not a rail', () => {
  for (const { id, set } of SETS) {
    const src = set.wall[0].indices;
    const { spiked } = deriveWallFx(set.wall[0], 0xdee9);
    const before = darkRuns(src);
    const after = darkRuns(spiked.indices);
    const span = SIZE - 2 * SEAM_COLS;
    for (let y = 0; y < SIZE; y++) {
      const gain = after[y] - before[y];
      assert.ok(
        gain <= span * 0.25,
        `${id}: the spikes lengthen row ${y}'s dark run from ${before[y]} to ${after[y]} of ${span} — that is a rail, and a rail is a shelf`,
      );
    }
  }
});

/**
 * ## Iron driven through stone does not come out PARALLEL
 *
 * Every spike on the wall leans by exactly the same 5 texels over its length, so the field is
 * eighteen copies of one shape at one angle — which is what a rack of hung tools looks like, and
 * the reason the wall still read as a rack after the cant fixed the bottles. Two numbers say so and
 * neither of the shape gates above can see it: the spread of the leans is 0.0 texels, and the
 * correlation between where a spike sits across the tile and which way it leans is 0.
 *
 * Both are gated, because either alone is cheap to satisfy wrongly: random leans give spread with
 * no correlation (a scribble), and a tiny uniform gradient gives correlation with no spread. Iron
 * pointing OUT of a wall at the viewer splays — the further from the middle of the face, the more
 * side-on you see it — so the lean has to grow, and change sign, across the tile.
 */
test('the spikes splay out of the wall instead of hanging parallel', () => {
  const { flat, ramp } = flatWall();
  for (const seed of [0xdee9, 1, 77, 4242]) {
    const id = 'seed ' + seed;
    const { spiked } = deriveWallFx(flat, seed);
    const ind = spiked.indices;
    const src = flat.indices;
    const blobs = steelBlobs(ind, src).filter((b) => b.n >= 20);
    assert.ok(blobs.length >= 8, `${id}: only ${blobs.length} spike-sized steel shapes to measure`);
    /** Mean x of the painted steel on one row of a blob, or null. */
    const rowMid = (/** @type {{x0:number,x1:number}} */ b, /** @type {number} */ y) => {
      let sum = 0;
      let n = 0;
      for (let x = b.x0; x <= b.x1; x++) {
        const i = (y << 6) | x;
        if (ramp.has(ind[i]) && ind[i] !== src[i]) {
          sum += x;
          n++;
        }
      }
      return n === 0 ? null : sum / n;
    };
    const leans = [];
    const at = [];
    for (const b of blobs) {
      const top = rowMid(b, b.y0 + 1);
      const tip = rowMid(b, b.y1);
      if (top === null || tip === null) continue;
      leans.push(tip - top);
      at.push((b.x0 + b.x1) / 2 - SIZE / 2);
    }
    assert.ok(leans.length >= 8, `${id}: only ${leans.length} spikes could be measured`);
    const mean = (/** @type {number[]} */ a) => a.reduce((s, v) => s + v, 0) / a.length;
    const ml = mean(leans);
    const spread = Math.sqrt(mean(leans.map((v) => (v - ml) ** 2)));
    assert.ok(spread >= 1.5, `${id}: every spike leans the same way (spread ${spread.toFixed(2)} texels) — that is a rack, not a field`);
    const ma = mean(at);
    const cov = mean(at.map((v, i) => (v - ma) * (leans[i] - ml)));
    const sa = Math.sqrt(mean(at.map((v) => (v - ma) ** 2)));
    const r = cov / (sa * spread || 1);
    assert.ok(r >= 0.5, `${id}: a spike's lean does not follow its place on the wall (r=${r.toFixed(2)}) — the field does not splay out at the viewer`);
  }
});

/**
 * ## Iron you can SEE
 *
 * A spiked wall is a telegraph: the whole reason it is a different tile is that a player coming
 * down a corridor should read it before walking into it. What shipped read as a dark PATCH — the
 * painted steel averaged 51 against 57 for the stone around it on `keep`, 54 against 67 on
 * `temple`, 47 against 51 on `glacier`. Four of seven tilesets had iron dimmer than the masonry it
 * was driven through, which is a recess, not a spike; and the whole tile carried exactly fourteen
 * texels at the ramp's brightest step, one per point, which at the fifteen screen pixels a wall
 * occupies down a corridor survives as nothing at all.
 *
 * Measured on the SHIPPED tiles, not the flat one, because this is the one spike question whose
 * answer depends on the stone: it is a contrast, and a contrast has two sides.
 */
test('the spikes read as metal against their own wall, not as a dark patch in it', () => {
  const ramp = new Set([...RAMPS.steel]);
  const lum = (/** @type {number} */ v) => PALETTE_RGB[v * 3] * 0.3 + PALETTE_RGB[v * 3 + 1] * 0.59 + PALETTE_RGB[v * 3 + 2] * 0.11;
  // Derived from the ramp, not transcribed: the top two steps, whatever the ramp grows to.
  // The ramp's VERY top step, not its top two. The shaft's own lit flank is drawn one step down,
  // so a gate that counted both was answered by the blade and said nothing about the point — a
  // mutant that removed the tip cluster entirely survived it. Derived from the ramp, not
  // transcribed, with a floor so an extraction that matched nothing would fail rather than pass.
  const glint = new Set([RAMPS.steel[RAMPS.steel.length - 1]]);
  assert.ok(RAMPS.steel.length >= 5, `the steel ramp is only ${RAMPS.steel.length} long`);
  for (const { id, set } of SETS) {
    const src = set.wall[0].indices;
    const ind = deriveWallFx(set.wall[0], 0xdee9).spiked.indices;
    let sl = 0;
    let sn = 0;
    let wl = 0;
    let wn = 0;
    let bright = 0;
    let topSteel = 0;
    let topStone = 0;
    for (let i = 0; i < ind.length; i++) {
      const x = i & 63;
      if (x < SEAM_COLS || x >= SIZE - SEAM_COLS) continue;
      const v = ind[i];
      if (ramp.has(v) && v !== src[i]) {
        sl += lum(v);
        sn++;
        if (glint.has(v) && !glint.has(src[i])) bright++;
        if (lum(v) > topSteel) topSteel = lum(v);
      } else {
        wl += lum(v);
        wn++;
        if (lum(v) > topStone) topStone = lum(v);
      }
    }
    const steel = sl / sn;
    const stone = wl / wn;
    assert.ok(steel > stone + 12, `${id}: the spikes average ${steel.toFixed(0)} against ${stone.toFixed(0)} for the wall around them — that is a recess, not iron`);
    // …and the brightest thing on a wall set with steel is the steel. On a pale tileset the stone
    // can be brighter on average and still lose this, which is the one that decides where the eye
    // goes.
    assert.ok(topSteel >= topStone, `${id}: the brightest texel on the wall is stone (${topStone.toFixed(0)}) and not steel (${topSteel.toFixed(0)})`);
    // A glint the player can actually resolve. One texel per point is 14 on the tile, and a wall
    // down a corridor is a dozen screen pixels wide.
    assert.ok(bright >= 28, `${id}: only ${bright} texels of the wall are at the steel ramp's brightest step — the points do not glint`);
  }
});

/**
 * ## A spike is one solid, not a light stripe beside a dark one
 *
 * The splay fixed the rack and the brightening fixed the recess, and what was left still read as a
 * claw — a pale band with a black mass welded to it, in a chevron. The histogram says why: over
 * every spike on the wall, 38% of the steel was the ramp's outline step (luma 17) and 17% its
 * darkest flank (31), against 45% at 76 and above, and the ramp's own MIDDLE step (51) carried
 * exactly zero texels. There was nothing joining the two halves, so the eye read two shapes.
 *
 * The outline was also darker than anything the shadow pass writes (17 against the cast shadow's
 * 36), which is the other half of it: the metal's edge and the stone's shadow merged into one dark
 * region that the light stripe then sat on.
 *
 * Both halves are gated. A "no missing middle" rule alone is satisfied by a single texel per step,
 * and a "less black" rule alone by a spike drawn in two pale tones.
 */
test('a spike is one tapering solid, with a middle between its lit edge and its shadow', () => {
  const { flat, ramp } = flatWall();
  const steps = [...RAMPS.steel];
  assert.ok(steps.length >= 6, `the steel ramp is only ${steps.length} long`);
  for (const seed of [0xdee9, 1, 77]) {
    const ind = deriveWallFx(flat, seed).spiked.indices;
    const src = flat.indices;
    const counts = steps.map(() => 0);
    let total = 0;
    for (let i = 0; i < ind.length; i++) {
      if (!ramp.has(ind[i]) || ind[i] === src[i]) continue;
      const k = steps.indexOf(ind[i]);
      if (k >= 0) counts[k]++;
      total++;
    }
    assert.ok(total > 600, `only ${total} texels of painted steel on the wall`);
    const share = counts.map((n) => n / total);
    const pct = share.map((v, k) => `[${k}] ${(v * 100).toFixed(0)}%`).join(' ');
    // No missing middle: every step between the outline and the glint carries a real share.
    for (let k = 1; k < steps.length - 1; k++) {
      assert.ok(share[k] >= 0.04, `seed ${seed}: the steel ramp's step ${k} carries ${(share[k] * 100).toFixed(0)}% of the spikes — ${pct}`);
    }
    // And the darkest step is an EDGE, not a mass — measured against the art's own geometry rather
    // than as a percentage. A spike is about 63 texels, so ONE outline column already costs a
    // quarter of it: a flat "under 16%" would have been a rule no outlined shape this size could
    // meet, which is a threshold taken from the number that was wrong rather than from the number
    // that is possible. A line is one texel per row; two lines are two. Outlined on both flanks the
    // wall scored 2.06 texels of the darkest step per spike row; on the shadow flank alone, 1.23.
    let rows = 0;
    for (const b of steelBlobs(ind, src).filter((x) => x.n >= 20)) rows += b.y1 - b.y0 + 1;
    assert.ok(rows > 120, `only ${rows} rows of spike to measure`);
    const perRow = counts[0] / rows;
    assert.ok(perRow <= 1.5, `seed ${seed}: the ramp's darkest step covers ${perRow.toFixed(2)} texels per spike row — that is a mass, not an edge — ${pct}`);
  }
});

/**
 * ## Two spikes that touch are a bar, in the other axis
 *
 * The courses were pulled apart when a long spike's outline row landed on the collar below it and
 * the two merged into a 16x26 steel shape. The same thing happens sideways and nothing was reading
 * it: with the iron fattened, one pair in the bottom course came out as a single 14-texel blob,
 * where the widest a single spike can be drawn is twelve. The aspect gate lets that through,
 * because a merged PAIR is wider than it is tall and so passes "squat" with room to spare.
 *
 * Counted against the art itself: every spike ends in a small cluster of the ramp's top step, so a
 * steel shape carrying two of them is two spikes holding hands. Per shape rather than over the
 * wall, because a total can come out right for the wrong reasons — on one seed two neighbouring
 * POINTS merged while their shafts stayed apart, which made the totals disagree in the other
 * direction and said nothing about either defect. No constant is transcribed from `wallfx.js`, so
 * this survives the field being re-laid.
 */
test('no two spikes on the wall are drawn as one shape', () => {
  const { flat, ramp } = flatWall();
  const glint = RAMPS.steel[RAMPS.steel.length - 1];
  for (const seed of [0xdee9, 1, 77, 4242]) {
    const ind = deriveWallFx(flat, seed).spiked.indices;
    const src = flat.indices;
    const blobs = steelBlobs(ind, src).filter((b) => b.n >= 20);
    assert.ok(blobs.length >= 8, `seed ${seed}: only ${blobs.length} spike-sized shapes on the wall`);
    // A point is drawn as about three texels of the ramp's top step. Two of them inside one shape
    // is two spikes.
    for (const b of blobs) {
      let points = 0;
      for (let y = b.y0; y <= b.y1; y++) {
        for (let x = b.x0; x <= b.x1; x++) {
          const i = (y << 6) | x;
          if (ind[i] === glint && src[i] !== glint) points++;
        }
      }
      assert.ok(
        points <= 4,
        `seed ${seed}: one ${b.x1 - b.x0 + 1}x${b.y1 - b.y0 + 1} steel shape carries ${points} texels of point — that is two spikes drawn as one`,
      );
    }
  }
});
