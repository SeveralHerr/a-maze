// @ts-check
/**
 * @file Unit tests for the raycaster (run: `node src/renderer/raycaster.test.mjs`).
 *
 * The renderer needs a canvas, so these tests drive it through a minimal fake 2-D context. That is
 * deliberate: it exercises the *real* render path — DDA, floor casting, sprites, particles, the
 * flash pass — rather than a re-implementation, and lets the maths be asserted against closed-form
 * answers.
 *
 * The properties worth locking down:
 * - **DDA distances** match analytic geometry, including the no-fisheye invariant (a wall square to
 *   the view has the same perpendicular distance in every column).
 * - **The z-buffer never holds a NaN.** `0 * Infinity` is NaN, and a player standing exactly on a
 *   tile edge while facing a cardinal direction produces exactly that product in the naive
 *   formulation. A single NaN there silently deletes a column of sprites, so the cardinal angles
 *   and edge positions are tested explicitly (ARCHITECTURE §4.5).
 * - **Graceful failure**: no 2-D context, or a malformed view, must not throw during boot.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';

import { SMEAR_POSES, createRaycaster, smearPath } from './raycaster.js';
import { createTextures } from './textures.js';
import { C, PALETTE } from './palette.js';
import { POSES, PREVIEW_TORCHES, buildPreviewMaze, previewItems } from './preview-scene.js';
import { CREATURE_KINDS, ENEMY_ART, SWORD_FRAMES, createCombatTextures } from './enemies.js';

/** Painting textures costs ~20 ms; every test shares one set. */
const textures = createTextures(7);

/**
 * A `gc()` handle without `--expose-gc` on the command line (the runner spawns each file as a plain
 * `node file.mjs`), exactly as `src/state/perf.test.mjs` gets one. Null if the trick is ever
 * disallowed, in which case the retained-heap assertion is skipped rather than silently passing.
 * @returns {(() => void)|null}
 */
function getGc() {
  try {
    v8.setFlagsFromString('--expose-gc');
    const fn = vm.runInNewContext('gc');
    v8.setFlagsFromString('--no-expose-gc');
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

/** The same painted set with every torch frame blanked to the transparency key. */
const noTorchArt = {
  ...textures,
  torch: textures.torch.map((t) => ({ ...t, indices: new Uint8Array(t.indices.length) })),
};

/**
 * Minimal stand-in for a canvas with a 2-D context. `img` holds the last `ImageData` created, so a
 * test can read back exactly what the renderer wrote.
 * @returns {{canvas:any, read:() => Uint32Array}}
 */
function fakeCanvas() {
  const ctx = {
    /** @type {any} */
    img: null,
    /**
     * @param {number} w
     * @param {number} h
     * @returns {any}
     */
    createImageData(w, h) {
      this.img = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
      return this.img;
    },
    putImageData() {},
  };
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  return { canvas, read: () => new Uint32Array(ctx.img.data.buffer) };
}

/**
 * A 5×5 room: solid border, open interior. Tile (tx,ty) spans [tx,tx+1)×[ty,ty+1), so the inner
 * faces sit at x=1, x=4, y=1 and y=4.
 * @returns {import('../core/types.js').Maze}
 */
function room() {
  const width = 5;
  const height = 5;
  const tiles = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      tiles[y * width + x] = x === 0 || y === 0 || x === width - 1 || y === height - 1 ? 1 : 0;
    }
  }
  return {
    width,
    height,
    cols: 2,
    rows: 2,
    tiles,
    start: { x: 1, y: 1 },
    exit: { x: 3, y: 3 },
    seed: 1,
  };
}

/**
 * Build a render view over a maze.
 * @param {import('../core/types.js').Maze} maze
 * @param {Omit<Partial<import('../core/types.js').RenderView>, 'player'> & {player?:Partial<import('../core/types.js').RenderView['player']>}} [over]
 * @returns {import('../core/types.js').RenderView}
 */
function makeView(maze, over = {}) {
  return {
    player: { x: 2.5, y: 2.5, angle: 0, bob: 0, bobAmp: 0, shake: 0, ...(over.player || {}) },
    maze,
    items: over.items || [],
    torches: over.torches || [],
    exit: over.exit || maze.exit,
    time: over.time === undefined ? 1 : over.time,
    light: over.light === undefined ? 1 : over.light,
    flash: over.flash || { r: 255, g: 255, b: 255, a: 0 },
    portalOpen: over.portalOpen !== false,
    reducedMotion: over.reducedMotion === true,
  };
}

/**
 * Create a renderer at a known internal size.
 * @param {number} [cssW]
 * @param {number} [cssH]
 * @returns {{rc:ReturnType<typeof createRaycaster>, read:() => Uint32Array}}
 */
function makeRenderer(cssW = 960, cssH = 540) {
  const { canvas, read } = fakeCanvas();
  const rc = createRaycaster(canvas, { textures });
  rc.resize(cssW, cssH, 1);
  return { rc, read };
}

// ── Colour measurement helpers ───────────────────────────────────────────────────────────────
// The art-direction tests measure rendered frames the way the critic measured the reference: mean
// red-minus-blue (warmth) and luminance over wall and floor regions picked by geometry.

/**
 * @typedef {{buf:Uint32Array, w:number, h:number, z:Float32Array}} Frame
 */

/**
 * Render one frame of a scene at 16:9 and return a copy of it with its depth buffer.
 * @param {import('../core/types.js').Maze} maze
 * @param {Parameters<typeof makeView>[1]} over
 * @param {import('./textures.js').TextureSet} [set]
 * @returns {Frame}
 */
function renderScene(maze, over, set) {
  const { canvas, read } = fakeCanvas();
  const rc = createRaycaster(canvas, { textures: set || textures });
  rc.resize(960, 540, 1);
  rc.render(makeView(maze, { time: 2, ...over }));
  return { buf: read().slice(), w: rc.internalSize.w, h: rc.internalSize.h, z: rc.depth().slice(0, rc.internalSize.w) };
}

/**
 * @param {Frame} f
 * @param {number} x
 * @param {number} y
 * @returns {number} Rec. 601 luminance
 */
function lumAt(f, x, y) {
  const c = f.buf[y * f.w + x];
  return 0.299 * (c & 255) + 0.587 * ((c >>> 8) & 255) + 0.114 * ((c >>> 16) & 255);
}

/**
 * @param {Frame} f
 * @returns {number} mean luminance of the whole frame
 */
function meanLum(f) {
  let sum = 0;
  for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) sum += lumAt(f, x, y);
  return sum / (f.w * f.h);
}

/**
 * @param {Frame} f
 * @param {number} x
 * @param {number} y
 * @returns {boolean} the pixel lies on the wall span of its column
 */
function isWallPx(f, x, y) {
  const lh = f.h / f.z[x];
  return Math.abs(y + 0.5 - (f.h >> 1)) < lh / 2 - 1;
}

/**
 * @param {Frame} f
 * @param {number} x
 * @param {number} y
 * @returns {boolean} the pixel shows floor
 */
function isFloorPx(f, x, y) {
  return y > f.h >> 1 && !isWallPx(f, x, y) && y + 0.5 - (f.h >> 1) > f.h / f.z[x] / 2 + 1;
}

/**
 * @param {Frame} f
 * @param {number} y a floor row
 * @returns {number} distance of that floor row from the eye, tiles
 */
function rowDistOf(f, y) {
  const half = f.h >> 1;
  return half / (y - half + 0.5);
}

/**
 * Warmth and brightness of a region.
 * @param {Frame} f
 * @param {(x:number, y:number) => boolean} pick
 * @returns {{rb:number, lum:number, lumP50:number, n:number}}
 */
function regionStats(f, pick) {
  let rb = 0;
  /** @type {number[]} */
  const lums = [];
  for (let y = 0; y < f.h; y++) {
    for (let x = 0; x < f.w; x++) {
      if (!pick(x, y)) continue;
      const c = f.buf[y * f.w + x];
      rb += (c & 255) - ((c >>> 16) & 255);
      lums.push(lumAt(f, x, y));
    }
  }
  assert.ok(lums.length > 50, 'sampled region is empty');
  const lum = lums.reduce((a, b) => a + b, 0) / lums.length;
  lums.sort((a, b) => a - b);
  return { rb: rb / lums.length, lum, lumP50: lums[lums.length >> 1], n: lums.length };
}

/**
 * Rows of one screen column that are mortar: clearly darker than the column's median.
 * @param {Frame} f
 * @param {number} x
 * @param {number} y0
 * @param {number} y1
 * @returns {Set<number>}
 */
function darkRows(f, x, y0, y1) {
  const lums = [];
  for (let y = y0; y < y1; y++) lums.push(lumAt(f, x, y));
  const med = [...lums].sort((a, b) => a - b)[lums.length >> 1];
  /** @type {Set<number>} */
  const out = new Set();
  lums.forEach((l, i) => {
    if (l < med * 0.55) out.add(y0 + i);
  });
  // A column that is mostly dark is a head joint running down the seam, not a bed-joint profile.
  return out.size > lums.length * 0.5 ? new Set() : out;
}

/**
 * Parallel east-west corridors, one per listed row, each `length - 2` tiles long, separated by solid
 * rows and sealed at both ends.
 * @param {number[]} rows odd tile rows to open
 * @param {number} [length]
 * @returns {import('../core/types.js').Maze}
 */
function corridors(rows, length = 23) {
  const height = Math.max(...rows) + 2;
  const tiles = new Uint8Array(length * height).fill(1);
  for (const r of rows) for (let x = 1; x < length - 2; x++) tiles[r * length + x] = 0;
  return { width: length, height, cols: (length - 1) >> 1, rows: (height - 1) >> 1, tiles, start: { x: 1, y: rows[0] }, exit: { x: 1, y: rows[0] }, seed: 1 };
}

/**
 * The same maze mirrored across its diagonal, so east-west corridors become north-south ones.
 * @param {import('../core/types.js').Maze} m
 * @returns {import('../core/types.js').Maze}
 */
function transposeMaze(m) {
  const tiles = new Uint8Array(m.width * m.height);
  for (let y = 0; y < m.height; y++) for (let x = 0; x < m.width; x++) tiles[x * m.height + y] = m.tiles[y * m.width + x];
  return { width: m.height, height: m.width, cols: m.rows, rows: m.cols, tiles, start: { x: m.start.y, y: m.start.x }, exit: { x: m.exit.y, y: m.exit.x }, seed: m.seed };
}

/**
 * The exact scene `preview.html?pose=N&t=12.5&light=1` shows.
 * @param {number} pose
 * @returns {{maze:import('../core/types.js').Maze, view:Parameters<typeof makeView>[1]}}
 */
function previewScene(pose) {
  const maze = buildPreviewMaze();
  const [x, y, angle] = POSES[pose];
  return {
    maze,
    view: { player: { x, y, angle }, items: previewItems(), torches: PREVIEW_TORCHES.slice(), time: 12.5, light: 1 },
  };
}

// NOTE: this test runs FIRST in the file on purpose. Every later test renders a differently shaped
// view (a null maze, a NaN clock, a fresh renderer per frame), which leaves the shared render path
// polymorphic and one tier lower — measured from the bottom of the file the same frame "allocates"
// 33 kB instead of 2.3 kB, and the bound below would have to be useless to pass. Run in a clean
// process, as the runner does, the numbers are stable to a few bytes.
test('rendering allocates nothing that survives a frame, and nothing per column', () => {
  // Two measurements, because they catch different regressions and neither sees the other's.
  //
  //   1. **Retained** growth, with a GC forced at both ends of the block: anything the renderer
  //      *keeps* — a per-frame array pushed onto a list, a closure stashed in a table — survives the
  //      collection and shows up. With the collection forced a clean renderer measures ~0 B, so the
  //      bound is 16 B/frame instead of the 1.5 kB/frame the old smoke test allowed.
  //   2. **Transient** garbage, from the growth of V8's new space between frames, against a control
  //      loop that mutates the same view and calls a no-op instead of `render`. This is what the old
  //      test could not see at all: it measured `heapUsed`, which the scavenger resets, so a
  //      short-lived object allocated *per column* passed it (docs/STATUS.json recorded exactly
  //      that). New-space growth is stable to a byte or two per frame across runs, and at 426
  //      columns one object per column is ~7 kB a frame — ten times the bound below.
  //
  // What the renderer still allocates is a handful of boxed doubles on paths that cross a module
  // boundary (`particles.update(dt)`), plus the sprite queue's arguments. The lighting helpers used
  // to add 76 kB a frame of the same thing; they now pass their doubles through a `Float64Array`
  // (see `dbl` in raycaster.js), which is what makes a bound this tight possible.
  //
  // Mutation-checked both ways: an object built per wall column and stored where it escapes fails
  // the transient bound (measured 8.9 kB/frame), and one appended to a list fails the retained one.
  // An allocation V8's escape analysis removes outright is invisible here — and is not an
  // allocation at run time either, which is why the bound is on bytes and not on syntax.
  const gc = getGc();
  const { rc } = makeRenderer(640, 480); // 320×240: the smallest framebuffer, so the blocks are quick
  const maze = room();
  const view = makeView(maze, {
    player: { x: 2.5, y: 2.5, angle: 0 },
    torches: [{ x: 4, y: 2, face: 2 }],
    items: [{ id: 1, kind: 'gem', x: 3.2, y: 2.5, taken: false }],
    // A nearly empty tank, so the guttering branch of the player's torch is on the measured path.
    light: 0.15,
  });
  /** @param {any} v */
  const noop = (v) => v;
  /** @returns {number} bytes V8's new space is currently holding */
  function newSpaceUsed() {
    const spaces = v8.getHeapSpaceStatistics();
    for (const s of spaces) if (s.space_name === 'new_space') return s.space_used_size;
    return 0;
  }
  /**
   * @param {number} frames
   * @param {number} t0 clock offset so each block animates differently
   * @param {boolean} draw false runs the control loop (same view writes, no render)
   * @returns {number} new-space bytes allocated per frame
   */
  function allocPerFrame(frames, t0, draw) {
    let prev = newSpaceUsed();
    let sum = 0;
    for (let i = 0; i < frames; i++) {
      view.time = t0 + i * 0.016;
      view.player.angle = i * 0.003;
      if (draw) rc.render(view);
      else noop(view);
      // Only rises count: a scavenge in the middle of the block drops the figure back to near zero.
      const now = newSpaceUsed();
      if (now > prev) sum += now - prev;
      prev = now;
    }
    return sum / frames;
  }
  /**
   * Retained bytes per frame over one block, with a collection forced at both ends.
   * @param {number} frames
   * @param {number} t0
   * @returns {number}
   */
  function retainedPerFrame(frames, t0) {
    if (gc !== null) {
      gc();
      gc();
    }
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < frames; i++) {
      view.time = t0 + i * 0.016;
      view.player.angle = i * 0.003;
      rc.render(view);
    }
    if (gc !== null) {
      gc();
      gc();
    }
    return (process.memoryUsage().heapUsed - before) / frames;
  }

  // Warm the JIT before anything is measured. Unsampled: `getHeapSpaceStatistics` costs more than
  // the frame does, so the warm-up runs the plain loop.
  for (let i = 0; i < 1500; i++) {
    view.time = i * 0.016;
    view.player.angle = i * 0.003;
    rc.render(view);
  }

  // 1. Retained: the smallest of three blocks. A single block can catch an unrelated allocation (a
  //    lazily compiled function, a fresh inline cache) that the next one no longer pays for.
  let retained = Infinity;
  for (let b = 0; b < 3; b++) retained = Math.min(retained, retainedPerFrame(1500, 200 + b * 97));
  if (gc !== null) {
    assert.ok(retained < 16, `the renderer retained ${retained.toFixed(1)} B per frame`);
  }

  // 2. Transient, minus the control loop's own cost (the sampling call allocates too).
  const drawn = Math.min(allocPerFrame(500, 600, true), allocPerFrame(500, 700, true));
  const control = Math.min(allocPerFrame(500, 800, false), allocPerFrame(500, 900, false));
  const perFrame = drawn - control;
  assert.ok(
    perFrame < 2000,
    `render allocates ${perFrame.toFixed(0)} B per frame (${drawn.toFixed(0)} − ${control.toFixed(0)} control)`,
  );
});

test('internal resolution is 240 rows (up to 400 below 4:3), even, and clamped to 320…560 columns', () => {
  const { rc } = makeRenderer();
  assert.equal(rc.internalSize.h, 240);
  assert.equal(rc.internalSize.w, 426, '16:9 → 240 × 16/9 = 426.67, rounded down to an even 426');

  rc.resize(10000, 240, 1); // absurdly wide
  assert.equal(rc.internalSize.w, 560, 'clamped to MAX_W');
  rc.resize(100, 1000, 1); // taller than wide
  assert.equal(rc.internalSize.w, 320, 'clamped to MIN_W');
  assert.equal(rc.internalSize.h, 400, 'grows rows up to MAX_H instead of narrowing further');
  rc.resize(1000, 1000, 1); // square, like a foldable's inner screen
  assert.equal(rc.internalSize.w, 320);
  assert.equal(rc.internalSize.h, 320, 'a square view fills with a square buffer');
  rc.resize(1600, 900, 1);
  assert.equal(rc.internalSize.h, 240, '4:3 and wider keep exactly 240 rows');
  rc.resize(0, 0, 1); // degenerate: fall back to 16:9 rather than divide by zero
  assert.ok(rc.internalSize.w >= 320 && rc.internalSize.w <= 560);
  assert.equal(rc.internalSize.w % 2, 0, 'width stays even so the centre column is cameraX = 0');
});

test('a wall square to the view has the same perpendicular distance in every column', () => {
  // This is the no-fisheye invariant: the camera plane formulation projects onto the view
  // direction, so a flat wall must read as one distance across the whole screen.
  const { rc } = makeRenderer();
  rc.render(makeView(room(), { player: { x: 2.5, y: 2.5, angle: 0 } }));
  const z = rc.depth();
  for (let x = 0; x < rc.internalSize.w; x++) {
    assert.ok(
      Math.abs(z[x] - 1.5) < 1e-6,
      `column ${x} read ${z[x]}, expected the east wall at x=4 from x=2.5 → 1.5`,
    );
  }
});

test('DDA distances match closed-form geometry for angled and axis-aligned rays', () => {
  const { rc } = makeRenderer();
  const mid = rc.internalSize.w >> 1; // even width ⇒ cameraX is exactly 0 here

  /**
   * @param {number} angle
   * @param {number} px
   * @param {number} py
   * @param {number} expected
   * @param {string} why
   * @returns {void}
   */
  const check = (angle, px, py, expected, why) => {
    rc.render(makeView(room(), { player: { x: px, y: py, angle } }));
    assert.ok(Math.abs(rc.depth()[mid] - expected) < 1e-6, `${why}: got ${rc.depth()[mid]}`);
  };

  check(0, 2.5, 2.5, 1.5, 'east wall face at x=4');
  check(Math.PI, 2.5, 2.5, 1.5, 'west wall face at x=1');
  check(Math.PI / 2, 2.5, 2.5, 1.5, 'south wall face at y=4 (angle +π/2 is +y)');
  check(-Math.PI / 2, 2.5, 2.5, 1.5, 'north wall face at y=1');
  check(0, 1.25, 2.5, 2.75, 'off-centre start, east wall');
  // Angled ray: it crosses x=4 after 1.5/cos θ of travel, still short of y=4, so the east face wins.
  check(0.3, 2.5, 2.5, 1.5 / Math.cos(0.3), 'angled ray hits the east face');
  check(-0.4, 2.5, 2.5, 1.5 / Math.cos(0.4), 'angled the other way, still the east face');
  // Steeper than 45°, so the south face is reached first.
  check(1.2, 2.5, 2.5, 1.5 / Math.cos(Math.PI / 2 - 1.2), 'steep ray hits the south face');
});

test('the z-buffer is finite and in range for cardinal angles on tile edges', () => {
  // The dangerous combination: a ray direction with an exactly-zero component (cardinal angle)
  // *and* a position exactly on a tile boundary, which makes the naive `0 * Infinity` appear.
  const { rc } = makeRenderer();
  const maze = room();
  const angles = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2, -Math.PI / 2, 2 * Math.PI];
  const positions = [
    [2, 2],
    [2, 2.5],
    [2.5, 2],
    [1, 1],
    [3.999999, 2],
    [2.5, 2.5],
  ];
  for (const angle of angles) {
    for (const [px, py] of positions) {
      rc.render(makeView(maze, { player: { x: px, y: py, angle } }));
      const z = rc.depth();
      for (let x = 0; x < rc.internalSize.w; x++) {
        assert.ok(
          Number.isFinite(z[x]),
          `NaN/∞ in the z-buffer at column ${x}, angle ${angle}, pos ${px},${py}`,
        );
        assert.ok(z[x] > 0, `non-positive depth ${z[x]} at column ${x}`);
        assert.ok(z[x] <= 30, `depth ${z[x]} beyond the far plane at column ${x}`);
      }
    }
  }
});

test('the frame is fully painted with opaque pixels', () => {
  const { rc, read } = makeRenderer();
  rc.render(
    makeView(room(), {
      player: { x: 2.5, y: 2.5, angle: 0.5 },
      torches: [{ x: 4, y: 2, face: 2 }],
      items: [{ id: 1, kind: 'gem', x: 3.5, y: 2.5, taken: false }],
    }),
  );
  const buf = read();
  const seen = new Set();
  for (let i = 0; i < buf.length; i++) {
    // Alpha lives in the top byte on every little-endian host (all shipping targets).
    assert.equal((buf[i] >>> 24) & 255, 255, `pixel ${i} is not opaque`);
    seen.add(buf[i]);
  }
  assert.ok(seen.size > 40, `only ${seen.size} distinct colours — the scene is not being shaded`);
});

test('sprites in view are drawn, and sprites behind the camera are not', () => {
  const { rc } = makeRenderer();
  const maze = room();
  const torches = [{ x: 4, y: 2, face: /** @type {2} */ (2) }];
  const items = [
    { id: 1, kind: /** @type {const} */ ('gem'), x: 3.2, y: 2.5, taken: false },
    { id: 2, kind: /** @type {const} */ ('oil'), x: 3.2, y: 2.2, taken: false },
  ];
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 }, torches, items }));
  assert.ok(rc.stats().sprites >= 3, `expected torch + 2 items, drew ${rc.stats().sprites}`);

  // Facing the other way: everything is behind the camera.
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: Math.PI }, torches, items }));
  assert.equal(rc.stats().sprites, 0);

  // A collected item is not drawn. The exit portal always is, so compare the two counts rather
  // than expecting zero.
  rc.render(
    makeView(maze, {
      player: { x: 2.5, y: 2.5, angle: 0 },
      items: [{ id: 1, kind: 'gem', x: 3.2, y: 2.5, taken: false }],
    }),
  );
  const withItem = rc.stats().sprites;
  rc.render(
    makeView(maze, {
      player: { x: 2.5, y: 2.5, angle: 0 },
      items: [{ id: 1, kind: 'gem', x: 3.2, y: 2.5, taken: true }],
    }),
  );
  assert.equal(rc.stats().sprites, withItem - 1, 'a taken item must disappear');
});

/**
 * A copy of the shared texture set with the named sprite fields blanked to the transparency key, so a
 * test can tell which art a sprite was drawn with.
 * @param {...('gem'|'oil'|'map')} keys
 * @returns {import('./textures.js').TextureSet}
 */
function blankArt(...keys) {
  /** @type {any} */
  const out = { ...textures };
  for (const k of keys) {
    out[k] = textures[k].map((t) => ({ ...t, indices: new Uint8Array(t.indices.length) }));
  }
  return out;
}

test('a map item is drawn with the scroll art, and only with it (§4.8)', () => {
  const maze = room();
  const player = { x: 1.6, y: 2.5, angle: 0 };
  const scroll = [{ id: 1, kind: /** @type {const} */ ('map'), x: 2.6, y: 2.5, taken: false }];
  // The exit portal at (3,3) is always queued, so compare against the same scene without the item.
  const empty = renderScene(maze, { player, items: [] });
  const shown = renderScene(maze, { player, items: scroll });
  assert.notDeepEqual(shown.buf, empty.buf, 'the scroll must put pixels on screen');

  // Blanking the gem and flask art changes nothing: the scroll borrows neither.
  const noGemOil = renderScene(maze, { player, items: scroll }, blankArt('gem', 'oil'));
  assert.deepEqual(noGemOil.buf, shown.buf, 'a map item must not be drawn with gem or oil art');
  // Blanking the scroll art removes it entirely.
  const noMap = renderScene(maze, { player, items: scroll }, blankArt('map'));
  assert.deepEqual(noMap.buf, empty.buf, 'the map item must be drawn with textures.map');

  const { rc } = makeRenderer();
  rc.render(makeView(maze, { player, items: [] }));
  const base = rc.stats().sprites;
  rc.render(makeView(maze, { player, items: scroll }));
  assert.equal(rc.stats().sprites, base + 1, 'one scroll, one sprite');
  rc.render(makeView(maze, { player, items: [{ ...scroll[0], taken: true }] }));
  assert.equal(rc.stats().sprites, base, 'a taken scroll disappears');
});

test('the scroll lies on the floor and is not lifted to gem height', () => {
  // The lowest scroll pixel on screen must sit at the floor line of its distance: the horizon plus
  // half a wall height (eye height 0.5 tiles). A gem hovers; the scroll must not.
  const maze = room();
  const player = { x: 1.6, y: 2.5, angle: 0 };
  const dist = 1;
  const empty = renderScene(maze, { player, items: [] });
  const shown = renderScene(maze, {
    player,
    items: [{ id: 1, kind: 'map', x: player.x + dist, y: 2.5, taken: false }],
  });
  let lowest = -1;
  let highest = shown.h;
  for (let y = 0; y < shown.h; y++) {
    for (let x = 0; x < shown.w; x++) {
      if (shown.buf[y * shown.w + x] !== empty.buf[y * shown.w + x]) {
        if (y > lowest) lowest = y;
        if (y < highest) highest = y;
      }
    }
  }
  const floorLine = (shown.h >> 1) + shown.h / dist / 2;
  assert.ok(Math.abs(lowest + 1 - floorLine) <= 2, `scroll bottom at row ${lowest}, floor line at ${floorLine}`);
  assert.ok(highest > shown.h >> 1, `the scroll (top row ${highest}) must stay below the eye line`);
});

test('an unknown item kind is skipped, not drawn as a gem', () => {
  const maze = room();
  const player = { x: 1.6, y: 2.5, angle: 0 };
  const empty = renderScene(maze, { player, items: [] });
  const bogus = /** @type {any} */ ([{ id: 1, kind: 'relic', x: 2.6, y: 2.5, taken: false }]);
  const drawn = renderScene(maze, { player, items: bogus });
  assert.deepEqual(drawn.buf, empty.buf, 'an unknown kind must draw nothing');

  const { rc } = makeRenderer();
  rc.render(makeView(maze, { player, items: [] }));
  const base = rc.stats().sprites;
  rc.render(makeView(maze, { player, items: bogus }));
  assert.equal(rc.stats().sprites, base);
});

test('the scroll does not twinkle: no sparkle motes, unlike a gem', () => {
  const maze = room();
  const player = { x: 1.6, y: 2.5, angle: 0 };
  /**
   * @param {'gem'|'map'} kind
   * @returns {number} live particles after two simulated seconds
   */
  const motes = (kind) => {
    const { rc } = makeRenderer();
    const items = [{ id: 1, kind, x: 2.6, y: 2.5, taken: false }];
    for (let f = 0; f <= 120; f++) rc.render(makeView(maze, { player, items, time: 1 + f / 60 }));
    return rc.stats().particles;
  };
  assert.ok(motes('gem') > 0, 'control: a gem nearby emits sparkle motes');
  assert.equal(motes('map'), 0, 'the scroll must not draw attention to itself');
});

test('preview pose 6 shows the map scroll, and no other pose can see it', () => {
  const withoutMap = (/** @type {number} */ pose) => {
    const { maze, view } = previewScene(pose);
    return renderScene(maze, { ...view, items: previewItems().filter((i) => i.kind !== 'map') });
  };
  for (let pose = 0; pose < POSES.length; pose++) {
    const { maze, view } = previewScene(pose);
    const frame = renderScene(maze, view);
    const control = withoutMap(pose);
    const same = frame.buf.every((c, i) => c === control.buf[i]);
    if (pose === 6) assert.equal(same, false, 'pose 6 must show the scroll');
    else assert.equal(same, true, `pose ${pose} changed when the scroll was added to the scene`);
  }
});

test('wall torches light the wall they are mounted on and not the far side of it', () => {
  // The lighting model's subtlest rule: a sconce must pool light on its own wall (the flame stands
  // slightly proud of it) while contributing nothing through the masonry to the corridor behind.
  const width = 9;
  const height = 5;
  const tiles = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Two parallel corridors (y=1 and y=3) separated by a solid wall row at y=2.
      tiles[y * width + x] = y === 0 || y === 2 || y === 4 ? 1 : 0;
      if (x === 0 || x === width - 1) tiles[y * width + x] = 1;
    }
  }
  const maze = {
    width,
    height,
    cols: 4,
    rows: 2,
    tiles,
    start: { x: 1, y: 1 },
    exit: { x: 7, y: 3 },
    seed: 1,
  };
  const torch = [{ x: 4, y: 2, face: /** @type {3} */ (3) }]; // north face: lights the y=1 corridor

  /**
   * Mean luminance of the frame at the weakest player torch, so the sconce is most of the light.
   * @param {number} py which corridor to stand in
   * @param {import('../core/types.js').Torch[]} torches
   * @returns {number}
   */
  const brightness = (py, torches) => meanLum(renderScene(maze, { player: { x: 2.5, y: py, angle: 0 }, torches, light: 0 }));

  const lit = brightness(1.5, torch);
  const litBare = brightness(1.5, []);
  const behind = brightness(3.5, torch);
  const behindBare = brightness(3.5, []);
  assert.ok(lit > litBare * 1.25, `the torch's own corridor must be clearly lit by it (${litBare.toFixed(1)} → ${lit.toFixed(1)})`);
  assert.ok(
    Math.abs(behind - behindBare) < behindBare * 0.01,
    `the corridor behind the torch's wall must not gain light (${behindBare.toFixed(1)} → ${behind.toFixed(1)})`,
  );
});

// ── Wall-mounted billboards ──────────────────────────────────────────────────────────────────────
// A billboard carries one depth across its width, but a sconce's wall recedes across that width, so
// an honest z-test used to slice every torch seen at a grazing angle along a hard vertical line (50
// of 109 columns gone at 1.1 tiles). These tests measure a torch's on-screen footprint *exactly*:
// the frame is rendered twice with identical lighting and particles, once with invisible torch art,
// and the columns that differ are the ones the billboard painted.

/**
 * Columns the wall torches painted in a frame.
 * @param {import('../core/types.js').Maze} maze
 * @param {import('../core/types.js').Torch[]} torches
 * @param {{x:number, y:number, angle:number}} player
 * @returns {boolean[]} one flag per internal column
 */
function torchColumns(maze, torches, player) {
  const view = () => makeView(maze, { torches, player, exit: { x: 1, y: 1 }, time: 2, light: 0.9 });
  const lit = makeRenderer();
  lit.rc.render(view());
  const bare = fakeCanvas();
  const rcBare = createRaycaster(bare.canvas, { textures: noTorchArt });
  rcBare.resize(960, 540, 1);
  rcBare.render(view());
  const a = lit.read();
  const b = bare.read();
  const w = lit.rc.internalSize.w;
  const h = lit.rc.internalSize.h;
  /** @type {boolean[]} */
  const cols = [];
  for (let x = 0; x < w; x++) {
    let hit = false;
    for (let y = 0; y < h && !hit; y++) hit = a[y * w + x] !== b[y * w + x];
    cols.push(hit);
  }
  return cols;
}

/**
 * A 3-tile-wide open strip with a solid wall along row 0 and row 4, and optionally with the north
 * wall row removed (the "no wall to slice against" reference footprint).
 * @param {boolean} northWall
 * @returns {import('../core/types.js').Maze}
 */
function strip(northWall) {
  const width = 16;
  const height = 7;
  const tiles = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const border = x === 0 || x === width - 1 || y === 0 || y === height - 1;
      tiles[y * width + x] = border || (y === 2 && northWall) ? 1 : 0;
    }
  }
  return { width, height, cols: 7, rows: 3, tiles, start: { x: 1, y: 3 }, exit: { x: 1, y: 1 }, seed: 1 };
}

test('a wall torch seen at a grazing angle is not sliced by the wall it is mounted on', () => {
  // Torch bolted to the south face of the wall row y=2, flame just in front of y=3. Every pose looks
  // down the corridor at a grazing angle from 1.1-2.5 tiles, from both ends, so both halves of the
  // billboard get their turn at swinging into the masonry.
  const torches = [{ x: 7, y: 2, face: /** @type {1} */ (1) }];
  const poses = [
    { x: 6.3, y: 3.5, angle: -0.35 }, // 1.3 tiles, approaching from the west
    { x: 5.9, y: 3.35, angle: -0.2 }, // closer to the wall: steeper grazing
    { x: 5.2, y: 3.6, angle: -0.15 },
    { x: 8.7, y: 3.5, angle: Math.PI + 0.35 }, // the mirrored facing, from the east
    { x: 9.1, y: 3.35, angle: Math.PI + 0.2 },
  ];
  for (const player of poses) {
    const walled = torchColumns(strip(true), torches, player);
    // Without the wall row there is nothing that could occlude the flame at all, so this is the
    // billboard's true silhouette on screen.
    const open = torchColumns(strip(false), torches, player);
    const want = open.filter(Boolean).length;
    const got = walled.filter(Boolean).length;
    assert.ok(want > 20, `pose ${JSON.stringify(player)} should put the torch well on screen (${want} cols)`);
    let missing = 0;
    for (let x = 0; x < open.length; x++) if (open[x] && !walled[x]) missing++;
    assert.ok(
      missing <= 1,
      `torch sliced at ${JSON.stringify(player)}: ${missing} of its ${want} columns dropped (drew ${got})`,
    );
  }
});

test('a wall torch is still hidden by geometry genuinely in front of it', () => {
  // The fix must defeat only the sconce's OWN wall. Here the flame is round a corner (hidden by the
  // wall row between), and from the far side of its own wall (hidden by that wall's back).
  const width = 12;
  const height = 9;
  const tiles = new Uint8Array(width * height).fill(1);
  const open = (/** @type {number} */ x, /** @type {number} */ y) => {
    tiles[y * width + x] = 0;
  };
  for (let x = 1; x <= 10; x++) open(x, 1); // corridor along row 1
  for (let y = 1; y <= 7; y++) open(10, y); // turning south at x=10
  for (let x = 1; x <= 9; x++) open(x, 5); // a parallel corridor behind the torch's wall row
  /** @type {import('../core/types.js').Maze} */
  const maze = { width, height, cols: 5, rows: 4, tiles, start: { x: 1, y: 1 }, exit: { x: 1, y: 1 }, seed: 1 };

  // Sconce on the north face of the solid row 6 at x=5, lighting corridor row 5.
  const torches = [{ x: 5, y: 6, face: /** @type {3} */ (3) }];
  // From the row-1 corridor, looking straight at where the flame is: rows 2-4 are solid between.
  const behindRows = torchColumns(maze, torches, { x: 3.5, y: 1.5, angle: Math.atan2(5.98 - 1.5, 5.5 - 3.5) });
  assert.equal(behindRows.filter(Boolean).length, 0, 'a torch behind solid rows must not be drawn');

  // Sconce on the WEST face of the east wall of the south-running corridor, seen from the row-1
  // corridor around the corner at a grazing angle: the corner tile (9,2) is in front of it.
  const corner = [{ x: 11, y: 5, face: /** @type {2} */ (2) }];
  const aroundCorner = torchColumns(maze, corner, { x: 4.5, y: 1.3, angle: Math.atan2(5.5 - 1.3, 10.98 - 4.5) });
  assert.equal(aroundCorner.filter(Boolean).length, 0, 'a torch round a corner must not be drawn');

  // Sanity: from inside its own corridor the same torch IS drawn, so the zeros above are occlusion.
  const inView = torchColumns(maze, corner, { x: 10.3, y: 2.2, angle: Math.PI / 2 - 0.25 });
  assert.ok(inView.filter(Boolean).length > 10, 'the corner torch must be visible from its corridor');

  // From BEHIND its own wall. Two parallel north-south corridors (x=1 and x=3) share the solid
  // column x=2; the sconce hangs on that column's west face, lighting x=1, and the camera stands in
  // x=3. A depth bias sized for grazing views gets this wrong — the eye is on the far side of the
  // mounting plane, so any bias at all shows the flame straight through a whole tile of stone.
  const twin = new Uint8Array(5 * 10).fill(1);
  for (let y = 1; y <= 8; y++) {
    twin[y * 5 + 1] = 0;
    twin[y * 5 + 3] = 0;
  }
  /** @type {import('../core/types.js').Maze} */
  const twinMaze = { width: 5, height: 10, cols: 2, rows: 4, tiles: twin, start: { x: 1, y: 1 }, exit: { x: 1, y: 1 }, seed: 1 };
  const westFace = [{ x: 2, y: 4, face: /** @type {2} */ (2) }];
  for (const angle of [-Math.PI / 2, -Math.PI / 2 - 0.35]) {
    const through = torchColumns(twinMaze, westFace, { x: 3.5, y: 7.5, angle });
    assert.equal(through.filter(Boolean).length, 0, `a torch must not show through the back of its wall (heading ${angle.toFixed(2)})`);
  }
  // …and from its own corridor it is on screen, so the zero is the wall doing its job.
  const ownSide = torchColumns(twinMaze, westFace, { x: 1.4, y: 7.5, angle: -Math.PI / 2 + 0.12 });
  assert.ok(ownSide.filter(Boolean).length > 10, 'the twin-corridor torch must be visible from its side');
});

/**
 * A straight 38-tile corridor with no sconces, so only the player's torch and the fog light it.
 * @returns {import('../core/types.js').Maze}
 */
function bareCorridor() {
  const width = 40;
  const height = 3;
  const tiles = new Uint8Array(width * height).fill(1);
  for (let x = 1; x < width - 1; x++) tiles[width + x] = 0;
  return { width, height, cols: 19, rows: 1, tiles, start: { x: 1, y: 1 }, exit: { x: 1, y: 1 }, seed: 1 };
}

test("the player's torch throws a warm pool around the player that fades to cool shadow", () => {
  // Playtest feedback: "the player doesn't appear to be emitting any light". The torch in hand used
  // to be deliberately untinted, so the corridor beside the player was the same blue-grey as the
  // shadow — it read as ambient light, not as a flame being carried. Guards against both that and
  // the two overcorrections since: warming every material by brightness until the cobbles ahead read
  // r−b +48…+83 (tan sand), and then giving the torch in hand the *whole* sconce tint axis, which
  // turned the near field to sandstone (near walls +8…+37 where the reference's stone is −21…−28).
  // The pool is now a *warm-neutral* core inside blue-grey stone: measured near walls −13.6 against
  // −21.3 three tiles on, near floor −2.8 (the reference's floor is +8), and the luminance falloff
  // carries the rest.
  const maze = bareCorridor();
  const frame = renderScene(maze, { player: { x: 1.5, y: 1.5, angle: 0 }, exit: { x: 38, y: 1 }, light: 0.9 });
  const floorNear = regionStats(frame, (x, y) => isFloorPx(frame, x, y) && rowDistOf(frame, y) >= 1 && rowDistOf(frame, y) < 2.5);
  const floorDark = regionStats(frame, (x, y) => isFloorPx(frame, x, y) && rowDistOf(frame, y) >= 4.5 && rowDistOf(frame, y) < 7);
  const wallNear = regionStats(frame, (x, y) => frame.z[x] < 1.6 && isWallPx(frame, x, y));
  const wallMid = regionStats(frame, (x, y) => frame.z[x] >= 2.5 && frame.z[x] < 4 && isWallPx(frame, x, y));
  const wallFar = regionStats(frame, (x, y) => frame.z[x] > 6 && frame.z[x] < 12 && isWallPx(frame, x, y));
  // A pool: bright near, falling off with distance.
  assert.ok(floorNear.lum > floorDark.lum * 1.4, `the floor pool must fall off (${floorNear.lum.toFixed(1)} → ${floorDark.lum.toFixed(1)})`);
  assert.ok(wallNear.lum > wallMid.lum * 1.25, `near stone must be lit harder than stone 3 tiles on (${wallNear.lum.toFixed(1)} vs ${wallMid.lum.toFixed(1)})`);
  // …that is visibly warmer beside the player than the stone it fades into (measured +7.7)…
  assert.ok(
    wallNear.rb >= wallMid.rb + 5,
    `the stone beside the player must be warmer than the stone the pool fades into (near ${wallNear.rb.toFixed(1)} vs 3 tiles on ${wallMid.rb.toFixed(1)})`,
  );
  // …without leaving the reference's blue-grey stone for sandstone (its pillars measure −21…−28)…
  assert.ok(
    wallNear.rb >= -18 && wallNear.rb <= 10,
    `stone beside the player is firelit blue-grey, not sandstone (r-b ${wallNear.rb.toFixed(1)})`,
  );
  assert.ok(
    floorNear.rb >= -12 && floorNear.rb <= 20,
    `the lit floor is grey cobble, not tan sand (r-b ${floorNear.rb.toFixed(1)}; the reference's floor is +9)`,
  );
  // …and fades back to the blue-grey shadow outside the pool.
  for (const [name, r] of /** @type {const} */ ([['mid', wallMid], ['far', wallFar]])) {
    assert.ok(r.rb <= -8, `${name} walls outside the pool must stay blue-grey (r-b ${r.rb.toFixed(1)})`);
  }
});

test("the player's pool dims, shrinks and cools as the oil runs out", () => {
  // The oil is the light: the world itself must show how much is left, not only the HUD gauge.
  // Before this, the stone beside the player measured the same r−b (−26) at every fuel level and
  // lost only ~20 % of its luminance between a full and an empty tank.
  const maze = bareCorridor();
  /** @param {number} light */
  const near = (light) => {
    const f = renderScene(maze, { player: { x: 1.5, y: 1.5, angle: 0 }, exit: { x: 38, y: 1 }, light });
    return {
      wall: regionStats(f, (x, y) => f.z[x] < 1.6 && isWallPx(f, x, y)),
      mid: regionStats(f, (x, y) => f.z[x] >= 2.5 && f.z[x] < 4 && isWallPx(f, x, y)),
      far: regionStats(f, (x, y) => f.z[x] > 8 && f.z[x] < 14 && isWallPx(f, x, y)),
    };
  };
  const full = near(1);
  const half = near(0.5);
  const low = near(0.1);
  // Stone far past the pool shows only the ambient light every frame shares; subtracting it compares
  // the torch's own contribution.
  const own = (/** @type {number} */ l) => l - low.far.lum;
  assert.ok(own(low.wall.lum) < own(full.wall.lum) * 0.55, `an empty tank must visibly dim the stone beside the player (${full.wall.lum.toFixed(1)} → ${low.wall.lum.toFixed(1)})`);
  assert.ok(full.wall.lum > half.wall.lum && half.wall.lum > low.wall.lum, 'brightness must fall steadily with the oil');
  // The warm core is a fraction of the sconce tint (`PLAYER_WARM`), so the whole range it can cool
  // over is a few r−b steps: measured −12.5 at a full tank → −19.9 at an empty one.
  assert.ok(full.wall.rb >= low.wall.rb + 5, `the pool must cool as the flame weakens (r-b ${full.wall.rb.toFixed(1)} → ${low.wall.rb.toFixed(1)})`);
  assert.ok(full.mid.lum > low.mid.lum * 1.4, `the pool must shrink: stone 3 tiles out goes dark (${full.mid.lum.toFixed(1)} → ${low.mid.lum.toFixed(1)})`);
});

test('a nearly empty torch gutters, a full one only flickers', () => {
  const maze = bareCorridor();
  // One renderer for the whole time series, the way the game drives it. (A fresh renderer per frame
  // is dozens of closures over the same code, which costs V8 its per-instance specialisation and
  // made the allocation test later in this file measure the JIT rather than the renderer.)
  const { canvas, read } = fakeCanvas();
  const rc = createRaycaster(canvas, { textures });
  rc.resize(960, 540, 1);
  /**
   * Spread of the near-wall luminance over six seconds of flame.
   * @param {number} light
   * @param {boolean} [reducedMotion]
   * @returns {{min:number, max:number}}
   */
  const spread = (light, reducedMotion = false) => {
    let min = Infinity;
    let max = -Infinity;
    // Off the integers on purpose: a view whose `time` is a small integer is stored as a Smi, and
    // mixing that representation into the renderer's type feedback made the allocation test later
    // in this file measure V8's field generalisation instead of the renderer.
    for (let t = 0.13; t < 6; t += 0.25) {
      rc.render(makeView(maze, { player: { x: 1.5, y: 1.5, angle: 0 }, exit: { x: 38, y: 1 }, light, time: t, reducedMotion }));
      /** @type {Frame} */
      const f = { buf: read(), w: rc.internalSize.w, h: rc.internalSize.h, z: rc.depth() };
      const l = regionStats(f, (x, y) => f.z[x] < 1.6 && isWallPx(f, x, y)).lum;
      if (l < min) min = l;
      if (l > max) max = l;
    }
    return { min, max, span: (max - min) / ((max + min) / 2) };
  };
  const full = spread(1);
  const low = spread(0.1);
  const lowCalm = spread(0.1, true);
  // RELATIVE spans, not absolute luminance. "Burns steadily" is a property of the flame, but an
  // absolute bound on the lit wall's luminance is also a bound on how bright the WALL TEXTURE is:
  // when the joint fix lifted the stone's median texel a ramp step, the same steady flame moved
  // 5.3 luminance instead of 4.6 and this test went red on a change it has no business seeing.
  assert.ok(full.span <= 0.13, `a full tank must burn steadily (lum ${full.min.toFixed(1)}…${full.max.toFixed(1)}, span ${(full.span * 100).toFixed(0)} %)`);
  assert.ok(
    low.span >= 0.16 && low.span > 1.5 * full.span,
    `a nearly empty torch must sputter (lum ${low.min.toFixed(1)}…${low.max.toFixed(1)}, span ${(low.span * 100).toFixed(0)} % against the full tank's ${(full.span * 100).toFixed(0)} %)`,
  );
  assert.ok(lowCalm.max - lowCalm.min < low.max - low.min, 'reduced motion must soften the guttering');
});

test('the colour temperature of the preview corridor matches the reference', () => {
  // `preview.html?pose=0` at a full tank: a long corridor with a sconce a tile behind the eye.
  //
  // The reference (docs/art-reference.png) measures, over the matching regions: near walls r−b
  // −21…−28 at median luminance ~56, floor +9, ceiling +18. The bounds below are the band between
  // that and "still visibly firelit", and they are tight enough to catch both regressions this test
  // has already had to catch: warming by brightness alone (floor +48…+83, tan sand) and giving the
  // torch in hand the whole sconce tint axis (near walls +29/+37, floor +44, ceiling +37 — the
  // sandstone look the gauntlet failed the renderer for). Measured now: walls −5.2 at median
  // luminance 60, far walls −17.3, floor +22.0, ceiling +20.7.
  const scene = previewScene(0);
  const frame = renderScene(scene.maze, scene.view);
  const wallNear = regionStats(frame, (x, y) => frame.z[x] < 2 && isWallPx(frame, x, y));
  const wallFar = regionStats(frame, (x, y) => frame.z[x] > 4 && isWallPx(frame, x, y));
  const floorNear = regionStats(frame, (x, y) => isFloorPx(frame, x, y) && rowDistOf(frame, y) < 2.5);
  const half = frame.h >> 1;
  const ceilNear = regionStats(
    frame,
    (x, y) => y < half && !isWallPx(frame, x, y) && half / (half - y - 0.5) < 2.5,
  );
  assert.ok(
    wallNear.rb >= -14 && wallNear.rb <= 8,
    `near stone must read as firelit blue-grey, not sandstone (r-b ${wallNear.rb.toFixed(1)})`,
  );
  assert.ok(wallFar.rb <= -8, `stone past the pool must fall back to blue-grey (r-b ${wallFar.rb.toFixed(1)})`);
  // The floor and the ceiling are painted from warm-neutral cobble and brown timber, so they sit
  // ~25–30 r−b above the stone in the reference too (+9 and +18 against −21…−28 there).
  //
  // BOTH SIDES. Every bound in this test used to guard only the warm side — the "sandstone"
  // regression described above — so a change that drained ALL the warmth out of the near floor and
  // ceiling and left the corridor flat and cold would have kept it green. That is precisely the
  // regression the project lead suspected the renderer of in the review round this test failed, and
  // the test could not have answered the question either way. The lower bounds are the plate's own
  // measurements with headroom: it reads +9 on the floor and +18 on the ceiling.
  assert.ok(floorNear.rb <= 26, `the near floor must not read as tan sand (r-b ${floorNear.rb.toFixed(1)})`);
  assert.ok(floorNear.rb >= 4, `the near floor must keep the firelight the reference shows (r-b ${floorNear.rb.toFixed(1)})`);
  assert.ok(ceilNear.rb <= 28, `the near ceiling must stay dark timber, not amber (r-b ${ceilNear.rb.toFixed(1)})`);
  assert.ok(ceilNear.rb >= 10, `the near ceiling must stay brown timber, not grey (r-b ${ceilNear.rb.toFixed(1)})`);
  assert.ok(wallFar.rb >= -34, `stone past the pool must stay blue-grey, not turn navy (r-b ${wallFar.rb.toFixed(1)})`);
  assert.ok(
    wallNear.lumP50 >= 35 && wallNear.lumP50 <= 75,
    `near stone keeps the reference's mid-grey brightness (median luminance ${wallNear.lumP50.toFixed(0)})`,
  );
});

test('a torch-lit frame keeps a real warm pool, not a wash and not a grey corridor', () => {
  // The whole-frame counterpart to the region bounds above, and the one assertion that would have
  // answered the lead's "the lighting reads flat and cool" on its own. `preview.html?pose=3` is the
  // sconce close-up: the reference plate measures 5.5 % warm pixels with two small torches in a wide
  // hall, and A-MAZE's corridor is one tile wide with the flame a stride away, so its share is much
  // larger — but it has to be bounded on BOTH sides, because "no warm pixels at all" and "the whole
  // frame is orange" are the two regressions and only one of them was ever guarded.
  const scene = previewScene(3);
  const frame = renderScene(scene.maze, scene.view);
  let warm = 0;
  let lit = 0;
  for (let y = 0; y < frame.h; y++) {
    for (let x = 0; x < frame.w; x++) {
      const c = frame.buf[y * frame.w + x];
      const rb = (c & 255) - ((c >>> 16) & 255);
      if (lumAt(frame, x, y) > 28) {
        lit++;
        if (rb > 25) warm++;
      }
    }
  }
  const share = warm / (frame.w * frame.h);
  assert.ok(lit > frame.w * frame.h * 0.2, `pose 3 is barely lit at all (${((lit / (frame.w * frame.h)) * 100).toFixed(0)} % above the fog floor)`);
  assert.ok(share >= 0.15, `the sconce pool has all but vanished (${(share * 100).toFixed(1)} % warm pixels)`);
  assert.ok(share <= 0.6, `the frame has washed orange (${(share * 100).toFixed(1)} % warm pixels) — the sandstone regression`);
  // …and an UNLIT corridor must not be warm, or the metric above is measuring brightness, not fire.
  const cold = previewScene(0);
  const coldFrame = renderScene(cold.maze, cold.view);
  let coldWarm = 0;
  for (let y = 0; y < coldFrame.h; y++) {
    for (let x = 0; x < coldFrame.w; x++) {
      const c = coldFrame.buf[y * coldFrame.w + x];
      if (lumAt(coldFrame, x, y) > 28 && (c & 255) - ((c >>> 16) & 255) > 25) coldWarm++;
    }
  }
  const coldShare = coldWarm / (coldFrame.w * coldFrame.h);
  assert.ok(
    coldShare < share * 0.6,
    `warmth must be a property of WHICH light reached a surface: the sconce close-up is ${(share * 100).toFixed(1)} % warm and the long corridor ${(coldShare * 100).toFixed(1)} %`,
  );
});

test('a wall sconce throws an amber pool that stands out even beside a full tank', () => {
  // The reference's defining lighting cue. Rendered with and without the sconce — lighting only, the
  // flame art itself blanked — so every difference is the sconce's light. It used to only brighten
  // (wall r−b −12 → −3, neutral) and, clamped at the same ceiling as the player's torch, add almost
  // nothing at a full tank.
  const maze = corridors([3]);
  const torches = [{ x: 21, y: 3, face: /** @type {2} */ (2) }]; // on the end wall, facing the camera
  const view = { player: { x: 18.3, y: 3.5, angle: 0 }, torches, light: 1, exit: { x: 1, y: 3 } };
  const lit = renderScene(maze, view, noTorchArt);
  const bare = renderScene(maze, { ...view, torches: [] }, noTorchArt);
  // The pool: the last tile of the corridor and the end wall the sconce hangs on (1.6+ tiles out).
  // The side walls beside the player are the player's own torch's, and must not decide this.
  const wallPool = (/** @type {Frame} */ f) => (/** @type {number} */ x, /** @type {number} */ y) => f.z[x] >= 1.6 && isWallPx(f, x, y);
  const floorPool = (/** @type {Frame} */ f) => (/** @type {number} */ x, /** @type {number} */ y) => isFloorPx(f, x, y) && rowDistOf(f, y) >= 1.6;
  const regions = [
    { name: 'wall', a: regionStats(lit, wallPool(lit)), b: regionStats(bare, wallPool(bare)), whole: [regionStats(lit, (x, y) => isWallPx(lit, x, y)), regionStats(bare, (x, y) => isWallPx(bare, x, y))] },
    { name: 'floor', a: regionStats(lit, floorPool(lit)), b: regionStats(bare, floorPool(bare)), whole: [regionStats(lit, (x, y) => isFloorPx(lit, x, y)), regionStats(bare, (x, y) => isFloorPx(bare, x, y))] },
  ];
  for (const { name, a, b, whole } of regions) {
    // Measured when this was written: wall −25 → +28, floor −11 → +30. Before the tint axis existed
    // the same pool went −12 → −3 (brighter, but still neutral). Since the torch in hand warms the
    // near field too, the bare pool starts warmer (wall ≈ +4) and the sconce must still add a
    // clearly hotter amber on top of it (measured: pool wall +4 → +31, walls in view +11 → +22).
    assert.ok(a.rb >= b.rb + 20 && a.rb > 25, `the ${name} under a sconce must turn amber (r-b ${b.rb.toFixed(1)} → ${a.rb.toFixed(1)})`);
    assert.ok(a.lum >= b.lum * 1.15, `the sconce must still brighten the ${name} at a full tank (${b.lum.toFixed(1)} → ${a.lum.toFixed(1)})`);
    // …and the warmth shows in the frame as a whole, not only in a few pixels next to the flame.
    assert.ok(whole[0].rb >= whole[1].rb + 8, `the ${name}s in view barely warm (r-b ${whole[1].rb.toFixed(1)} → ${whole[0].rb.toFixed(1)})`);
  }
  // …and the pool is the warm thing in the frame: well away from the sconce, past the player's own
  // small warm pool, the stone stays cool.
  const far = renderScene(maze, { ...view, player: { x: 6.5, y: 3.5, angle: Math.PI } }, noTorchArt);
  const farRb = regionStats(far, (x, y) => far.z[x] > 3 && isWallPx(far, x, y)).rb;
  assert.ok(farRb <= -12, `stone 12 tiles from the sconce must stay blue-grey (r-b ${farRb.toFixed(1)})`);
});

test('a sconce far down a dark corridor is still a visible orange flame', () => {
  // Shaded through the same fog as the stone, a flame used to fade out by ~10 tiles, and dimmed
  // through the surface gammas it faded to blue-grey rather than to ember-orange. A flame is its own
  // light, so it must stay a beacon at corridor distances — and still vanish before `FAR`, where the
  // walls it hangs on stop being drawn.
  /**
   * Pixels the flame art changes, with their mean warmth, for a sconce on the end wall `dist` ahead.
   * @param {number} dist tiles from the eye to the end wall
   * @returns {{n:number, rb:number}}
   */
  const flame = (dist) => {
    const length = Math.ceil(3.5 + dist) + 2;
    const maze = corridors([3], length);
    const endWall = length - 2;
    const view = { player: { x: endWall - dist, y: 3.5, angle: 0 }, torches: [{ x: endWall, y: 3, face: /** @type {2} */ (2) }], light: 1, exit: { x: 1, y: 3 } };
    const a = renderScene(maze, view);
    const b = renderScene(maze, view, noTorchArt);
    let n = 0;
    let rb = 0;
    for (let i = 0; i < a.buf.length; i++) {
      if (a.buf[i] === b.buf[i]) continue;
      n++;
      rb += (a.buf[i] & 255) - ((a.buf[i] >>> 16) & 255);
    }
    return { n, rb: n ? rb / n : 0 };
  };
  for (const dist of [12, 17]) {
    const f = flame(dist);
    assert.ok(f.n >= 6, `a sconce ${dist} tiles away must still show (${f.n} pixels)`);
    assert.ok(f.rb >= 30, `a sconce ${dist} tiles away must read as fire, not grey (mean r-b ${f.rb.toFixed(1)})`);
  }
  assert.equal(flame(31.5).n, 0, 'a flame beyond the far plane must not be drawn');
});

test('torch light does not leak through walls into parallel corridors', () => {
  // Reproduced in game before the fix: a sconce lit the next corridor over straight through a
  // one-tile wall (+12.6 % luminance and a warm cast with no visible source). Three parallel
  // corridors, the sconce in the middle one; each outer corridor must look exactly as it does with
  // no torch at all, at every heading.
  const maze = corridors([1, 3, 5]);
  const torches = [
    { x: 10, y: 2, face: /** @type {1} */ (1) }, // north wall of the middle corridor, facing south
    { x: 12, y: 4, face: /** @type {3} */ (3) }, // south wall of the middle corridor, facing north
  ];
  const middle = renderScene(maze, { player: { x: 7.5, y: 3.5, angle: 0 }, torches, light: 0.4 }, noTorchArt);
  const middleBare = renderScene(maze, { player: { x: 7.5, y: 3.5, angle: 0 }, torches: [], light: 0.4 }, noTorchArt);
  assert.ok(meanLum(middle) > meanLum(middleBare) * 1.1, 'sanity: the middle corridor is lit by its sconces');
  for (const py of [1.5, 5.5]) {
    for (const angle of [0, 0.35, -0.35, Math.PI - 0.3]) {
      const player = { x: 8.5, y: py, angle };
      const withT = meanLum(renderScene(maze, { player, torches, light: 0.4 }, noTorchArt));
      const without = meanLum(renderScene(maze, { player, torches: [], light: 0.4 }, noTorchArt));
      assert.ok(
        Math.abs(withT - without) <= without * 0.01,
        `corridor y=${py - 0.5} at heading ${angle.toFixed(2)} gained light through the wall (${without.toFixed(2)} → ${withT.toFixed(2)})`,
      );
    }
  }
});

test('mortar courses run unbroken across wall tile seams', () => {
  // A per-tile vertical texture offset used to make the bed joints jump height at every tile seam,
  // so each metre of a long wall read as its own slab. The painted variants share one course table
  // (asserted in textures.test.mjs); this asserts the raycaster keeps those rows at the same world
  // height on every tile. The wall art is replaced by pure course stripes — mortar on the last three
  // texel rows of every 16 — so per-tile mirroring, horizontal offsets and variant choice cannot
  // hide a jump, and the dark rows either side of each seam must coincide.
  const stripes = new Uint8Array(64 * 64);
  for (let y = 0; y < 64; y++) stripes.fill((y & 15) >= 13 ? C.stoneShadow : C.stoneBright, y * 64, (y + 1) * 64);
  const striped = { ...textures, wall: textures.wall.map((t) => ({ ...t, indices: stripes })) };
  const maze = corridors([3, 4, 5], 40); // a three-tile-deep hall: its north wall face is y = 3
  let seams = 0;
  let continuous = 0;
  for (const camX of [6.1, 9.6, 13.1, 16.6]) {
    const frame = renderScene(maze, { player: { x: camX, y: 5.5, angle: -Math.PI / 2 }, light: 1 }, striped);
    const { w, h } = frame;
    const dist = frame.z[w >> 1];
    const top = Math.ceil((h >> 1) - h / dist / 2) + 1;
    const bot = Math.floor((h >> 1) + h / dist / 2) - 1;
    // Facing north, screen right is +x: the column where world x crosses an integer is a seam.
    const planeLen = (0.5 * w) / h;
    for (let tx = Math.ceil(camX - 3); tx <= camX + 3; tx++) {
      const sx = Math.round((w / 2) * (1 + (tx - camX) / (dist * planeLen)));
      if (sx < 4 || sx > w - 5) continue;
      const left = darkRows(frame, sx - 3, top, bot);
      const right = darkRows(frame, sx + 2, top, bot);
      assert.ok(left.size > 0 && right.size > 0, `no mortar rows found beside the seam at x=${tx}`);
      seams++;
      let shared = 0;
      for (const y of left) if (right.has(y)) shared++;
      if (shared >= left.size * 0.9 && shared >= right.size * 0.9) continuous++;
    }
  }
  assert.ok(seams >= 12, `expected to measure at least 12 seams, found ${seams}`);
  assert.equal(continuous, seams, `bed joints continue across only ${continuous} of ${seams} seams`);
});

test('ceiling timber runs across the corridor whichever way the corridor runs', () => {
  // The planks and beam are painted along +x, which is across a north-south corridor. East-west
  // corridors used to get lengthwise plank stripes and, every third one, a beam down their length;
  // they now take a transposed copy. Across-corridor timber reads as horizontal bands on screen, so
  // each ceiling row is nearly uniform along x while the rows differ from each other.
  /**
   * @param {Frame} f
   * @returns {number} mean within-row variance ÷ variance of the row means, over the near ceiling
   */
  const streakiness = (f) => {
    const { w, h } = f;
    const half = h >> 1;
    const means = [];
    let within = 0;
    let n = 0;
    for (let y = 0; y < half - 40; y++) {
      const xs = [];
      for (let x = Math.round(w * 0.3); x < Math.round(w * 0.7); x++) if (!isWallPx(f, x, y)) xs.push(lumAt(f, x, y));
      if (xs.length < 40) continue;
      const m = xs.reduce((a, b) => a + b, 0) / xs.length;
      means.push(m);
      within += xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length;
      n++;
    }
    const mm = means.reduce((a, b) => a + b, 0) / means.length;
    const between = means.reduce((a, b) => a + (b - mm) * (b - mm), 0) / means.length;
    return within / n / Math.max(1e-6, between);
  };
  const ew = corridors([3], 40);
  const ns = transposeMaze(ew);
  const alongX = streakiness(renderScene(ew, { player: { x: 5.5, y: 3.5, angle: 0 }, light: 1 }));
  const alongY = streakiness(renderScene(ns, { player: { x: 3.5, y: 5.5, angle: Math.PI / 2 }, light: 1 }));
  assert.ok(alongX < alongY * 1.6, `east-west ceiling is streaked along the corridor (${alongX.toFixed(2)} vs ${alongY.toFixed(2)} north-south)`);
});

test('reduced motion removes camera shake entirely', () => {
  const maze = room();
  const a = makeRenderer();
  const b = makeRenderer();
  const view = { player: { x: 2.5, y: 2.5, angle: 0.4, shake: 1 }, reducedMotion: true };
  a.rc.render(makeView(maze, view));
  b.rc.render(makeView(maze, { player: { ...view.player, shake: 0 }, reducedMotion: true }));
  assert.deepEqual(a.read(), b.read(), 'shake must have no effect when reducedMotion is set');

  // …and does have an effect otherwise.
  const c = makeRenderer();
  c.rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0.4, shake: 1 } }));
  assert.notDeepEqual(c.read(), b.read());
});

test('the flash pass tints without corrupting pixels', () => {
  const { rc, read } = makeRenderer();
  const maze = room();
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } }));
  const plain = read().slice();
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 }, flash: { r: 255, g: 255, b: 255, a: 1 } }));
  const flashed = read();
  for (let i = 0; i < flashed.length; i++) {
    assert.equal((flashed[i] >>> 24) & 255, 255, 'flash must preserve alpha');
    assert.equal(flashed[i] & 255, 255, 'a full white flash saturates every channel');
  }
  // A zero-alpha flash is a no-op.
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 }, flash: { r: 255, g: 0, b: 0, a: 0 } }));
  assert.deepEqual(read(), plain);
});

test('failure modes degrade instead of throwing', () => {
  // No 2-D context at all (ancient browser, lost context, a stub).
  const noCtx = createRaycaster(/** @type {any} */ ({ getContext: () => null }));
  noCtx.resize(800, 600, 1);
  assert.doesNotThrow(() => noCtx.render(makeView(room())));
  assert.equal(noCtx.stats().ms, 0);

  // A canvas that throws from getContext (already bound to another context type).
  const throwing = createRaycaster(
    /** @type {any} */ ({
      getContext() {
        throw new Error('already bound to webgl');
      },
    }),
  );
  assert.doesNotThrow(() => throwing.render(makeView(room())));

  // Malformed views.
  const { rc } = makeRenderer();
  assert.doesNotThrow(() => rc.render(/** @type {any} */ ({})));
  assert.doesNotThrow(() =>
    rc.render(/** @type {any} */ ({ maze: null, player: { x: 0, y: 0, angle: 0 } })),
  );
  assert.doesNotThrow(() =>
    rc.render(/** @type {any} */ ({ maze: room(), player: null, time: 0, light: 1 })),
  );
  assert.doesNotThrow(() =>
    rc.render(makeView(room(), { time: Number.NaN, light: Number.NaN })),
  );
  // …and a well-formed view still renders afterwards.
  rc.render(makeView(room(), { player: { x: 2.5, y: 2.5, angle: 0 } }));
  assert.ok(Math.abs(rc.depth()[0] - 1.5) < 1e-6);

  // Disposal is idempotent and leaves render a no-op.
  rc.dispose();
  assert.doesNotThrow(() => rc.render(makeView(room())));
  assert.doesNotThrow(() => rc.dispose());
});

test('stats and internalSize are reused objects, not fresh allocations', () => {
  const { rc } = makeRenderer();
  const s1 = rc.stats();
  rc.render(makeView(room()));
  assert.equal(rc.stats(), s1, 'stats() must hand back the same object every frame');
  const size = rc.internalSize;
  rc.resize(1280, 720, 1);
  assert.equal(rc.internalSize, size, 'internalSize is a live object');
  assert.equal(size.w, 426);
});

test('a texture set can be swapped in without rebuilding the renderer', () => {
  const { rc, read } = makeRenderer();
  const maze = room();
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } }));
  const before = read().slice();
  rc.setTextures(createTextures(4242));
  rc.render(makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } }));
  assert.notDeepEqual(read(), before, 'new textures should change the image');
  // Rubbish is ignored rather than breaking the renderer.
  rc.setTextures(/** @type {any} */ (null));
  assert.doesNotThrow(() => rc.render(makeView(maze)));
});

// ── MASSIVE-maze scale: the spatial index ─────────────────────────────────────────────────────
// A 128×128-cell level carries ~850 items and ~1300 torches, so the light and sprite passes now
// walk a uniform grid instead of the whole level. These tests assert the index answers what the
// exhaustive scan answered, and that flooding a level with decoration cannot push the sprite the
// player is standing next to out of the queue — the failure the old fixed-size queue actually had.

/**
 * An open hall: solid border, empty interior. Big enough to park decoration outside every draw
 * radius, which is what makes "far things change nothing" testable.
 * @param {number} size tiles per side (odd)
 * @returns {import('../core/types.js').Maze}
 */
function hall(size) {
  const tiles = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      tiles[y * size + x] = x === 0 || y === 0 || x === size - 1 || y === size - 1 ? 1 : 0;
    }
  }
  return {
    width: size,
    height: size,
    cols: (size - 1) / 2,
    rows: (size - 1) / 2,
    tiles,
    start: { x: 1, y: 1 },
    exit: { x: size - 2, y: size - 2 },
    seed: 3,
  };
}

/**
 * Deterministic pseudo-random stream, local to these tests.
 * @param {number} seed
 * @returns {() => number} 0..1
 */
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Scatter torches on distinct tile coordinates inside a hall.
 * @param {number} n
 * @param {number} size hall size in tiles
 * @param {number} seed
 * @param {(x:number, y:number) => boolean} [keep] filter on tile coordinates
 * @returns {import('../core/types.js').Torch[]}
 */
function scatterTorches(n, size, seed, keep) {
  const rnd = prng(seed);
  /** @type {import('../core/types.js').Torch[]} */
  const out = [];
  /** @type {Set<number>} */
  const used = new Set();
  let guard = 0;
  while (out.length < n && guard++ < n * 60) {
    const x = 1 + ((rnd() * (size - 2)) | 0);
    const y = 1 + ((rnd() * (size - 2)) | 0);
    const key = y * size + x;
    if (used.has(key)) continue; // distinct tiles keep the nearest-8 comparison tie-free
    if (keep && !keep(x, y)) continue;
    used.add(key);
    out.push({ x, y, face: /** @type {0|1|2|3} */ ((rnd() * 4) | 0) });
  }
  return out;
}

/**
 * Scatter items on a ring or a disc around a point.
 * @param {number} n
 * @param {number} cx
 * @param {number} cy
 * @param {number} radius
 * @returns {import('../core/types.js').Item[]}
 */
function ringItems(n, cx, cy, radius) {
  /** @type {import('../core/types.js').Item[]} */
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push({
      id: i + 1,
      kind: /** @type {'gem'|'oil'} */ (i % 2 ? 'gem' : 'oil'),
      x: cx + Math.cos(a) * radius,
      y: cy + Math.sin(a) * radius,
      taken: false,
    });
  }
  return out;
}

test('the nearest-eight light selection through the index matches an exhaustive scan', () => {
  const { rc } = makeRenderer(640, 360);
  const size = 129;
  const maze = hall(size);
  const torches = scatterTorches(600, size, 20250915);
  // The renderer offsets a flame off its wall by exactly this before measuring distance.
  const OFF = 0.5 + 0.22;
  const DX = [1, 0, -1, 0];
  const DY = [0, 1, 0, -1];
  const view = makeView(maze, { torches, player: { x: 0, y: 0, angle: 0 }, exit: { x: 1, y: 1 } });

  for (const [px, py, angle] of [
    [64.5, 64.5, 0],
    [20.5, 90.5, 1.1],
    [100.5, 30.5, -2.4],
    [3.5, 3.5, 0.7], // hard against a corner: the ring search must not walk off the grid
    [125.5, 125.5, 3.9],
  ]) {
    view.player.x = px;
    view.player.y = py;
    view.player.angle = angle;
    view.time = 2;
    rc.render(view);

    // Brute force: the eight nearest flames to the focus point 2.5 tiles ahead of the camera.
    const fx = px + Math.cos(angle) * 2.5;
    const fy = py + Math.sin(angle) * 2.5;
    const ranked = torches
      .map((t) => {
        const lx = t.x + 0.5 + DX[t.face] * OFF;
        const ly = t.y + 0.5 + DY[t.face] * OFF;
        const dx = lx - fx;
        const dy = ly - fy;
        return { lx, ly, d2: dx * dx + dy * dy };
      })
      .sort((a, b) => a.d2 - b.d2)
      .slice(0, 8);

    const got = rc.lights();
    assert.equal(got.n, 8, `expected 8 lights at (${px},${py})`);
    /** @type {Set<string>} */
    const gotKeys = new Set();
    for (let i = 0; i < got.n; i++) gotKeys.add(`${got.x[i].toFixed(3)},${got.y[i].toFixed(3)}`);
    for (const e of ranked) {
      assert.ok(
        gotKeys.has(`${e.lx.toFixed(3)},${e.ly.toFixed(3)}`),
        `light at d=${Math.sqrt(e.d2).toFixed(2)} was missed from (${px},${py})`,
      );
    }
  }
});

test('decoration beyond the draw radius cannot change a single pixel', () => {
  const size = 161;
  const maze = hall(size);
  const near = scatterTorches(6, size, 11, (x, y) => Math.hypot(x - 80, y - 80) < 12);
  // Everything else sits past TORCH_RADIUS + FAR (34.6 tiles), so it can be neither light nor
  // sprite. Two renderers, so neither accumulates the other's ember history.
  const far = scatterTorches(1500, size, 12, (x, y) => Math.hypot(x - 80, y - 80) > 50);
  const items = ringItems(900, 80.5, 80.5, 60);
  const player = { x: 80.5, y: 80.5, angle: 0.4 };

  const a = makeRenderer(640, 360);
  a.rc.render(makeView(maze, { torches: near, player, exit: { x: 1, y: 1 }, time: 5 }));
  const lean = a.read().slice();

  const b = makeRenderer(640, 360);
  b.rc.render(
    makeView(maze, { torches: near.concat(far), items, player, exit: { x: 1, y: 1 }, time: 5 }),
  );
  assert.deepEqual(b.read(), lean, '1500 distant torches and 900 distant items must be invisible');
  assert.equal(b.rc.lights().n, near.length, 'only the near torches may be selected as lights');
});

test('a crowd of torches cannot evict the item in front of the camera', () => {
  // The regression: the sprite queue used to fill with far torches (gathered first) and then
  // silently drop every item, so gems and oil flasks vanished on a big, well-lit level.
  const size = 129;
  const maze = hall(size);
  const torches = scatterTorches(900, size, 77, (x, y) => Math.hypot(x - 64, y - 64) < 22);
  const gem = { id: 1, kind: /** @type {'gem'} */ ('gem'), x: 66.1, y: 64.5, taken: false };
  const player = { x: 64.5, y: 64.5, angle: 0 };
  const opts = { torches, items: [gem], player, exit: { x: 1, y: 1 }, time: 4 };

  const { rc, read } = makeRenderer(640, 360);
  rc.render(makeView(maze, opts));
  const withGem = read().slice();
  const drawn = rc.stats().sprites;
  assert.ok(drawn > 8, `expected a crowd of flames on screen, drew ${drawn}`);

  gem.taken = true;
  rc.render(makeView(maze, opts));
  assert.notDeepEqual(read(), withGem, 'the gem right in front of the camera must be drawn');
});

test('a pickup needs no index rebuild, and a new level does get one', () => {
  const size = 65;
  const mazeA = hall(size);
  const mazeB = hall(size);
  const torchesA = scatterTorches(200, size, 5);
  const torchesB = scatterTorches(200, size, 6);
  const items = [
    { id: 1, kind: /** @type {'gem'} */ ('gem'), x: 33.6, y: 32.5, taken: false },
    { id: 2, kind: /** @type {'oil'} */ ('oil'), x: 34.6, y: 32.5, taken: false },
  ];
  const player = { x: 32.5, y: 32.5, angle: 0 };
  const { rc, read } = makeRenderer(640, 360);

  // One view object, mutated in place, exactly as main.js drives it.
  const view = makeView(mazeA, { torches: torchesA, items, player, exit: { x: 1, y: 1 }, time: 3 });
  rc.render(view);
  const lightsA = Array.from(rc.lights().x.slice(0, rc.lights().n)).join(',');
  const bothItems = read().slice();

  // Taking an item only flips a flag; the index keeps its slot and the sprite must disappear.
  items[0].taken = true;
  rc.render(view);
  assert.notDeepEqual(read(), bothItems, 'a taken gem must disappear without a rebuild');
  items[0].taken = false;

  // A new level swaps the arrays: the index must follow, and coming back must reproduce the
  // original light selection exactly.
  view.maze = mazeB;
  view.torches = torchesB;
  rc.render(view);
  const lightsB = Array.from(rc.lights().x.slice(0, rc.lights().n)).join(',');
  assert.notEqual(lightsB, lightsA, 'a different torch set must light the scene differently');

  view.maze = mazeA;
  view.torches = torchesA;
  rc.render(view);
  assert.equal(
    Array.from(rc.lights().x.slice(0, rc.lights().n)).join(','),
    lightsA,
    'returning to a level must re-index it, not keep the other level"s buckets',
  );
});

test('render cost does not grow with the maze around the camera', () => {
  // The contract the index exists to keep: with the same local geometry and the same *density* of
  // decoration, a 513-tile level must cost what a 65-tile one costs. Wall-clock timing in a unit
  // test is noisy, so the bound is generous — but a linear scan does ~60× the gather work at 513
  // tiles and could not meet it.
  /**
   * @param {number} size
   * @returns {{ms:number, lights:number}}
   */
  function measure(size) {
    const maze = hall(size);
    const c = (size >> 1) + 0.5;
    const n = Math.max(8, ((size * size) / 40) | 0);
    const torches = scatterTorches(n, size, 31);
    const rnd = prng(size * 2654435761);
    /** @type {import('../core/types.js').Item[]} */
    const items = [];
    for (let i = 0; i < n; i++) {
      items.push({
        id: i + 1,
        kind: /** @type {'gem'|'oil'} */ (i % 2 ? 'gem' : 'oil'),
        x: 1.5 + rnd() * (size - 3),
        y: 1.5 + rnd() * (size - 3),
        taken: false,
      });
    }
    const { rc } = makeRenderer(480, 240);
    const view = makeView(maze, {
      torches,
      items,
      player: { x: c, y: c, angle: 0 },
      exit: { x: 1, y: 1 },
      time: 1,
    });
    for (let i = 0; i < 90; i++) {
      view.time = 1 + i * 0.016;
      view.player.angle = i * 0.1;
      rc.render(view);
    }
    const t0 = performance.now();
    for (let i = 0; i < 150; i++) {
      view.time = 4 + i * 0.016;
      view.player.angle = i * 0.05;
      rc.render(view);
    }
    return { ms: (performance.now() - t0) / 150, lights: rc.stats().lights };
  }

  const small = measure(65);
  const huge = measure(513); // 263 k tiles, ~6 500 torches and ~6 500 items
  assert.equal(huge.lights, 8);
  assert.ok(
    huge.ms < small.ms * 2 + 1,
    `render cost must not track maze size: ${small.ms.toFixed(3)} ms at 65 tiles vs ` +
      `${huge.ms.toFixed(3)} ms at 513 tiles`,
  );
});

test('the sprite draw radius is where fog has already swallowed a billboard', () => {
  // `SPRITE_FAR` (~21 tiles) is derived from the fog curve rather than tuned: past it a sprite's
  // shade level truncates to 0, which *is* the fog colour the frame was cleared to. If that
  // derivation were wrong, items would pop out of existence in mid-corridor — so assert directly
  // that a ring of items sitting between the sprite radius and the wall radius (`FAR` = 30) leaves
  // the frame byte-identical. Items are used rather than torches because an item can never also be
  // a light, which keeps the comparison about culling alone.
  const size = 161;
  const maze = hall(size);
  const torches = scatterTorches(9, size, 43, (x, y) => Math.hypot(x - 80, y - 80) < 9);
  const player = { x: 80.5, y: 80.5, angle: 0.9 };
  const base = { torches, player, exit: { x: 1, y: 1 }, time: 6 };

  const a = makeRenderer(640, 360);
  a.rc.render(makeView(maze, base));
  const empty = a.read().slice();

  for (const radius of [22, 24, 27, 29]) {
    const r = makeRenderer(640, 360);
    r.rc.render(makeView(maze, { ...base, items: ringItems(400, 80.5, 80.5, radius) }));
    assert.deepEqual(r.read(), empty, `items at ${radius} tiles must be pure fog`);
  }

  // …and the radius is not so conservative that a sprite the player should see is dropped: one at
  // 18 tiles still changes the frame.
  const visible = makeRenderer(640, 360);
  visible.rc.render(makeView(maze, { ...base, items: ringItems(400, 80.5, 80.5, 18) }));
  assert.notDeepEqual(visible.read(), empty, 'items at 18 tiles must still be drawn');
});

// ── Modelled sconce orientation ─────────────────────────────────────────────────────────────────
// The sconce is a fan of pre-rendered views (`models.js`). The view must match where the eye stands:
// the cup sits out from the wall, so on screen it is always on the corridor side of the wall plate.
// Measured by splitting the art into its fire (flame + halo) and its iron, and comparing where on
// screen each part landed.

/**
 * Mean screen column the torch art painted, with only the texels `keep` accepts.
 * @param {import('../core/types.js').Maze} maze
 * @param {import('../core/types.js').Torch[]} torches
 * @param {{x:number, y:number, angle:number}} player
 * @param {(index:number) => boolean} keep
 * @returns {number}
 */
function torchPartColumn(maze, torches, player, keep) {
  const art = {
    ...textures,
    torch: textures.torch.map((t) => ({ ...t, indices: t.indices.map((c) => (keep(c) ? c : 0)) })),
  };
  const view = () => makeView(maze, { torches, player, exit: { x: 1, y: 1 }, time: 2, light: 0.9 });
  const withArt = fakeCanvas();
  const rc = createRaycaster(withArt.canvas, { textures: art });
  rc.resize(960, 540, 1);
  rc.render(view());
  const bare = fakeCanvas();
  const rcBare = createRaycaster(bare.canvas, { textures: noTorchArt });
  rcBare.resize(960, 540, 1);
  rcBare.render(view());
  const a = withArt.read();
  const b = bare.read();
  const w = rc.internalSize.w;
  const h = rc.internalSize.h;
  let sum = 0;
  let n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (a[y * w + x] !== b[y * w + x]) {
        sum += x;
        n++;
      }
    }
  }
  assert.ok(n > 30, `torch part should be on screen at ${JSON.stringify(player)} (${n} px)`);
  return sum / n;
}

test('the modelled sconce turns to match the eye: its cup stands out from the wall on screen', () => {
  const FIRE = new Set([C.fireDeep, C.fireEmber, C.fireMid, C.fireHot, C.fireCore]);
  const torches = [{ x: 7, y: 2, face: /** @type {1} */ (1) }];
  // From the west the wall (row 2, smaller y) is on screen-left, so the cup is right of the plate;
  // from the east the wall is on screen-right and the cup is left of it.
  const cases = [
    { player: { x: 5.6, y: 3.6, angle: -0.3 }, cupRight: true },
    { player: { x: 8.4, y: 3.6, angle: Math.PI + 0.3 }, cupRight: false },
  ];
  for (const { player, cupRight } of cases) {
    const fire = torchPartColumn(strip(true), torches, player, (c) => FIRE.has(c));
    const iron = torchPartColumn(strip(true), torches, player, (c) => c !== 0 && !FIRE.has(c));
    assert.ok(
      cupRight ? fire > iron + 2 : fire < iron - 2,
      `from ${JSON.stringify(player)} the flame (col ${fire.toFixed(1)}) should be ${cupRight ? 'right' : 'left'} of the plate (col ${iron.toFixed(1)})`,
    );
  }
});

test('the oil flask is a still image: it neither spins nor bobs off its shadow', () => {
  const maze = strip(false);
  const items = [{ id: 3, kind: /** @type {const} */ ('oil'), x: 7.5, y: 3.5, taken: false }];
  /** @param {number} time */
  const frame = (time) => {
    const view = makeView(maze, { items, player: { x: 7.5, y: 5.2, angle: -Math.PI / 2 }, time, light: 1 });
    const noOil = { ...textures, oil: textures.oil.map((t) => ({ ...t, indices: new Uint8Array(t.indices.length) })) };
    const shown = fakeCanvas();
    const rc = createRaycaster(shown.canvas, { textures });
    rc.resize(960, 540, 1);
    rc.render(view);
    const bare = fakeCanvas();
    const rcBare = createRaycaster(bare.canvas, { textures: noOil });
    rcBare.resize(960, 540, 1);
    rcBare.render(view);
    const a = shown.read();
    const b = bare.read();
    /** @type {number[]} */
    const painted = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) painted.push(i);
    return painted;
  };
  const first = frame(0.2);
  assert.ok(first.length > 400, 'the flask is on screen');
  // Across a spin period and a bob phase the flask covers exactly the same pixels (their colours
  // may breathe with the player's torch flicker).
  for (const t of [0.9, 1.7, 3.1]) assert.deepEqual(frame(t), first, `the flask moved at t=${t}`);
});


// ─── New Descent: enemies and the weapon (ARCHITECTURE.md §4.11) ─────────────────────────────
//
// These exist because the combat rendering shipped with no coverage at all, and the gap let a
// `healthText.get is not a function` crash reach a live build and throw 97 286 times in one run.
// Anything drawn only in one mode needs a test that enters that mode.

/** The combat art, painted once for this file. */
const combat = createCombatTextures(7);

/**
 * One enemy, in the pooled shape `combat.js` produces.
 * @param {Partial<import('../core/types.js').Enemy>} [over]
 * @returns {any}
 */
function foe(over = {}) {
  return {
    id: 0, kind: 'crawler', x: 3.5, y: 2.5, px: 3.5, py: 2.5, angle: Math.PI,
    hp: 30, hpMax: 30, st: 1, t: 0, cool: 0, anim: 0, lkx: 0, lky: 0,
    hunt: 0, hurt: 0, damage: 9, awake: true, poise: 0,
    // The Deep wave's fields (§4.13): a Gorger's prey, whether a Pilferer carries the torch.
    prey: -1, carry: false, back: -1, ...over,
  };
}

/** How many pixels of the frame differ between two reads. */
function diffCount(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

test('combat: an enemy is only drawn once the art is installed, and then it is', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });

  rc.render(view);
  const bare = read().slice();

  // With enemies but no art, nothing changes: a Classic session never receives a combat set.
  /** @type {any} */ (view).enemies = [foe()];
  rc.render(view);
  assert.equal(diffCount(bare, read()), 0, 'no art installed, nothing drawn');

  rc.setCombatTextures(combat);
  rc.render(view);
  assert.ok(diffCount(bare, read()) > 200, 'with the art installed the creature is on screen');

  // And forgetting the art puts it back exactly as it was.
  rc.setCombatTextures(null);
  rc.render(view);
  assert.equal(diffCount(bare, read()), 0, 'setCombatTextures(null) forgets it');
  rc.dispose();
});

test('combat: a cold kind takes none of the sconce amber, a warm one does (§4.13)', () => {
  // Isolated from the palettes: BOTH kinds are drawn with the crawler's frames, so the only thing
  // that differs is `ENEMY_ART[kind].warm`. The cold one must come out bluer under the same sconce.
  const maze = room();
  const { rc, read } = makeRenderer();
  const swapped = { ...combat };
  for (const kind of CREATURE_KINDS) swapped[kind] = combat.crawler;
  rc.setCombatTextures(swapped);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 }, torches: [{ x: 4, y: 2, face: 2 }] });

  /** Mean red-minus-blue of the pixels this enemy changed: how amber the creature reads. */
  const warmthOf = (kind) => {
    /** @type {any} */ (view).enemies = [];
    rc.render(view);
    const bare = read().slice();
    /** @type {any} */ (view).enemies = [foe({ kind })];
    rc.render(view);
    const px = read();
    let sum = 0;
    let n = 0;
    for (let i = 0; i < px.length; i++) {
      if (px[i] === bare[i]) continue;
      sum += ((px[i] >>> 0) & 0xff) - ((px[i] >>> 16) & 0xff); // little-endian: r − b
      n++;
    }
    assert.ok(n > 100, `${kind} drew enough pixels to measure (${n})`);
    return sum / n;
  };

  const cold = CREATURE_KINDS.filter((k) => !ENEMY_ART[k].warm);
  const warm = CREATURE_KINDS.filter((k) => ENEMY_ART[k].warm);
  assert.ok(cold.length > 0 && warm.length > 0, 'the art table has both a cold kind and a warm one');
  const coldest = Math.max(...cold.map(warmthOf));
  const warmest = Math.min(...warm.map(warmthOf));
  assert.ok(warmest > coldest + 2, `warm kinds read amber (${warmest.toFixed(1)}) against cold (${coldest.toFixed(1)})`);
  rc.setCombatTextures(combat);
  rc.dispose();
});

test('combat: remains stay on the cobbles for as long as the floor lasts (§4.13)', () => {
  // The inverse of what this test asserted before the Deep wave, and deliberately: a body is the
  // breadcrumb that says "I have been here", so it may never quietly disappear. The promise moved,
  // so the assertion moved with it rather than being deleted.
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  rc.render(view);
  const bare = read().slice();

  /** @type {any} */ (view).enemies = [foe({ st: 6, t: 0.2 })];
  rc.render(view);
  const fresh = diffCount(bare, read());
  assert.ok(fresh > 100, 'a fresh corpse is on the cobbles');

  // Minutes later — the sim pins `t` at CORPSE_SECONDS, but even a runaway timer must not erase it.
  /** @type {any} */ (view).enemies = [foe({ st: 6, t: 999 })];
  rc.render(view);
  const later = diffCount(bare, read());
  assert.ok(later > 100, `the body is still drawn long after it fell (${later} px)`);
  assert.ok(Math.abs(later - fresh) < fresh * 0.5, 'and it has settled, not shrunk away');
  rc.dispose();
});

/**
 * ## A motion streak is a record of a PATH, and the path is a curve
 *
 * The smear is stroked between the tip's position a few poses ago and where it is now. A cut turns
 * through ninety degrees in four poses, so the straight line between those two points cuts the
 * corner: measured off the tip table, by 11.6 card texels on the frame that connects and 14.7 on
 * the follow-through — 105 and 132 screen pixels at the card's shipped scale. The streak was drawn
 * beside the arc it is supposed to be the record of.
 *
 * Asserted on the drawn pixels, not on the table: every pixel the smear adds is measured against
 * both the chord and the polyline the point really walked, and the polyline has to fit better. A
 * test written against the table would pass on a renderer that ignored it.
 */
test('combat: the motion streak follows the arc the point took, not the chord across it', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  const frame = 8;
  /** @type {any} */ (view).weapon = { st: 3, frame, phase: 0.9, kick: 0, sweep: 0, sweepBack: 0 };
  rc.render(view);
  const noSmear = read().slice();
  assert.equal(rc.stats().smear, 0, 'a sword at rest reports no smear');
  /** @type {any} */ (view).weapon = { st: 2, frame, phase: 0.9, kick: 0, sweep: 0, sweepBack: 0 };
  rc.render(view);
  const withSmear = read();

  // Where the card sits, so a framebuffer pixel can be put back into card texels.
  const { w, h } = rc.internalSize;
  const scale = Math.max(2, Math.round(h / 84));
  const size = 64 * scale;
  const left = Math.round(w - size * 0.82);
  const top = Math.round(h - size * 0.95);

  const tips = combat.tips;
  const back = tips[frame - SMEAR_POSES];
  const head = tips[frame];
  /** Perpendicular distance from a card-space point to the segment a→b. */
  const segDist = (/** @type {any} */ a, /** @type {any} */ b, /** @type {number} */ x, /** @type {number} */ y) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((x - a.x) * dx + (y - a.y) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(x - (a.x + dx * t), y - (a.y + dy * t));
  };
  let n = 0;
  let chord = 0;
  let arc = 0;
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const i = py * w + px;
      if (noSmear[i] === withSmear[i]) continue;
      const cx = (px - left) / scale;
      const cy = (py - top) / scale;
      n++;
      chord += segDist(back, head, cx, cy);
      let best = Infinity;
      for (let k = frame - SMEAR_POSES; k < frame; k++) {
        const d = segDist(tips[k], tips[k + 1], cx, cy);
        if (d < best) best = d;
      }
      arc += best;
    }
  }
  // 80, not 300: the streak was thinned from a 6-texel slab to a ribbon, and the old floor was set
  // against the slab. A floor is there to catch a smear that vanished, not to pin its old width.
  assert.ok(n > 80, `only ${n} pixels of smear to measure`);
  assert.ok(
    arc / n < chord / n * 0.8,
    `the streak sits ${(arc / n).toFixed(1)} texels off the arc and ${(chord / n).toFixed(1)} off the chord between its ends: it is stroked across the corner, not round it`,
  );
  rc.dispose();
});

/**
 * ## A blur is a PARTIAL sample of the thing that made it
 *
 * Two things follow from that and the streak broke both.
 *
 * It was THICKER than the blade. Its half-width runs to 3.1 card texels at the head, so 6.2 across,
 * against a blade that is 7 texels at its widest and tapers to nothing at exactly the point the
 * streak comes off — and the dabs are axis-aligned squares, so what reached the screen was a
 * staircase-edged slab lying over the sword. Measured as area over path length: 2.6 texels thick.
 *
 * And it was BRIGHTER than the blade. Mean luma 218 against the sword's 86 — two and a half times
 * the object it is an afterimage of, drawn at the palette's brightest steel while the blade's own
 * body is three steps below it. An image of something moving cannot out-shine the thing.
 */
test('combat: the motion streak is thinner and dimmer than the blade that made it', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  const frame = 8;
  const { w, h } = rc.internalSize;
  const scale = Math.max(2, Math.round(h / 84));

  rc.render(view);
  const bare = read().slice();
  /** @type {any} */ (view).weapon = { st: 3, frame, phase: 0.9, kick: 0, sweep: 0, sweepBack: 0 };
  rc.render(view);
  const noSmear = read().slice();
  /** @type {any} */ (view).weapon = { st: 2, frame, phase: 0.9, kick: 0, sweep: 0, sweepBack: 0 };
  rc.render(view);
  const withSmear = read();

  const lum = (/** @type {number} */ v) => (v & 255) * 0.299 + ((v >> 8) & 255) * 0.587 + ((v >> 16) & 255) * 0.114;
  let streakN = 0;
  let streakL = 0;
  for (let i = 0; i < noSmear.length; i++) {
    if (noSmear[i] === withSmear[i]) continue;
    streakN++;
    streakL += lum(withSmear[i]);
  }
  let swordN = 0;
  let swordL = 0;
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === noSmear[i]) continue;
    swordN++;
    swordL += lum(noSmear[i]);
  }
  assert.ok(streakN > 80 && swordN > 800, `too little drawn to compare (streak ${streakN}, sword ${swordN})`);
  // …and the renderer says so too, which is the number `shot-deep.mjs` photographs the swing by.
  assert.ok(rc.stats().smear > 80, `the renderer reports ${rc.stats().smear} pixels of smear`);

  // Thickness: the area it covers over the length of the path it is stroked along. The streak is
  // half-stippled, so the pixels it paints are half of the region it covers.
  const tips = combat.tips;
  let path = 0;
  for (let k = frame - SMEAR_POSES; k < frame; k++) path += Math.hypot(tips[k + 1].x - tips[k].x, tips[k + 1].y - tips[k].y);
  const thickness = ((streakN * 2) / (scale * scale)) / path;
  assert.ok(thickness <= 1.8, `the streak is ${thickness.toFixed(1)} card texels thick — thicker than the point it comes off`);

  const streakLum = streakL / streakN;
  const swordLum = swordL / swordN;
  assert.ok(
    streakLum <= swordLum * 1.5,
    `the streak averages luma ${streakLum.toFixed(0)} against the sword's ${swordLum.toFixed(0)}: the afterimage outshines the blade`,
  );
  rc.dispose();
});

test('combat: a Pilferer carrying the torch draws a flame over it, and only while it carries', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  /** @type {any} */ (view).enemies = [foe({ kind: 'thief', carry: false })];
  rc.render(view);
  const empty = read().slice();

  /** @type {any} */ (view).enemies = [foe({ kind: 'thief', carry: true })];
  rc.render(view);
  const lit = diffCount(empty, read());
  assert.ok(lit > 30, `the carried torch adds pixels above the thief (${lit})`);

  // A dead carrier drops it: no flame floating over a corpse.
  /** @type {any} */ (view).enemies = [foe({ kind: 'thief', carry: true, st: 6, t: 2 })];
  rc.render(view);
  const deadPixels = read().slice();
  /** @type {any} */ (view).enemies = [foe({ kind: 'thief', carry: false, st: 6, t: 2 })];
  rc.render(view);
  assert.equal(diffCount(deadPixels, read()), 0, 'a fallen carrier draws no flame');
  rc.dispose();
});

test('combat: every kind in the art table draws ITS OWN art, and no two look alike', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  rc.render(view);
  const bare = read().slice();
  /** @type {Map<string, Uint32Array>} */
  const shots = new Map();
  // Derived from the art table, not a hand-written list: a fifth creature is covered the day it
  // exists, and an extraction that silently matched nothing would fail the floor assertion below.
  assert.ok(CREATURE_KINDS.length >= 4, 'the art table has every kind of §4.13');
  for (const kind of CREATURE_KINDS) {
    /** @type {any} */ (view).enemies = [foe({ kind })];
    rc.render(view);
    const px = read().slice();
    assert.ok(diffCount(bare, px) > 150, `${kind} is drawn`);
    shots.set(kind, px);
  }
  for (const a of CREATURE_KINDS) {
    for (const b of CREATURE_KINDS) {
      if (a >= b) continue;
      assert.ok(diffCount(shots.get(a), shots.get(b)) > 80, `${a} and ${b} do not look alike`);
    }
  }
  // …and each kind reads ITS OWN frame list, which "they look different" does not prove: every
  // kind also has its own card scale, so a renderer that drew one creature's art at four sizes
  // would pass the comparison above. Hand it a set whose frames are all the crawler's: every other
  // kind must change, or it was never looking up its own art.
  const swapped = { ...combat };
  for (const kind of CREATURE_KINDS) if (kind !== 'crawler') swapped[kind] = combat.crawler;
  rc.setCombatTextures(swapped);
  for (const kind of CREATURE_KINDS) {
    /** @type {any} */ (view).enemies = [foe({ kind })];
    rc.render(view);
    const moved = diffCount(shots.get(kind), read());
    if (kind === 'crawler') assert.equal(moved, 0, 'the crawler was not swapped and must not move');
    else assert.ok(moved > 80, `${kind} drew the crawler's frames (${moved} px changed)`);
  }
  rc.setCombatTextures(combat);
  rc.dispose();
});

test('breaks: opening a wall mid-level lets the light and the geometry through (§4.13)', () => {
  // A 7×7 room split by an interior wall, with a sconce on the far side: the player sees a dark
  // dead end. Break the wall — the way a pickaxe does, by writing the tile and appending its index
  // to `view.breaks` — and the frame must change, both because the corridor is open and because
  // the torch's BAKED visibility (which is per level) has to be forgotten.
  const width = 7;
  const height = 7;
  const tiles = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      tiles[y * width + x] = x === 0 || y === 0 || x === width - 1 || y === height - 1 ? 1 : 0;
    }
  }
  const wall = 3 * width + 3;
  for (let y = 1; y < height - 1; y++) tiles[y * width + 3] = 1; // a full partition at x = 3
  const maze = { width, height, cols: 3, rows: 3, tiles, start: { x: 1, y: 3 }, exit: { x: 5, y: 3 }, seed: 1 };

  const { rc, read } = makeRenderer();
  const view = makeView(maze, {
    player: { x: 1.5, y: 3.5, angle: 0 },
    // Mounted on the partition's far face, so it lights the far side only.
    torches: [{ x: 3, y: 3, face: 0 }],
  });
  /** @type {any} */ (view).breaks = [];
  rc.render(view);
  const shut = read().slice();

  // Two frames with nothing changed must be identical — otherwise the test below proves nothing.
  rc.render(view);
  assert.equal(diffCount(shut, read()), 0, 'a still frame is stable');

  // Open the tile WITHOUT telling the renderer. The geometry changes by itself — walls are read
  // from `tiles` every frame — so this is the frame a renderer that ignored `breaks` would draw.
  tiles[wall] = 0;
  rc.render(view);
  const geometryOnly = read().slice();
  assert.ok(diffCount(shut, geometryOnly) > 300, 'the opening itself is visible');

  // Now append the break, exactly as the pickaxe does. The only thing left that can change is what
  // the renderer CACHES per level: the sconce's baked visibility window, and the spatial indexes.
  /** @type {any} */ (view).breaks = [wall];
  rc.render(view);
  const lit = diffCount(geometryOnly, read());
  assert.ok(lit > 40, `the torch's baked visibility was forgotten, so its light reaches through (${lit} px)`);
  rc.dispose();
});

test('items: a pickaxe on the floor is drawn, and an unknown kind is not (§4.13)', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  /** @type {any} */ (view).items = [];
  rc.render(view);
  const bare = read().slice();

  /** @type {any} */ (view).items = [{ id: 0, kind: 'pick', x: 3.2, y: 2.5, taken: false }];
  rc.render(view);
  const drawn = diffCount(bare, read());
  assert.ok(drawn > 60, `the pickaxe is on the cobbles (${drawn} px)`);

  /** The lowest screen row this item painted — where its feet are. @param {any} item */
  const footRow = (item) => {
    /** @type {any} */ (view).items = [];
    rc.render(view);
    const off = read().slice();
    /** @type {any} */ (view).items = [item];
    rc.render(view);
    const px = read();
    const w = 960 / 2; // the framebuffer is half the css width; only the row index matters
    let low = -1;
    for (let i = 0; i < px.length; i++) if (px[i] !== off[i]) low = Math.max(low, Math.floor(i / w));
    return low;
  };
  // A pickaxe and a map scroll on the same tile must REST ON THE SAME FLOOR, whatever their cards'
  // heights: both offsets come from the one formula (§4.5). A hovering or buried item is the exact
  // defect that formula exists to prevent, and it is invisible in a "did it draw" check.
  const pickFoot = footRow({ id: 0, kind: 'pick', x: 3.2, y: 2.5, taken: false });
  const scrollFoot = footRow({ id: 0, kind: 'map', x: 3.2, y: 2.5, taken: false });
  assert.ok(Math.abs(pickFoot - scrollFoot) <= 2, `the pickaxe stands on the floor (row ${pickFoot} vs the scroll's ${scrollFoot})`);

  // Taken, and unknown, both draw nothing — an unknown kind must never borrow another's art.
  /** @type {any} */ (view).items = [{ id: 0, kind: 'pick', x: 3.2, y: 2.5, taken: true }];
  rc.render(view);
  assert.equal(diffCount(bare, read()), 0, 'a taken pickaxe is gone');
  /** @type {any} */ (view).items = [{ id: 0, kind: 'lantern', x: 3.2, y: 2.5, taken: false }];
  rc.render(view);
  assert.equal(diffCount(bare, read()), 0, 'an unknown kind draws nothing');
  rc.dispose();
});

test('combat: the two creatures draw differently, and both read against the wall', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  rc.render(view);
  const bare = read().slice();

  /** @type {any} */ (view).enemies = [foe({ kind: 'crawler' })];
  rc.render(view);
  const crawler = read().slice();
  /** @type {any} */ (view).enemies = [foe({ kind: 'wraith' })];
  rc.render(view);
  const wraith = read().slice();

  assert.ok(diffCount(bare, crawler) > 200, 'the crawler is visible');
  assert.ok(diffCount(bare, wraith) > 200, 'the wraith is visible');
  assert.ok(diffCount(crawler, wraith) > 200, 'and they are not the same picture');
  rc.dispose();
});

test('combat: the weapon draws only when the view asks for it, and every pose is safe', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } });
  rc.render(view);
  const bare = read().slice();

  /** @type {any} */ (view).weapon = { st: 0, frame: 0, phase: 0, kick: 0, sweep: 0 };
  rc.render(view);
  assert.ok(diffCount(bare, read()) > 150, 'the sword is in the frame');

  // Every frame of the swing, plus values a malformed view could carry. None may throw, and none
  // may leave the blit reading off the end of a texture.
  for (const w of [
    { st: 1, frame: 2, phase: 0.5, kick: -0.45, sweep: 0 },
    { st: 2, frame: 3, phase: 0.2, kick: 1, sweep: 0.4 },
    { st: 2, frame: 4, phase: 0.9, kick: 1, sweep: 1 },
    { st: 3, frame: 7, phase: 0.8, kick: 0.2, sweep: 0.1 },
    { st: 0, frame: 999, phase: 0, kick: 99, sweep: 99 },
    { st: 0, frame: -5, phase: 0, kick: -99, sweep: -99 },
    { st: 0, frame: NaN, phase: NaN, kick: NaN, sweep: NaN },
  ]) {
    /** @type {any} */ (view).weapon = w;
    rc.render(view);
    assert.ok(read().length > 0);
  }

  /** @type {any} */ (view).weapon = null;
  rc.render(view);
  assert.equal(diffCount(bare, read()), 0, 'a null weapon draws nothing at all');
  rc.dispose();
});

test('combat: the hand is in frame, and the smear follows the card across the cut', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } });
  const { w, h } = rc.internalSize;
  const scale = Math.max(2, Math.round(h / 84));

  // 1. A first-person weapon needs a hand under it or it is an object floating in the corner. The
  //    gauntlet lives in the sword card's LAST rows — rows 36-63 of 64 — which is exactly the part
  //    the bottom of the framebuffer eats, so this is a question about the card's ANCHOR. Measured,
  //    not judged: at the first anchor 75% of the rest pose reached the screen and only 24% of its
  //    gauntlet texels did, so what the player got was a quarter of a hand. Counting the pixels the
  //    weapon pass actually changes answers it without knowing the anchor constant.
  /** @type {any} */ (view).weapon = null;
  rc.render(view);
  const bare = read().slice();
  /** @type {any} */ (view).weapon = { st: 0, frame: 0, phase: 0, kick: 0, sweep: 0, sweepBack: 0 };
  rc.render(view);
  const now = read();
  let drawn = 0;
  for (let i = 0; i < bare.length; i++) if (bare[i] !== now[i]) drawn++;
  let texels = 0;
  for (const v of combat.sword[0].indices) if (v !== 0) texels++;
  const onscreen = drawn / (texels * scale * scale);
  assert.ok(onscreen > 0.88, `only ${(onscreen * 100) | 0}% of the rest pose reached the screen: the hand is cropped off`);

  // 2. The motion smear strokes the tip's path in CARD space while the card slides across the
  //    screen underneath it. Told the card never moved (`sweepBack === sweep`) the trail is stroked
  //    on top of itself; told how far it travelled, the trail reaches back across the screen after
  //    it. The difference is how far LEFT of the blade the streak's pixels reach, and getting it
  //    wrong is what made the smear read as a white cloud beside the sword rather than as something
  //    coming off its point.
  //    Measured as the difference BETWEEN the two renders, not as each one's rightmost changed
  //    pixel. The rightmost pixel is the sword's own — the blade and the wrist reach the card's
  //    right edge on the follow-through — so once the poses stopped being foreshortened the two
  //    renders reported the same 402 and the assertion went red on a change that had nothing to do
  //    with the trail. Everything the two renders disagree about is trail, and nothing else is.
  const painted = (/** @type {number} */ sweepBack) => {
    /** @type {any} */ (view).weapon = { st: 2, frame: 8, phase: 0.9, kick: 1, sweep: 0.94, sweepBack };
    rc.render(view);
    const buf = read();
    const set = new Set();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) if (buf[y * w + x] !== bare[y * w + x]) set.add(y * w + x);
    }
    return set;
  };
  const still = painted(0.94); // told the card has always been here
  const moved = painted(0); // …and the truth: it began the cut a third of a card-width to the RIGHT
  const meanX = (/** @type {Set<number>} */ a, /** @type {Set<number>} */ b) => {
    let sum = 0;
    let n = 0;
    for (const i of a) {
      if (b.has(i)) continue;
      sum += i % w;
      n++;
    }
    return { x: n === 0 ? -1 : sum / n, n };
  };
  const onlyMoved = meanX(moved, still);
  const onlyStill = meanX(still, moved);
  assert.ok(onlyMoved.n > 40 && onlyStill.n > 40, `the two renders differ by only ${onlyMoved.n}/${onlyStill.n} pixels: the card's travel changes nothing`);
  assert.ok(
    onlyMoved.x > onlyStill.x + 4,
    `undoing the card's travel puts the trail at x ${onlyMoved.x.toFixed(0)} and leaving it puts it at ${onlyStill.x.toFixed(0)}: the trail does not follow the card`,
  );
  rc.dispose();
});

test('breaks: the floor of a knocked-out tile wears its rubble, and no other floor moves', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  const view = makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } });

  /** @type {any} */ (view).breaks = [];
  rc.render(view);
  const clean = read().slice();

  // A FLOOR tile the player is looking straight at. `room()`'s outer ring is wall, and the flats
  // pass never draws a wall tile's floor — aimed at one, this test reported 0 changed pixels and
  // was measuring its own scene rather than the feature.
  const tx = 3;
  const ty = 2;
  assert.equal(maze.tiles[ty * maze.width + tx], 0, 'the tile under test is floor');
  /** @type {any} */ (view).breaks = [ty * maze.width + tx];
  rc.render(view);
  const broken = read();
  let moved = 0;
  for (let i = 0; i < clean.length; i++) if (clean[i] !== broken[i]) moved++;
  assert.ok(moved > 200, `a broken tile changed only ${moved} pixels: the floor shows no sign a wall stood there`);

  // …and it is the TILE that changed, not the pass. A break must not repaint floor the player has
  // not touched: the hash picks its variant by index, so a fourth variant leaking into that draw
  // would repaint every dungeon, and nothing in a screenshot of one corridor would say so.
  /** @type {any} */ (view).breaks = [0];
  rc.render(view);
  const elsewhere = read();
  let bled = 0;
  for (let i = 0; i < clean.length; i++) if (clean[i] !== elsewhere[i]) bled++;
  assert.equal(bled, 0, `breaking a tile out of sight moved ${bled} pixels`);
  rc.dispose();
});

test('combat: a dig puts the PICKAXE on the card, not the sword (§4.13)', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } });

  /** @type {any} */ (view).weapon = null;
  rc.render(view);
  const bare = read().slice();

  const shoot = (/** @type {any} */ weapon) => {
    /** @type {any} */ (view).weapon = weapon;
    rc.render(view);
    const buf = read();
    let n = 0;
    for (let i = 0; i < bare.length; i++) if (bare[i] !== buf[i]) n++;
    return { pixels: n, frame: buf.slice() };
  };

  // The whole point of the feature: before it, a dig showed the SWORD while a wall vanished ahead,
  // which is a hole opening by magic. So the assertion is not "something was drawn" — it is that
  // what was drawn is a DIFFERENT PICTURE from the sword at the same moment of the same swing.
  const sword = shoot({ st: 2, frame: 6, phase: 0.5, kick: 1, sweep: 0, sweepBack: 0, tool: 'sword' });
  const pick = shoot({ st: 2, frame: 6, phase: 0.5, kick: 1, sweep: 0, sweepBack: 0, tool: 'pick' });
  assert.ok(pick.pixels > 400, `the pickaxe drew only ${pick.pixels} pixels`);
  let differ = 0;
  for (let i = 0; i < sword.frame.length; i++) if (sword.frame[i] !== pick.frame[i]) differ++;
  assert.ok(differ > pick.pixels * 0.5, `the dig frame is ${differ} pixels from the sword frame: it is the same tool`);

  // The stroke CROSSES the view. The wall a dig breaks is dead ahead, at the middle of the screen,
  // and with the card parked where it rests the head came down at 82% of the screen's width while
  // the hole opened at 50% — the tool and its effect in two different places. Measured as how far
  // left the blow's pixels reach against the raised pose's.
  const reachLeft = (/** @type {any} */ weapon) => {
    /** @type {any} */ (view).weapon = weapon;
    rc.render(view);
    const buf = read();
    const { w, h } = rc.internalSize;
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) if (buf[y * w + x] !== bare[y * w + x]) return x / w;
    }
    return 1;
  };
  const raised = reachLeft({ st: 2, frame: 0, phase: 0.06, kick: 0.1, sweep: 0.16, sweepBack: 0.16, tool: 'pick' });
  const blow = reachLeft({ st: 2, frame: 4, phase: 0.56, kick: 1, sweep: 0.78, sweepBack: 0.78, tool: 'pick' });
  assert.ok(blow < raised - 0.12, `the blow reaches to ${(blow * 100) | 0}% of the width and the raised pose to ${(raised * 100) | 0}%: the stroke does not cross the view`);

  // …and an unknown tool falls back to the sword rather than drawing nothing: a weapon view from an
  // older save or a misspelled string must not leave the player's hands empty.
  const odd = shoot({ st: 2, frame: 6, phase: 0.5, kick: 1, sweep: 0, sweepBack: 0, tool: 'trebuchet' });
  let vsSword = 0;
  for (let i = 0; i < sword.frame.length; i++) if (sword.frame[i] !== odd.frame[i]) vsSword++;
  assert.equal(vsSword, 0, 'an unknown tool draws the sword');
  rc.dispose();
});

test('combat: stats().weapon reports the pose that actually reached the framebuffer', () => {
  const maze = room();
  const { rc, read } = makeRenderer();
  const view = makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } });

  // No combat textures installed yet: nothing to blit, and the stat must say so rather than lie
  // about a pose. A shot harness reads this to prove the sword was DRAWN (CLAUDE.md).
  /** @type {any} */ (view).weapon = { st: 2, frame: 5, phase: 0.5, kick: 1, sweep: 0.5 };
  rc.render(view);
  assert.equal(rc.stats().weapon, -1, 'no sword textures -> no pose drawn');

  rc.setCombatTextures(combat);
  for (const frame of [0, 3, 7, 13]) {
    /** @type {any} */ (view).weapon = { st: 2, frame, phase: 0.5, kick: 1, sweep: 0.5 };
    rc.render(view);
    assert.equal(rc.stats().weapon, frame, `pose ${frame} is the pose reported`);
  }

  // Out-of-range poses are clamped by the blit, and the stat reports the CLAMPED pose — the one
  // whose texels are on the screen — not the one the view asked for.
  /** @type {any} */ (view).weapon = { st: 0, frame: 999, phase: 0, kick: 0, sweep: 0 };
  rc.render(view);
  assert.equal(rc.stats().weapon, SWORD_FRAMES - 1, 'a frame past the end reports the last pose');

  /** @type {any} */ (view).weapon = null;
  rc.render(view);
  assert.equal(rc.stats().weapon, -1, 'a null weapon reports no pose');
  assert.ok(read().length > 0);
  rc.dispose();
});

/** Heap after a forced collection, or -1 when no `gc()` handle is available. */
function gcHeap() {
  const g = getGc();
  if (g === null) return -1;
  g();
  g();
  return process.memoryUsage().heapUsed;
}

test('combat: the enemy pass allocates nothing per frame once it has run once', () => {
  const maze = room();
  const { rc } = makeRenderer();
  rc.setCombatTextures(combat);
  const enemies = [];
  for (let i = 0; i < 40; i++) enemies.push(foe({ id: i, x: 1.2 + (i % 3) * 0.9, y: 1.2 + (i % 3) * 0.9 }));
  const view = makeView(maze, { player: { x: 2.5, y: 2.5, angle: 0 } });
  /** @type {any} */ (view).enemies = enemies;
  /** @type {any} */ (view).weapon = { st: 2, frame: 3, phase: 0.5, kick: 1, sweep: 0.5 };

  // Warm up: the spatial index allocates to its high-water mark on the first build, and never after.
  for (let i = 0; i < 40; i++) rc.render(view);
  const before = gcHeap();
  if (before < 0) {
    // No `gc()` handle on this runtime: skip rather than assert on unforced heap noise.
    rc.dispose();
    return;
  }
  for (let i = 0; i < 400; i++) {
    view.time += 1 / 60;
    rc.render(view);
  }
  const grew = gcHeap() - before;
  // 400 frames of 40 enemies. The index is rebuilt EVERY frame here (§4.11), which is only legal
  // because the population is capped — so this is the test that the rebuild really is free.
  assert.ok(grew < 200 * 1024, `enemy rendering grew the heap by ${(grew / 1024).toFixed(1)} kB over 400 frames`);
  rc.dispose();
});

/**
 * ## A blur is ONE EXPOSURE, and an exposure cannot double back over itself
 *
 * The trail was stroked along a fixed window of `SMEAR_POSES` poses whatever those poses were
 * doing — and the swing reverses direction twice. Measured off the real tip table: the wind-up
 * turning into the cut is a **172°** fold (tips 3→4→5) and the cut turning into the recovery is
 * **162°** (tips 7→8→9). On those frames the stroke ran out along the path and came straight back
 * over itself, which is what put a hooked "V" of dabs at the left edge of the card with no blade
 * anywhere near it.
 *
 * Asserted over every pose the trail is ever drawn on, derived from the pose lists rather than
 * from a hand-picked frame: the fold arrives at the two frames nobody transcribes.
 */
test('combat: the motion streak never folds back over itself', () => {
  const tips = combat.tips;
  const outX = new Float64Array(SMEAR_POSES + 2);
  const outY = new Float64Array(SMEAR_POSES + 2);
  let worst = { deg: 0, frame: -1 };
  let sawSomething = 0;
  for (let frame = 0; frame < tips.length; frame++) {
    const n = smearPath(tips, frame, tips[frame].x, tips[frame].y, outX, outY);
    assert.ok(n >= 1, `frame ${frame}: the path is never empty`);
    if (n >= 2) sawSomething++;
    for (let i = 2; i < n; i++) {
      const ax = outX[i - 1] - outX[i - 2];
      const ay = outY[i - 1] - outY[i - 2];
      const bx = outX[i] - outX[i - 1];
      const by = outY[i] - outY[i - 1];
      const la = Math.hypot(ax, ay);
      const lb = Math.hypot(bx, by);
      if (la < 0.5 || lb < 0.5) continue;
      const deg = (180 / Math.PI) * Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb))));
      if (deg > worst.deg) worst = { deg, frame };
    }
  }
  // A floor on the sample, so a builder that made `smearPath` return one point for everything
  // could not pass this vacuously — nothing folds if nothing is drawn.
  assert.ok(sawSomething >= 8, `only ${sawSomething} poses produced a path of two points or more`);
  assert.ok(worst.deg <= 115, `the trail turns ${worst.deg.toFixed(0)}° at pose ${worst.frame}; a blur cannot fold back`);

  // …and wherever it starts, the stroke ENDS AT THE POINT. The head is interpolated between two
  // poses, so it is the one part of the path that is not in the tip table, and a builder that
  // dropped it would leave the streak stopping short of the blade by up to a whole pose — which is
  // the detached-cloud defect the trail has already been fixed for twice.
  for (let frame = 1; frame < tips.length - 1; frame++) {
    const hx = tips[frame].x + (tips[frame + 1].x - tips[frame].x) * 0.5;
    const hy = tips[frame].y + (tips[frame + 1].y - tips[frame].y) * 0.5;
    const n = smearPath(tips, frame, hx, hy, outX, outY);
    assert.ok(
      Math.abs(outX[n - 1] - hx) < 1e-6 && Math.abs(outY[n - 1] - hy) < 1e-6,
      `pose ${frame}: the stroke ends at (${outX[n - 1]}, ${outY[n - 1]}), not at the point (${hx}, ${hy})`,
    );
  }
});

/**
 * ## A trail is a record of SPEED, and this one was a fixed-length decoration
 *
 * Its drawn length used to vary by 29% across the eleven frames that carry it while the tip's own
 * speed varied by 105% — so on the recovery frames a blade moving 3.4 framebuffer pixels per step
 * still drew a 33.7-texel speed streak, about ten texels of trail for every pixel the point
 * actually moved. Clipping at the fold couples the two for free: a slowing blade curls its path
 * back, so the stroke that stops at the fold gets shorter exactly when the blade stops moving.
 *
 * The claim is per POSE, not pooled: the player sees one frame at a time, so the worst frame is
 * the one the promise is about.
 */
test('combat: the streak is a record of speed — a near-still blade draws a short trail', () => {
  const tips = combat.tips;
  const outX = new Float64Array(SMEAR_POSES + 2);
  const outY = new Float64Array(SMEAR_POSES + 2);
  const len = (n) => {
    let L = 0;
    for (let i = 1; i < n; i++) L += Math.hypot(outX[i] - outX[i - 1], outY[i] - outY[i - 1]);
    return L;
  };
  /** How far the point moved between the pose before this one and this one. */
  const stepOf = (f) => (f <= 0 ? 0 : Math.hypot(tips[f].x - tips[f - 1].x, tips[f].y - tips[f - 1].y));
  let worst = { ratio: 0, frame: -1 };
  let fastest = { len: 0, frame: -1 };
  for (let frame = 1; frame < tips.length; frame++) {
    const L = len(smearPath(tips, frame, tips[frame].x, tips[frame].y, outX, outY));
    const moved = stepOf(frame);
    if (moved > 12 && L > fastest.len) fastest = { len: L, frame };
    // Only the poses that barely moved: a fast pose is ALLOWED a long trail, that is the point.
    if (moved > 6) continue;
    const ratio = L / Math.max(0.5, moved);
    if (ratio > worst.ratio) worst = { ratio, frame };
  }
  assert.ok(fastest.frame >= 0, 'the swing has at least one genuinely fast pose to compare against');
  // Derived from what the geometry can achieve, not from the number that was wrong: the trail
  // reaches back at most `SMEAR_POSES` poses, so on a pose that moved d texels an honest stroke is
  // at most a few multiples of d. 6:1 leaves room for a pose whose predecessor moved further
  // without licensing the 10:1 the unclipped window produced.
  assert.ok(worst.ratio <= 6, `pose ${worst.frame} draws ${worst.ratio.toFixed(1)} texels of trail per texel of motion`);
  // …and the fast poses must still get a long one, or "short trails" is satisfied by no trail.
  assert.ok(fastest.len >= 25, `the fastest pose only draws ${fastest.len.toFixed(1)} texels of trail`);
});

/**
 * ## The trail must DISSIPATE, not be switched off
 *
 * It was drawn at full strength for the first 35% of the recovery and at nothing thereafter, so
 * between two consecutive frames it went from ~750 framebuffer pixels to zero. The eye is very good
 * at the moment something stops existing and much less good at something getting dimmer, so the
 * pop read as a dropped frame.
 *
 * Measured on the drawn pixels rather than on the constant, because a fade written into a number
 * and not into the dabs is a comment.
 */
test('combat: the motion streak fades out instead of vanishing between two frames', () => {
  const maze = room();
  const { rc } = makeRenderer();
  rc.setCombatTextures(combat);
  const view = makeView(maze, { player: { x: 1.5, y: 2.5, angle: 0 } });
  const frame = 9;
  /** Smear pixels drawn at one point of the recovery's trail window. */
  const at = (phase) => {
    /** @type {any} */ (view).weapon = { st: 3, frame, phase, kick: 0, sweep: 0, sweepBack: 0 };
    rc.render(view);
    return rc.stats().smear;
  };
  const early = at(0.02);
  assert.ok(early > 40, `the trail is drawn early in the recovery (${early} px)`);
  // Walked in PHASE, which is the only clock the renderer has: it is handed `weapon.phase` and has
  // no idea how many seconds a recovery lasts (that number lives in `state/balance.js`, which a
  // renderer test may not reach for). So the claim is about the SHAPE of the curve, stated in
  // phase, and it holds at any recovery length.
  const curve = [];
  for (let k = 0; k <= 100; k++) curve.push({ phase: k / 100, px: at(k / 100) });
  const peak = Math.max(...curve.map((c) => c.px));
  const drawn = curve.filter((c) => c.px > 0);
  const lastDrawn = drawn[drawn.length - 1];

  assert.equal(at(0.999), 0, 'the trail is gone by the end of the recovery');
  assert.ok(peak > 200, `the trail has a real peak to fade from (${peak} px)`);

  // THE ANTI-POP ASSERTION. Before the fade, the last phase that drew a trail drew ALL of it —
  // ~750 px at one phase and 0 at the next. The last thing on screen has to be a remnant.
  assert.ok(
    lastDrawn.px < peak * 0.1,
    `the last trail drawn is ${lastDrawn.px} px against a peak of ${peak} (at phase ${lastDrawn.phase})`,
  );

  // …and once it has begun to go, it only ever goes. The start of the fade is found from the curve
  // rather than transcribed from the renderer's constant — a gate that hard-codes where the fade
  // begins stops describing it the moment the window moves.
  const fadeStart = curve.findIndex((c) => c.px > 0 && c.px < peak * 0.95);
  assert.ok(fadeStart > 0, 'the trail spends some of the window at full strength before it fades');
  for (let k = fadeStart + 1; k < curve.length; k++) {
    assert.ok(
      curve[k].px <= curve[k - 1].px,
      `the trail grew back at phase ${curve[k].phase} (${curve[k - 1].px} → ${curve[k].px})`,
    );
  }
  // The flat part before the fade is allowed its sub-1% wobble — the head interpolates toward the
  // next pose within a single frame, so the streak genuinely lengthens as the blade travels.
  rc.dispose();
});
