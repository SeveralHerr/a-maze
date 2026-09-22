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

import { PALETTE_GLOW, PALETTE_SIZE, RAMPS } from './palette.js';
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
