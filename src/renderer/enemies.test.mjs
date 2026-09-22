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
import { PALETTE_SIZE } from './palette.js';
import { SIZE } from './textures.js';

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

const KINDS = /** @type {const} */ (['crawler', 'wraith']);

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

test('a wraith is not taller than the corridor it walks down', () => {
  // It was, at first: 1.16 tiles, so its hood was cut off by the top of the view at exactly the
  // range it is fought — the one part of the creature a player needs to see.
  const art = ENEMY_ART.wraith;
  const box = bbox(SET.wraith[enemyFrameIndex(0, -1, 0)], true);
  assert.ok(box !== null);
  const tiles = (box.h / SIZE) * art.scale;
  assert.ok(tiles < 1, `a wraith stands ${tiles.toFixed(2)} tiles tall`);
  assert.ok(tiles > 0.6, `…and is still taller than the player's eye (${tiles.toFixed(2)})`);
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
  assert.equal(frameHash(SET.crawler[enemyFrameIndex(0, -1, 0)]).toString(16), 'e22f1ca6', 'crawler, front');
  assert.equal(frameHash(SET.crawler[enemyFrameIndex(1, -1, 2)]).toString(16), '2b731c09', 'crawler, diagonal');
  assert.equal(frameHash(SET.wraith[enemyFrameIndex(0, -1, 0)]).toString(16), '9aa12a41', 'wraith, front');
  assert.equal(frameHash(SET.wraith[enemyFrameIndex(1, -1, 2)]).toString(16), '751aa4b1', 'wraith, diagonal');
  assert.equal(livingHash(SET.crawler).toString(16), '2950129c', 'crawler, every living frame');
  assert.equal(livingHash(SET.wraith).toString(16), 'fbdb87b1', 'wraith, every living frame');
  let sw = 0x811c9dc5;
  for (const t of SET.sword) sw = Math.imul(sw ^ frameHash(t), 0x01000193) >>> 0;
  assert.equal((sw >>> 0).toString(16), 'b05fe796', 'sword, every pose');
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
