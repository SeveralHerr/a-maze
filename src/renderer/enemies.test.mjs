// @ts-check
/**
 * @file New Descent's art (ARCHITECTURE.md §4.11).
 *
 * Sprites cannot be asserted on beauty, so this asserts the things that made them *wrong* while
 * they were being drawn, each of which produced a plausible-looking frame and a broken one on
 * screen: art that runs off the edge of its card, a creature that fills a fifth of the sprite it is
 * given, a frame index the renderer and the painter disagree about, and a palette index nothing in
 * the game can draw.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CREATURE_KINDS,
  ENEMY_ART,
  ENEMY_FRAMES,
  ENEMY_FRAME_COUNT,
  ENEMY_POSE,
  ENEMY_POSE_COUNT,
  ENEMY_VIEWS,
  SHADOW_INDEX,
  SWORD_FRAMES,
  SWORD_SMEAR_FRAMES,
  createCombatTextures,
  enemyFrameIndex,
} from './enemies.js';
import { CREATURES } from './enemies.js';
import { C, PALETTE_GLOW, PALETTE_RGB, PALETTE_SIZE, RAMPS } from './palette.js';
import { paintEyes } from './creature-kit.js';
import { CM_STRIDE, LEVELS, WARM_SHIFT, WARM_STEPS, buildColormap } from './colormap.js';
import { modelSwordTip } from './sword.js';
import { SIZE, createTextures } from './textures.js';
import { FLAME_ART } from './enemies.js';

/** Painted once: it is ~100 ms, and every test below reads the same set. */
const SET = createCombatTextures();

/**
 * The bounding box of a frame's non-transparent texels, or null when it is empty.
 * @param {any} tex
 * @param {boolean} [bodyOnly] ignore the ground shadow, which is allowed to run off the card
 */
function bbox(tex, bodyOnly) {
  let x0 = SIZE;
  let y0 = SIZE;
  let x1 = -1;
  let y1 = -1;
  let n = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const idx = tex.indices[(y << 6) | x];
      if (idx === 0) continue;
      if (bodyOnly === true && idx === SHADOW_INDEX) continue;
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return n === 0 ? null : { n, x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/**
 * The kinds, READ FROM THE EXPORT. This was `['crawler', 'wraith']` — a transcribed pair written
 * when there were two — and every test below that loops over it had silently stopped covering half
 * the game: the Gorger and the Pilferer were never checked for off-palette texels, for running off
 * their cards, for animating, or for turning. Deriving it from `CREATURE_KINDS` put four kinds
 * through six gates that had been testing two.
 */
const KINDS = CREATURE_KINDS;

// ─── Frame indexing ──────────────────────────────────────────────────────────────────────────

test('enemyFrameIndex is total, in range, and one-to-one over the gait grid', () => {
  const seen = new Set();
  for (let v = 0; v < ENEMY_VIEWS; v++) {
    for (let g = 0; g < ENEMY_FRAMES; g++) {
      const i = enemyFrameIndex(v, -1, g);
      assert.ok(i >= 0 && i < ENEMY_FRAME_COUNT, `(${v},${g}) in range`);
      assert.equal(seen.has(i), false, `(${v},${g}) is its own slot`);
      seen.add(i);
    }
  }
  assert.equal(seen.size, ENEMY_VIEWS * ENEMY_FRAMES);
  // Poses sit past the grid and ignore the view (they are painted front-on).
  for (const pose of Object.values(ENEMY_POSE)) {
    const i = enemyFrameIndex(0, pose);
    assert.ok(i >= ENEMY_VIEWS * ENEMY_FRAMES && i < ENEMY_FRAME_COUNT);
    assert.equal(enemyFrameIndex(4, pose), i, 'a pose is the same frame from every view');
  }
  assert.equal(ENEMY_FRAME_COUNT, ENEMY_VIEWS * ENEMY_FRAMES + ENEMY_POSE_COUNT);
});

test('enemyFrameIndex never indexes off the array, whatever it is handed', () => {
  for (const [v, p, g] of [[-99, -1, -99], [999, -1, 999], [0, 99, 0], [NaN, -1, NaN], [1.7, -1, 2.9]]) {
    const i = enemyFrameIndex(v, p, g);
    assert.ok(Number.isInteger(i) && i >= 0 && i < ENEMY_FRAME_COUNT, `(${v},${p},${g}) → ${i}`);
  }
});

// ─── The creatures ───────────────────────────────────────────────────────────────────────────

test('every creature frame is painted, on palette, and inside its card', () => {
  for (const kind of KINDS) {
    const frames = SET[kind];
    assert.equal(frames.length, ENEMY_FRAME_COUNT, `${kind}: every frame`);
    frames.forEach((tex, i) => {
      assert.equal(tex.w, SIZE);
      assert.equal(tex.h, SIZE);
      const box = bbox(tex, true);
      assert.ok(box !== null, `${kind} frame ${i} drew nothing`);
      // Every texel is a real palette index — index 0 is the transparency key, never a colour.
      for (let k = 0; k < tex.indices.length; k++) {
        assert.ok(tex.indices[k] < PALETTE_SIZE, `${kind} frame ${i} has an off-palette index`);
      }
      // The BODY must not touch any edge: a creature whose head or flank is cut off by its own
      // sprite is the bug this catches, and it looks entirely fine in the painter. The shadow it
      // casts is excluded (`bodyOnly`) — a clipped shadow is just a shadow.
      assert.ok(box.y0 > 0, `${kind} frame ${i} is cut off at the top (y0 ${box.y0})`);
      assert.ok(box.x0 > 0, `${kind} frame ${i} is cut off on the left`);
      assert.ok(box.x1 < SIZE - 1, `${kind} frame ${i} is cut off on the right`);
    });
  }
});

test('a creature FILLS its card — the sprite is its resolution', () => {
  // The first pass of the crawler used 18 of 64 rows, so three quarters of every frame was empty
  // air and what reached the screen was 18 texels of detail magnified over a monster.
  //
  // Measured on the LONG axis, not on both: the card is square and these creatures are not. A
  // crawler is twice as wide as it is tall, so demanding 40 % of the card in both directions would
  // demand a crawler that does not fit in it — which is how the first fix of this drove the sprite
  // back down again. The property that matters is that the art is not floating in empty space.
  for (const kind of KINDS) {
    const box = bbox(SET[kind][enemyFrameIndex(0, -1, 0)], true);
    assert.ok(box !== null);
    const long = Math.max(box.w, box.h);
    assert.ok(long >= SIZE * 0.6, `${kind} spans only ${long}/${SIZE} on its long axis`);
    assert.ok(box.w * box.h >= SIZE * SIZE * 0.2, `${kind} covers too little of its card`);
  }
});

test('the two creatures are told apart by silhouette, not only by colour', () => {
  // §4.11: at 240p under a guttering torch, shape is the distinction a player can actually read.
  const crawler = bbox(SET.crawler[enemyFrameIndex(0, -1, 0)], true);
  const wraith = bbox(SET.wraith[enemyFrameIndex(0, -1, 0)], true);
  assert.ok(crawler !== null && wraith !== null);
  assert.ok(crawler.w / crawler.h > 1.4, `the crawler is wide and low (${crawler.w}×${crawler.h})`);
  assert.ok(wraith.h / wraith.w > 1.1, `the wraith is a tall column (${wraith.w}×${wraith.h})`);
});

test('the gait animates: no two frames of a view are the same picture', () => {
  for (const kind of KINDS) {
    for (let v = 0; v < ENEMY_VIEWS; v++) {
      for (let g = 1; g < ENEMY_FRAMES; g++) {
        const a = SET[kind][enemyFrameIndex(v, -1, 0)].indices;
        const b = SET[kind][enemyFrameIndex(v, -1, g)].indices;
        let diff = 0;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
        assert.ok(diff > 20, `${kind} view ${v} frame ${g} differs from frame 0 by only ${diff} texels`);
      }
    }
  }
});

test('the views actually turn: facing away is a different picture from facing you', () => {
  for (const kind of KINDS) {
    const front = SET[kind][enemyFrameIndex(0, -1, 0)].indices;
    const back = SET[kind][enemyFrameIndex(ENEMY_VIEWS >> 1, -1, 0)].indices;
    let diff = 0;
    for (let i = 0; i < front.length; i++) if (front[i] !== back[i]) diff++;
    assert.ok(diff > 150, `${kind}: front and back differ by only ${diff} texels`);
  }
});

test('the billboard stands ON the floor: the art’s floor row is inside its own card', () => {
  for (const kind of KINDS) {
    const art = ENEMY_ART[kind];
    assert.ok(art.scale > 0 && art.scale < 3, `${kind} scale ${art.scale}`);
    assert.ok(art.floorRow > SIZE / 2 && art.floorRow < SIZE, `${kind} floorRow ${art.floorRow}`);
    // The vertical offset the raycaster derives from this pair (the map scroll's formula, §4.5)
    // must keep the sprite's centre near eye height rather than underground or in the ceiling.
    const vOff = 0.5 - (art.scale * (art.floorRow + 1 - SIZE / 2)) / SIZE;
    assert.ok(Math.abs(vOff) < 0.6, `${kind} vOff ${vOff.toFixed(3)} is off the wall`);
  }
});

test('nothing alive is taller than the corridor it walks down', () => {
  // The wraith was, at first: 1.16 tiles, so its hood was cut off by the top of the view at exactly
  // the range it is fought — the one part of the creature a player needs to see. This used to test
  // the wraith ALONE, which left the promise unguarded for the creature §4.13 built to fill the
  // corridor; it reads the kinds from the export instead, so the next one is covered on the day it
  // is added. The ceiling is why `GORGER.scale` cannot be raised: at the 1.35 a reviewer asked for,
  // the Gorger stands 1.18 tiles up a 1.00-tile passage.
  assert.ok(CREATURE_KINDS.length >= 4, `every kind was enumerated (${CREATURE_KINDS.length})`);
  const rows = [];
  let tallest = 0;
  for (const kind of CREATURE_KINDS) {
    const box = bbox(SET[kind][enemyFrameIndex(0, -1, 0)], true);
    assert.ok(box !== null, `${kind} has a standing frame`);
    const tiles = (box.h / SIZE) * ENEMY_ART[kind].scale;
    rows.push(`${kind} ${tiles.toFixed(3)}`);
    if (tiles > tallest) tallest = tiles;
    assert.ok(tiles < 1, `a ${kind} stands ${tiles.toFixed(3)} tiles tall, and the corridor is 1 (${rows.join(' | ')})`);
  }
  // …and the measurement is of a creature, not of an empty card: SOMETHING down here still has to
  // reach the ceiling, or this gate would pass on four blank sprites.
  assert.ok(tallest > 0.9, `nothing comes near the ceiling (tallest ${tallest.toFixed(3)}) — ${rows.join(' | ')}`);
});

test('the Gorger dwarfs what it hunts: the biggest silhouette in the game', () => {
  // §4.13 says it "very nearly fills the corridor" and hunts the others. HEIGHT cannot say that —
  // the ceiling caps every kind at 1 tile and the wraith is already at 0.952, so the Gorger can
  // only ever be a few per cent taller, which is the finding this replaces. AREA can: measured
  // front-on, in world tiles squared, the Gorger covers 1.7× the wraith and 1.26× the crawler.
  assert.ok(CREATURE_KINDS.length >= 4, `every kind was enumerated (${CREATURE_KINDS.length})`);
  /** @param {string} kind front-on silhouette area, tiles² */
  const area = (kind) => {
    const tex = SET[kind][enemyFrameIndex(0, -1, 0)];
    let n = 0;
    for (let i = 0; i < tex.indices.length; i++) {
      const ix = tex.indices[i];
      if (ix !== 0 && ix !== SHADOW_INDEX) n++;
    }
    return (n / (SIZE * SIZE)) * ENEMY_ART[kind].scale * ENEMY_ART[kind].scale;
  };
  const mine = area('gorger');
  const rows = CREATURE_KINDS.map((k) => `${k} ${area(k).toFixed(4)}`);
  for (const kind of CREATURE_KINDS) {
    if (kind === 'gorger') continue;
    assert.ok(mine >= area(kind) * 1.15, `the Gorger covers ${(mine / area(kind)).toFixed(2)}× the ${kind} — it is supposed to dwarf it (${rows.join(' | ')})`);
  }
});

/**
 * Every palette index a kind's living frames actually paint, and how many texels each covers.
 * The ground shadow is excluded — it is the floor, not the creature.
 * @param {string} kind
 * @returns {Float64Array} index → texels
 */
function paintedIndices(kind) {
  const counts = new Float64Array(256);
  for (let v = 0; v < ENEMY_VIEWS; v++) {
    for (let g = 0; g < ENEMY_FRAMES; g++) {
      const tex = SET[kind][enemyFrameIndex(v, -1, g)];
      for (let i = 0; i < tex.indices.length; i++) {
        const ix = tex.indices[i];
        if (ix === 0 || ix === SHADOW_INDEX) continue;
        counts[ix]++;
      }
    }
  }
  return counts;
}

/** Hue in degrees, saturation 0..1 and value 0..255 of a packed BGRA colormap word. */
function hsv(word) {
  const r = word & 255;
  const g = (word >>> 8) & 255;
  const b = (word >>> 16) & 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  let h = 0;
  if (d > 0) {
    if (mx === r) h = 60 * (((g - b) / d) % 6);
    else if (mx === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return { h, s: mx > 0 ? d / mx : 0, v: mx };
}

test('a creature is the colour it was authored, AFTER the colormap has had it', () => {
  // The single most player-visible defect this module has shipped: the Gorger's hide is authored
  // purple (hues 257/284/305/325) and it reached the screen BRIGHT PINK, because `warm: true` reads
  // the colormap's top sconce-tint step where blue is multiplied by 0.45 under a gamma of 1.45.
  // Zero of 53 823 lit pixels in its on-screen bounding box landed in the purple band.
  //
  // So this gate shades the creature's OWN painted texels through the REAL `buildColormap`, at the
  // tint step its OWN `warm` flag selects — not through a copy of the arithmetic, and not at a step
  // it never reaches. Flip `GORGER.warm` back to true and it goes red at 0.0 %, which is how it was
  // checked. Both promises are asserted: the Gorger reads purple, and nothing else does, because
  // "purple-brown is the one temperature nothing else in the dungeon wears" (palette.js) is only
  // worth anything if it identifies exactly one creature.
  assert.ok(CREATURE_KINDS.length >= 4, `every kind was enumerated (${CREATURE_KINDS.length})`);
  const cm = new Uint32Array(WARM_STEPS * LEVELS * CM_STRIDE);
  buildColormap(cm);
  const rows = [];
  /** @type {Record<string, number>} */
  const share = {};
  for (const kind of CREATURE_KINDS) {
    const counts = paintedIndices(kind);
    const warm = ENEMY_ART[kind].warm ? WARM_STEPS - 1 : 0;
    let lit = 0;
    let purple = 0;
    // Five shade levels across the range a creature is actually lit at, so the answer is not one
    // brightness's accident: the untinted gammas rotate hue with level by as much as 60°.
    for (const level of [28, 36, 44, 52, 60]) {
      for (let ix = 1; ix < 256; ix++) {
        if (counts[ix] === 0) continue;
        const c = hsv(cm[(warm << WARM_SHIFT) | (level << 8) | ix]);
        // Too dark or too grey to carry a hue at all: counting those would let a black creature
        // pass or fail on rounding noise.
        if (c.v < 55 || c.s < 0.25) continue;
        lit += counts[ix];
        if (c.h >= 250 && c.h <= 330) purple += counts[ix];
      }
    }
    assert.ok(lit > 0, `${kind} has no lit texels to measure`);
    share[kind] = purple / lit;
    rows.push(`${kind} ${(share[kind] * 100).toFixed(1)}%`);
  }
  assert.ok(share.gorger >= 0.5, `the Gorger's hide is ${(share.gorger * 100).toFixed(1)}% purple on screen (${rows.join(' | ')})`);
  for (const kind of CREATURE_KINDS) {
    if (kind === 'gorger') continue;
    assert.ok(share[kind] <= 0.2, `the ${kind} is ${(share[kind] * 100).toFixed(1)}% purple, and purple is the Gorger's (${rows.join(' | ')})`);
  }
});

test('every creature resolves EYES-FIRST, at the distance it is seen from', () => {
  // `palette.js` states the promise in as many words: the eye colours exist so a creature "resolves
  // eyes-first instead of arriving fully painted". It was dead content for three of the four kinds.
  // The crawler's bloom was `fireEmber` and the wraith's `arcCyan`, neither of which carries the
  // `PALETTE_GLOW` flag, so the colormap fogged them away with the body; and on top of that
  // `rimLight` was overwriting the wraith's eye texels outright. Measured before: 2 glow texels on
  // the card for the crawler and the wraith, 6 for the Gorger, and ZERO surviving any downsample.
  //
  // Two assertions, because they catch different failures. The count on the card catches a bloom
  // painted in a colour that is not self-lit (it simply is not there any more). The count after a
  // box downsample to 30 px — about what a creature across a room occupies — catches an eye that is
  // self-lit but too small to be sampled: a single texel is 0.22 of an output pixel at that scale,
  // which is why six single-texel Gorger eyes came to nothing. The bound is a FLOOR of two, "both
  // eyes still read", not an equality, and the kinds come from the export.
  assert.ok(CREATURE_KINDS.length >= 4, `every kind was enumerated (${CREATURE_KINDS.length})`);
  /** Output cells at least half covered by glow texels, box-filtering the card down to n×n. */
  const surviving = (/** @type {any} */ tex, /** @type {number} */ n) => {
    const cov = new Float64Array(n * n);
    const k = n / SIZE;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        if (PALETTE_GLOW[tex.indices[(y << 6) | x]] !== 1) continue;
        const x0 = x * k;
        const x1 = (x + 1) * k;
        const y0 = y * k;
        const y1 = (y + 1) * k;
        for (let oy = Math.floor(y0); oy < Math.min(n, Math.ceil(y1)); oy++) {
          for (let ox = Math.floor(x0); ox < Math.min(n, Math.ceil(x1)); ox++) {
            cov[oy * n + ox] += (Math.min(x1, ox + 1) - Math.max(x0, ox)) * (Math.min(y1, oy + 1) - Math.max(y0, oy));
          }
        }
      }
    }
    let hit = 0;
    for (let i = 0; i < cov.length; i++) if (cov[i] >= 0.5) hit++;
    return hit;
  };
  const rows = [];
  for (const kind of CREATURE_KINDS) {
    const tex = SET[kind][enemyFrameIndex(0, -1, 0)];
    let onCard = 0;
    for (let i = 0; i < tex.indices.length; i++) if (PALETTE_GLOW[tex.indices[i]] === 1) onCard++;
    const far = surviving(tex, 30);
    rows.push(`${kind} ${onCard}→${far}`);
    assert.ok(onCard >= 8, `${kind} paints only ${onCard} self-lit texels (${rows.join(' | ')})`);
    assert.ok(far >= 2, `${kind} keeps ${far} glow pixels at 30 px — both eyes have to survive (${rows.join(' | ')})`);
  }
});

test('paintEyes refuses a bloom that is not self-lit', () => {
  // The gate above is measured off the finished art; this is the same promise at the seam, so the
  // NEXT creature cannot repeat the mistake quietly. Made red on purpose: reverting the wraith's
  // halo to `arcCyan` throws here before a frame is painted.
  // A buffer that is entirely 'creature', so the guard is the only thing that can stop a write.
  const buf = new Uint8Array(SIZE * SIZE).fill(C.hideMid);
  assert.throws(() => paintEyes(buf, 32, 32, 4, C.eyeEmber, C.fireEmber, 1), /PALETTE_GLOW/);
  assert.throws(() => paintEyes(buf, 32, 32, 4, C.fireEmber, C.eyeEmber, 1), /PALETTE_GLOW/);
  assert.doesNotThrow(() => paintEyes(buf, 32, 32, 4, C.eyeEmber, C.eyeEmber, 1));
});

test('every creature WALKS and TURNS, against the bound it declares itself', () => {
  // Two silhouette promises, each read off the kind's own descriptor rather than off a list here:
  // a table beside the tests is a copy that drifts, and `CreatureDef` is where the art's author is
  // already looking. See `gaitMax` / `viewMax` there for why the bounds differ per kind.
  //
  // Both are red for the art this replaced: the Gorger measured 0.949 at its worst view against a
  // declared 0.86, and 0.817 front-vs-back against a declared 0.81.
  assert.ok(CREATURE_KINDS.length >= 4, `every kind was enumerated (${CREATURE_KINDS.length})`);
  /** Body mask of one frame, shadow excluded. */
  const mask = (/** @type {any} */ tex) => {
    const m = new Uint8Array(SIZE * SIZE);
    for (let i = 0; i < m.length; i++) {
      const ix = tex.indices[i];
      m[i] = ix !== 0 && ix !== SHADOW_INDEX ? 1 : 0;
    }
    return m;
  };
  const iou = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) => {
    let inter = 0;
    let uni = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] | b[i]) uni++;
      if (a[i] & b[i]) inter++;
    }
    return uni === 0 ? 1 : inter / uni;
  };
  const rows = [];
  for (const kind of CREATURE_KINDS) {
    const def = CREATURES[kind];
    // Nobody opts out by declaring 1: a bound above 0.95 is not a promise about anything.
    assert.ok(def.gaitMax > 0 && def.gaitMax <= 0.95, `${kind} declares gaitMax ${def.gaitMax}`);
    assert.ok(def.viewMax > 0 && def.viewMax <= 0.95, `${kind} declares viewMax ${def.viewMax}`);
    // Averaged over EVERY view, not over the one a reviewer happened to photograph: the Gorger's
    // front view measured 0.944 while its three-quarter views were 0.891, and a bound set on either
    // alone is a bound on a camera angle rather than on the walk.
    let sum = 0;
    for (let v = 0; v < ENEMY_VIEWS; v++) {
      for (let g = 0; g < ENEMY_FRAMES; g++) {
        sum += iou(mask(SET[kind][enemyFrameIndex(v, -1, g)]), mask(SET[kind][enemyFrameIndex(v, -1, (g + 1) % ENEMY_FRAMES)]));
      }
    }
    const walk = sum / (ENEMY_VIEWS * ENEMY_FRAMES);
    const view = iou(mask(SET[kind][enemyFrameIndex(0, -1, 0)]), mask(SET[kind][enemyFrameIndex(ENEMY_VIEWS >> 1, -1, 0)]));
    rows.push(`${kind} gait ${walk.toFixed(3)}/${def.gaitMax} view ${view.toFixed(3)}/${def.viewMax}`);
    assert.ok(walk <= def.gaitMax, `${kind} slides: consecutive gait frames share ${walk.toFixed(3)} of their silhouette (${rows.join(' | ')})`);
    assert.ok(view <= def.viewMax, `${kind} looks the same coming and going (${view.toFixed(3)}) — the player cannot tell which way it faces (${rows.join(' | ')})`);
  }
});

// ─── The sword ───────────────────────────────────────────────────────────────────────────────

test('every sword pose keeps its point and its edge on the card', () => {
  assert.equal(SET.sword.length, SWORD_FRAMES);
  SET.sword.forEach((tex, i) => {
    const box = bbox(tex);
    assert.ok(box !== null, `sword frame ${i} drew nothing`);
    // Left and top must be clear: that is where the BLADE goes, and a blade with no point reads as
    // a broken stick. The right and bottom are meant to run off — that is the hand.
    assert.ok(box.x0 > 0, `sword frame ${i} clips the point off on the left`);
    assert.ok(box.y0 > 0, `sword frame ${i} clips the point off at the top`);
    assert.ok(box.n > 120, `sword frame ${i} has almost nothing in it (${box.n} texels)`);
    for (let k = 0; k < tex.indices.length; k++) {
      assert.ok(tex.indices[k] < PALETTE_SIZE, `sword frame ${i} has an off-palette index`);
    }
  });
});

test('a body is SMALLER than the thing that was alive — every kind, not just most', () => {
  // The kinds are read from the export, never transcribed: the whole risk here is the kind nobody
  // re-measured after changing its mesh, and a hand-written list is exactly how that one gets missed.
  assert.ok(CREATURE_KINDS.length >= 4, `every creature kind was enumerated (${CREATURE_KINDS.length})`);
  const rows = [];
  for (const kind of CREATURE_KINDS) {
    const standing = bbox(SET[kind][enemyFrameIndex(0, -1, 0)], true);
    assert.ok(standing !== null, `${kind} has a standing frame`);
    for (const pose of ['DIE_A', 'DIE_B']) {
      const body = bbox(SET[kind][enemyFrameIndex(0, ENEMY_POSE[pose])], true);
      assert.ok(body !== null, `${kind} has a ${pose} frame`);
      const h = body.h / standing.h;
      const a = body.n / standing.n;
      rows.push(`${kind} ${pose} h${(h * 100) | 0}% a${(a * 100) | 0}%`);
      // Measured BODY ONLY. A first pass at this measurement included the cast shadow, which lies
      // on the floor and is not the creature, and reported the crawler at 137% when the truth was
      // 129% — a number that is wrong in the direction of your argument is the dangerous kind.
      assert.ok(h <= 1.1, `${kind}'s ${pose} stands ${(h * 100) | 0}% of its living height: a corpse is not taller than the creature (${rows.join(' | ')})`);
      assert.ok(a <= 1.0, `${kind}'s ${pose} covers ${(a * 100) | 0}% of its living area: a corpse does not grow`);
    }
  }
  // …and the LAST pose — the one that lies there for the rest of the floor — is a low thing on the
  // ground for every kind. The crawler shipped at 129% here, alone above 100%, and on screen the
  // remains read as a swollen orange mound rather than as a dead crawler.
  for (const kind of CREATURE_KINDS) {
    const standing = bbox(SET[kind][enemyFrameIndex(0, -1, 0)], true);
    const body = bbox(SET[kind][enemyFrameIndex(0, ENEMY_POSE.DIE_B)], true);
    assert.ok(body.h / standing.h <= 0.85, `${kind} lies at ${((body.h / standing.h) * 100) | 0}% of its living height (${rows.join(' | ')})`);
  }
});

test('the sword reads as a sword: mostly blade, and it moves through the swing', () => {
  const rest = bbox(SET.sword[0]);
  assert.ok(rest !== null);
  assert.ok(rest.h > rest.w, `the rest pose is longer than it is wide (${rest.w}×${rest.h})`);
  // NO sprite carries a baked motion smear any more — it is stroked in screen space between the
  // tips of the poses the cut passes through (`SWORD_TIPS`, and `raycaster.test.mjs` covers the
  // drawing). Three baked versions read as an object rather than as motion; this asserts the
  // fourth attempt did not quietly come back.
  const stippled = SET.sword.map((t) => (t.stipple === null ? 0 : t.stipple.reduce((a, b) => a + b, 0)));
  assert.deepEqual(stippled, stippled.map(() => 0), `no pose bakes a smear (${stippled.join(',')})`);
  // The tip path the renderer strokes has to be a real path: the cut's frames must actually move.
  for (const i of SWORD_SMEAR_FRAMES) {
    const a = SET.tips[i - 1];
    const b = SET.tips[i];
    assert.ok(Math.hypot(b.x - a.x, b.y - a.y) > 4, `the tip travels between poses ${i - 1} and ${i}`);
  }
  // …and every point on it has to be ON THE CARD. Solved from the pose's geometry instead of
  // measured off the painted frame, three of the cut's tips landed at x −6 to −12 — off the left
  // edge of a 64-texel card, describing a blade the art has clipped and never drew. The renderer
  // strokes the smear along this path, so those were 48-pixel errors on screen, and they are what
  // made the trail read as a white cloud floating beside the sword.
  for (let i = 0; i < SWORD_FRAMES; i++) {
    const t = SET.tips[i];
    assert.ok(t.x >= 0 && t.x < 64 && t.y >= 0 && t.y < 64, `pose ${i}'s tip is off the card at (${t.x}, ${t.y})`);
    assert.notEqual(SET.sword[i].indices[(t.y << 6) | t.x], 0, `pose ${i}'s tip is on a texel the art did not draw`);
  }
  // …and the art has to have DRAWN that point. The assertion above is vacuous on its own: a tip
  // measured off the frame is on a drawn texel by construction, whatever the pose intended. What it
  // cannot see is the blade the CARD clipped — and four of the fourteen poses were clipped, three
  // of them the heart of the swing. The model puts the point of 7, 8 and 9 (connect, follow-through
  // and first recover) at x −5.9, −11.9 and −6.9 on a 64-texel card; the art ended at x 8, 4 and 7,
  // so between 9 and 16 texels of blade — about 126 screen pixels at the card's shipped scale —
  // simply were not there on the frames the player is actually reading. Travel across the view is
  // the CARD's job (`WEAPON_SWEEP` slides it), not the pose's: a 54-texel blade on a 64-texel card
  // has five texels of room to move and no more.
  for (let i = 0; i < SWORD_FRAMES; i++) {
    const want = modelSwordTip(i);
    const got = SET.tips[i];
    assert.ok(
      want.x >= 2 && want.x <= SIZE - 3 && want.y >= 2 && want.y <= SIZE - 3,
      `pose ${i} puts its point at (${want.x.toFixed(1)}, ${want.y.toFixed(1)}): the card clips the blade there`,
    );
    assert.ok(
      Math.hypot(want.x - got.x, want.y - got.y) <= 3,
      `pose ${i} was drawn ending at (${got.x}, ${got.y}) but the pose asks for (${want.x.toFixed(1)}, ${want.y.toFixed(1)})`,
    );
  }

  // The cut must be the BRIGHTEST part of the swing, not the dimmest. A blade turning through a
  // torch's light flashes as it comes round; this one went dark exactly when it was moving fastest
  // — mean luma 60/63/63/64 over the four cut frames against 69/68/71/75 winding up and 68 at rest,
  // and the share of texels from the bright half of the steel ramp fell from 15% at the wind peak
  // to 6% at the frame it crosses the view. The frames the player has least time to read were the
  // hardest to see.
  const lum = (/** @type {number} */ v) => PALETTE_RGB[v * 3] * 0.3 + PALETTE_RGB[v * 3 + 1] * 0.59 + PALETTE_RGB[v * 3 + 2] * 0.11;
  const brightSteel = new Set([...RAMPS.steel].slice(Math.ceil(RAMPS.steel.length / 2)));
  const litness = (/** @type {number} */ i) => {
    const ix = SET.sword[i].indices;
    let n = 0;
    let l = 0;
    let b = 0;
    for (const v of ix) {
      if (!v) continue;
      n++;
      l += lum(v);
      if (brightSteel.has(v)) b++;
    }
    return { mean: l / n, bright: b / n, n };
  };
  const restLit = litness(0);
  const cut = SWORD_SMEAR_FRAMES.map(litness);
  const cutMean = cut.reduce((a, c) => a + c.mean, 0) / cut.length;
  assert.ok(cutMean > restLit.mean, `the cut averages dimmer than the sword at rest (${cutMean.toFixed(1)} against ${restLit.mean.toFixed(1)})`);
  // …and no single frame of it falls back to rest brightness. The average alone would let one dark
  // frame hide behind three bright ones, and one dark frame at 30 ms is exactly what the eye reads
  // as the blade blinking out. The 3% is for the first cut frame, which is still almost at the rest
  // angle and equals it to within rounding.
  for (let k = 0; k < cut.length; k++) {
    assert.ok(
      cut[k].mean >= restLit.mean * 0.97,
      `cut frame ${SWORD_SMEAR_FRAMES[k]} is dimmer than the sword at rest (${cut[k].mean.toFixed(1)} against ${restLit.mean.toFixed(1)})`,
    );
  }
  // The blade also has to keep its LENGTH through the cut. It is drawn from the guard to the point,
  // measured on the card, and it used to run 46 texels at the wind peak and 28 at the frame that
  // connects — a sword that retracts 39% as it lands.
  const guard = new Set([...RAMPS.gold]);
  const bladeLen = (/** @type {number} */ i) => {
    const ix = SET.sword[i].indices;
    let gx = 0;
    let gy = 0;
    let gn = 0;
    for (let k = 0; k < ix.length; k++) {
      if (!guard.has(ix[k])) continue;
      gx += k & 63;
      gy += k >> 6;
      gn++;
    }
    assert.ok(gn > 0, `pose ${i} has no crossguard on it`);
    const t = SET.tips[i];
    return Math.hypot(t.x - gx / gn, t.y - gy / gn);
  };
  const restLen = bladeLen(0);
  for (let i = 0; i < SWORD_FRAMES; i++) {
    assert.ok(
      bladeLen(i) >= restLen * 0.9,
      `pose ${i} draws only ${bladeLen(i).toFixed(1)} texels of blade against ${restLen.toFixed(1)} at rest: the sword retracts`,
    );
  }

  // And every pose is a different picture — eight frames of the same sword is not an animation.
  for (let i = 1; i < SWORD_FRAMES; i++) {
    const a = SET.sword[0].indices;
    const b = SET.sword[i].indices;
    let diff = 0;
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) diff++;
    assert.ok(diff > 60, `sword frame ${i} is barely different from rest (${diff} texels)`);
  }
});

// ─── Pinned art ──────────────────────────────────────────────────────────────────────────────

/**
 * FNV-1a over a frame's indices and its stipple mask.
 * @param {any} tex
 */
function frameHash(tex) {
  let h = 0x811c9dc5;
  for (const a of [tex.indices, tex.stipple || []]) {
    for (let i = 0; i < a.length; i++) {
      h ^= a[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}

/**
 * One hash over a creature's LIVING frames: the whole gait grid plus WIND, STRIKE and STAGGER.
 * The two death frames are excluded on purpose — the Deep wave (§4.13) repaints them so a corpse
 * that now lies there for a whole floor reads as a body, and that is an art change, not a refactor.
 * @param {any[]} frames
 */
function livingHash(frames) {
  let all = 0x811c9dc5;
  const n = ENEMY_VIEWS * ENEMY_FRAMES + 3;
  for (let i = 0; i < n; i++) all = Math.imul(all ^ frameHash(frames[i]), 0x01000193) >>> 0;
  return all >>> 0;
}

test('the crawler, the wraith and the sword are byte-identical to the art pinned before the kind tables', () => {
  // Pinned BEFORE `paintCreature` was refactored from `crawler ? a : b` into kind-keyed descriptor
  // tables (§4.13), so the refactor is provably a refactor. Repainting either creature on purpose
  // means re-pinning these on purpose.
  //
  // RE-PINNED ONCE, for the eye fix (`paintEyes` now requires a `PALETTE_GLOW` bloom, and
  // `rimLight` no longer paints over one). Not re-pinned on faith: the two frame sets were painted
  // before and after the change and diffed index by index, and the whole difference is
  //   crawler  fireEmber  -> eyeEmber  8 texels
  //   wraith   shroudPale -> eyeCold   8 texels
  // — four bloom texels per eye and nothing else on either creature. A hash that moved by more than
  // its stated cause is a regression wearing a re-pin; check what moved before changing a number here.
  assert.equal(frameHash(SET.crawler[enemyFrameIndex(0, -1, 0)]).toString(16), 'dc31244e', 'crawler, front');
  assert.equal(frameHash(SET.crawler[enemyFrameIndex(1, -1, 2)]).toString(16), '16d3eb89', 'crawler, diagonal');
  assert.equal(frameHash(SET.wraith[enemyFrameIndex(0, -1, 0)]).toString(16), 'd122001', 'wraith, front');
  assert.equal(frameHash(SET.wraith[enemyFrameIndex(1, -1, 2)]).toString(16), '771db53d', 'wraith, diagonal');
  assert.equal(livingHash(SET.crawler).toString(16), '3af5beb4', 'crawler, every living frame');
  assert.equal(livingHash(SET.wraith).toString(16), 'eec72259', 'wraith, every living frame');
  let sw = 0x811c9dc5;
  for (const t of SET.sword) sw = Math.imul(sw ^ frameHash(t), 0x01000193) >>> 0;
  // Re-pinned in the ten-round art pass, on purpose: the cut used to be rendered with a `yaw` that
  // swung the blade's LENGTH out of the screen plane once it had rolled flat (39% of the drawn
  // steel gone at the frame that connects), and the poses that compensated for it put the point
  // off the left edge of the card. The flat is now turned by spinning the blade about its own axis
  // and the cut's `mx` keeps half a blade either side. b05fe796 was the art before that.
  assert.equal((sw >>> 0).toString(16), '4d4213c4', 'sword, every pose');
});

// ─── Determinism ─────────────────────────────────────────────────────────────────────────────

test('the same seed paints byte-identical art', () => {
  const a = createCombatTextures(0x1234);
  const b = createCombatTextures(0x1234);
  for (const kind of KINDS) {
    for (let i = 0; i < ENEMY_FRAME_COUNT; i++) {
      assert.deepEqual(a[kind][i].indices, b[kind][i].indices, `${kind} frame ${i}`);
    }
  }
  for (let i = 0; i < SWORD_FRAMES; i++) assert.deepEqual(a.sword[i].indices, b.sword[i].indices);
});

test('painting the set is affordable on a loading screen', () => {
  const t0 = performance.now();
  createCombatTextures(0x99);
  const ms = performance.now() - t0;
  // It runs once per session, inside `MIN_LOAD_S` (800 ms). Generous, because CI hardware varies —
  // this catches an order-of-magnitude regression (another view, a shadow map on both creatures),
  // not a slow machine.
  assert.ok(ms < 600, `painting took ${ms.toFixed(0)} ms`);
});

/**
 * ## The tool in your hand is not the brightest thing in the dungeon
 *
 * The pickaxe was once the darkest pickup in the game and was brightened for it — correctly. The
 * correction went past the mark and out the other side: measured on the first-person cards, the
 * pick averaged luma 92-97 against the sword's 68-75 and carried 75-83 texels above 200 against
 * the sword's 38-57, so the mining tool out-shone the blade the player fights with.
 *
 * The cause is the same as the reading. 87% of the pick's steel is either the outline (ironShadow,
 * 40%) or the ramp's top two steps (steelGlint 34%, steelPale 13%), with 14% left for everything
 * between — a flat white silhouette with a dark edge, which is why the head reads as bone rather
 * than as forged iron. The sword over the same texels runs 37/26/14/8/8/4/3 across the whole ramp.
 *
 * Both halves are gated, because either alone is satisfiable the wrong way: dimming the head
 * without shaping it just makes a flat grey crescent, and shaping it without dimming it leaves the
 * pick the brightest thing the player holds.
 */
test('the pickaxe is forged iron, not a white crescent, and the sword still outshines it', () => {
  const lum = (/** @type {number} */ v) => PALETTE_RGB[v * 3] * 0.299 + PALETTE_RGB[v * 3 + 1] * 0.587 + PALETTE_RGB[v * 3 + 2] * 0.114;
  const steel = new Set([...RAMPS.steel]);
  // Derived from the ramp: its top two steps, and the steps between the outline and those.
  const ramp = [...RAMPS.steel];
  assert.ok(ramp.length >= 6, `the steel ramp is only ${ramp.length} long`);
  const top = new Set(ramp.slice(-2));
  const mid = new Set(ramp.slice(1, -2));
  assert.ok(mid.size >= 3, `only ${mid.size} mid steps to shape a head with`);
  const shape = (/** @type {any} */ tex) => {
    let n = 0;
    let l = 0;
    let hot = 0;
    let sn = 0;
    let st = 0;
    let sm = 0;
    for (const v of tex.indices) {
      if (!v) continue;
      n++;
      l += lum(v);
      if (lum(v) > 200) hot++;
      if (!steel.has(v)) continue;
      sn++;
      if (top.has(v)) st++;
      else if (mid.has(v)) sm++;
    }
    return { mean: l / n, hot, topShare: st / sn, midShare: sm / sn };
  };
  const sword = SET.sword.map(shape);
  const swordMean = sword.reduce((a, c) => a + c.mean, 0) / sword.length;
  const swordHot = Math.max(...sword.map((c) => c.hot));
  assert.ok(SET.pick && SET.pick.length > 0, 'the pick has first-person frames');
  for (let i = 0; i < SET.pick.length; i++) {
    const p = shape(SET.pick[i]);
    // Counted at the TOP of the range, not averaged over the card. "The brightest thing the player
    // holds" is a claim about near-white texels, and a mean over the whole card is mostly the ash
    // HAFT — which is pale on purpose, and is half the reason the pickup stopped being the darkest
    // thing on the floor. A mean-luma assertion here reads as a claim about the steel and measures
    // the wood; it could only be satisfied by darkening the handle, which is the one part of the
    // tool that had nothing wrong with it. The pick carried 75-83 texels above luma 200 against the
    // sword's 38-57 and now carries 47.
    assert.ok(p.hot <= swordHot, `pick pose ${i} carries ${p.hot} texels above luma 200 against the sword's ${swordHot}: the mining tool outshines the blade`);
    // Shaped, not pinned at the top of the ramp.
    // 30%: the head shipped at 47% and the sword sits at 18%, so this separates a white silhouette
    // from a shaped one without insisting a fresh tool be as dull as a used blade (the pick runs
    // 25-27%).
    assert.ok(p.topShare <= 0.3, `${(p.topShare * 100) | 0}% of pick pose ${i}'s steel is the ramp's top two steps: it is a white silhouette`);
    assert.ok(p.midShare >= 0.3, `only ${(p.midShare * 100) | 0}% of pick pose ${i}'s steel is between the outline and the glint: the head has no middle`);
  }
});

/**
 * ## The haft is a turned shaft, not a flat slab
 *
 * The round above shaped the pick's STEEL and left its wood, and the wood had the identical defect
 * one material down. The haft was brightened when the pickup was the darkest thing on the floor —
 * correctly — but as a flat lift: `albedo 1.35` over `ambient 0.78`. Since
 * `tone = albedo * (amb + (1 - amb) * diff)`, that has a MINIMUM of 1.053 at `diff = 0`, and
 * `rampPick` clamps to 1. Every haft texel resolved to the top of the wood ramp under every light,
 * so the shaft rendered as one flat bar with an outline round it — measured, 100% of the body of
 * all EIGHT swing poses on `woodHilite` alone, 1 of the ramp's 6 body steps, against 7/7 for the
 * head beside it and 7/7 for the sword. `ambient 0.78 -> 0.20` gives 6-7 of 7 back.
 *
 * ### Why this is asserted PER POSE
 *
 * Pooling the eight poses into one histogram counts a set in which every pose is individually flat
 * but the poses land on DIFFERENT steps as well shaded. Pooling does still catch the defect as
 * shipped (one step, 100%) — but swept over albedo 0.7-1.35 x ambient 0.05-0.78, **20 of 64**
 * parameter combinations pass pooled and fail per-pose. So a pooled gate would not have held the
 * FIX down; it would have accepted twenty ways of doing it badly, each of which puts a flat bar in
 * the player's hand on at least one frame. The player sees one pose at a time, so the claim is
 * about a frame and the measurement has to be per frame. The floor (`n >= 40`) is there so a haft
 * that vanished cannot pass by having nothing left to bin.
 */
test('the pickaxe haft is a turned shaft, not a flat slab with an outline round it', () => {
  // Derived from the ramp, never a transcribed list: an extraction that silently matches nothing
  // has to fail rather than pass vacuously.
  const ramp = [...RAMPS.wood];
  assert.ok(ramp.length >= 5, `the wood ramp is only ${ramp.length} long: too short to shade a shaft with`);
  const step = new Map(ramp.map((v, i) => [v, i]));
  assert.ok(SET.pick && SET.pick.length > 0, 'the pick has first-person frames');

  for (let i = 0; i < SET.pick.length; i++) {
    const bins = new Array(ramp.length).fill(0);
    for (const v of SET.pick[i].indices) {
      const k = step.get(v);
      if (k !== undefined) bins[k]++;
    }
    // Step 0 is the darkest, which the renderer's outline pass writes round the whole silhouette.
    // Counting it would let an outline stand in for shading — the very thing being ruled out.
    const body = bins.slice(1);
    const n = body.reduce((a, c) => a + c, 0);
    assert.ok(n >= 40, `pick pose ${i} has only ${n} haft texels off the outline step: there is no haft left to shade`);

    const used = body.filter((b) => b > 0).length;
    const widest = Math.max(...body) / n;
    // 4 of 6, and 60%: the shipped haft was 1 step at 100% and the fix runs 5-6 steps at 21-47%,
    // so this sits well clear of both. It is a claim about "the light draws this shaft", not a pin
    // on the distribution that happens to ship.
    assert.ok(used >= 4, `pick pose ${i}'s haft uses only ${used} of the wood ramp's ${body.length} body steps: it is a flat slab, not a turned shaft`);
    assert.ok(widest <= 0.6, `${(widest * 100) | 0}% of pick pose ${i}'s haft sits on one ramp step: the light is not drawing it`);
  }
});

/**
 * ## The torch you are chasing is not dungeon furniture
 *
 * A stolen torch is the one thing on the floor a player has to go and find, and in the shot of the
 * theft it was out-sized by a sconce bolted to the wall behind it. Measured as ART — the fire
 * texels on each card, scaled by the size that card is drawn at, which is a size in world tiles and
 * owes nothing to where either happened to be standing:
 *
 *   wall sconce   0.375 tiles tall,  85.7 milli-tiles² of fire
 *   stolen torch  0.211 tiles tall,  17.6 milli-tiles²  — 56% of the height, a fifth of the fire
 *
 * A flame smaller than the scenery reads as scenery. Height is what is gated, because height is
 * what a player reads down a corridor; the area follows it.
 *
 * Measured in world units on purpose. The first attempt at this compared the two in a rendered
 * scene by diffing whole frames, and scored the sconce 96334 against the carried flame's 413 —
 * a true measurement of how far the sconce's LIGHT reaches and no measurement at all of how big
 * its fire is.
 */
test('the stolen torch burns as big as a wall sconce, in world tiles', () => {
  const fire = new Set([...RAMPS.fire]);
  /** Height in world tiles of the fire on a card drawn at `scale`, ignoring its stippled halo. */
  const flameHeight = (/** @type {any} */ tex, /** @type {number} */ scale) => {
    let y0 = SIZE;
    let y1 = -1;
    let n = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const i = (y << 6) | x;
        if (!fire.has(tex.indices[i])) continue;
        if (tex.stipple !== null && tex.stipple[i] === 1) continue;
        n++;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    assert.ok(n > 80, `only ${n} fire texels on this card`);
    return ((y1 - y0 + 1) / SIZE) * scale;
  };
  const sconce = flameHeight(createTextures().torch[0], 1);
  const stolen = flameHeight(SET.flame[0], FLAME_ART.scale);
  assert.ok(
    stolen >= sconce * 0.95,
    `the stolen torch burns ${stolen.toFixed(3)} tiles tall against a wall sconce's ${sconce.toFixed(3)}: the thing the player is chasing reads as furniture`,
  );
});
