// @ts-check
/**
 * @file The Deep wave's three special walls, **derived** from a tileset's own masonry
 * (ARCHITECTURE.md §4.13): a cracked wall that hides a secret chamber, the same wall one sword blow
 * later, and a wall set with steel spikes.
 *
 * Derived rather than painted, on purpose. There are seven tilesets and each has its own stone, its
 * own palette block and its own course table; three hand-painted specials per set would be
 * twenty-one paintings to keep seamless against eighty-four ordinary variants. Instead
 * `deriveWallFx` takes a set's `wall[0]` and *damages* it: every texel it changes is looked up
 * through a palette-nearest darken/lighten table, so the result is on-palette by construction and
 * wears whatever stone it was handed.
 *
 * ## Invariants (all asserted by `wallfx.test.mjs`)
 * - **Never palette index 0** — a wall texel that is the transparency key is a hole in the world.
 * - **Never a glow colour that was not already there** — a darkened brick that landed on a lava
 *   index would shine out of the dark (`PALETTE_GLOW`).
 * - **The outer `SEAM_COLS` texel columns are untouched**, so a special wall still meets every
 *   ordinary variant at a tile seam (§4.5: variants share their structure along the tile edges).
 * - Deterministic for a given `(wall, seed)`, Node-safe, no DOM.
 *
 * Imports `palette.js` and `src/core/rng.js` only — deliberately **not** `textures.js`, which
 * imports this file: a cycle between the two would make evaluation order part of the contract.
 */

import { createRng } from '../core/rng.js';
import { PALETTE, PALETTE_GLOW, PALETTE_RGB, PALETTE_SIZE, RAMPS } from './palette.js';

/** @typedef {import('./textures.js').Texture} Texture */
/** @typedef {import('../core/rng.js').Rng} Rng */

/**
 * The three derived walls.
 * @typedef {Object} WallFx
 * @property {Texture} cracked    `TILE.CRACKED`: a branching fracture through the masonry
 * @property {Texture} crumbling  `TILE.CRUMBLING`: the same fracture, wider, with knocked-out pits
 * @property {Texture} spiked     `TILE.SPIKED`: the wall a step darker, set with rows of steel cones
 */

const S = 64;
const AREA = S * S;

/**
 * Texel columns at each edge that no effect may touch. Three, because the widest edge structure any
 * tileset shares between its variants is a two-texel head joint plus its bevel.
 */
export const SEAM_COLS = 3;

/** First and last texel column an effect may write. */
const X_MIN = SEAM_COLS;
const X_MAX = S - 1 - SEAM_COLS;

// ─── Palette-nearest tone tables ─────────────────────────────────────────────────────────────

/**
 * Perceptual-ish luminance of a palette entry, 0..255 (the weights `nearestIndex` uses).
 * @param {number} i palette index
 * @returns {number}
 */
function luma(i) {
  return PALETTE_RGB[i * 3] * 0.3 + PALETTE_RGB[i * 3 + 1] * 0.59 + PALETTE_RGB[i * 3 + 2] * 0.11;
}

/**
 * Build a 256-entry table mapping every palette index to the palette colour nearest its RGB scaled
 * by `k` — a *tone step* that stays on the palette.
 *
 * Two rules beyond plain nearest-colour, both of which the plain version got wrong:
 * - the result must actually move: with a sparse palette `0.75 × c` is often nearest to `c` itself,
 *   and a crack painted in the colour of the stone it crosses is not a crack. So candidates are
 *   limited to colours strictly darker (`k < 1`) or strictly lighter (`k > 1`) than the source, and
 *   only when there are none does the source map to itself;
 * - the result is never a glow colour (unless it is the source): a self-lit texel in the middle of
 *   a brick shines out of the dark like an eye.
 * Index 0 maps to index 1's tone rather than to itself, so no table can ever emit the key.
 * @param {number} k RGB scale; below 1 darkens, above 1 lightens
 * @returns {Uint8Array}
 */
function toneTable(k) {
  return tintTable(k, k, k);
}

/**
 * The same table, with a scale per channel, so an effect can WARM or cool a surface as well as
 * darken it. `toneTable(k)` is this with the three scales equal.
 *
 * Rust is the reason it exists: a rust stain on sandstone is not sandstone one step darker, it is
 * sandstone pulled toward orange, and a purely-darker table produced a grey smudge that read as
 * more shadow. The luma-direction filter uses the MEAN scale, so a warm-dark tint still refuses to
 * pick a lighter colour than it started from.
 * @param {number} kr @param {number} kg @param {number} kb per-channel RGB scales
 * @returns {Uint8Array}
 */
function tintTable(kr, kg, kb) {
  const k = (kr + kg + kb) / 3;
  // A pure tone step must stay monotone — `shade` over `dark` over `deep` is what gives a crack its
  // depth, and a step that could pick a LIGHTER colour would flatten it. A hue shift must not: rust
  // over an already-shadowed texel has nowhere darker to go, so a strictly-darker rule made it a
  // no-op and every stain that landed in a spike's shadow silently vanished. A tint may therefore
  // hold its luma; it still may not brighten.
  const monotone = kr === kg && kg === kb;
  const lut = new Uint8Array(256);
  for (let src = 0; src < 256; src++) {
    const from = src > 0 && src < PALETTE_SIZE ? src : 1;
    const r = Math.min(255, PALETTE_RGB[from * 3] * kr);
    const g = Math.min(255, PALETTE_RGB[from * 3 + 1] * kg);
    const b = Math.min(255, PALETTE_RGB[from * 3 + 2] * kb);
    const l0 = luma(from);
    let best = from;
    let bestD = Infinity;
    for (let i = 1; i < PALETTE_SIZE; i++) {
      if (PALETTE_GLOW[i] === 1) continue;
      const l = luma(i);
      if (k < 1 ? l > (monotone ? l0 - 1 : l0 * 1.02) : l <= l0) continue;
      const dr = r - PALETTE_RGB[i * 3];
      const dg = g - PALETTE_RGB[i * 3 + 1];
      const db = b - PALETTE_RGB[i * 3 + 2];
      const d = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    lut[src] = best;
  }
  return lut;
}

/** Built once, on first use: the four tone steps every effect shares. */
/** @type {{shade:Uint8Array, dark:Uint8Array, deep:Uint8Array, lip:Uint8Array, rust:Uint8Array}|null} */
let tones = null;

/**
 * @returns {{shade:Uint8Array, dark:Uint8Array, deep:Uint8Array, lip:Uint8Array, rust:Uint8Array}}
 */
function toneTables() {
  if (tones === null) {
    tones = {
      shade: toneTable(0.75), // the shoulder of a crack; the whole course behind the spikes
      dark: toneTable(0.5), // inside the fracture
      deep: toneTable(0.25), // the bottom of it, and a knocked-out pit
      lip: toneTable(1.3), // the lit edge on the far side, which is what gives the crack depth
      rust: tintTable(0.82, 0.46, 0.26), // the stain wet iron leaves running down the stone
    };
  }
  return tones;
}

// ─── The fracture ────────────────────────────────────────────────────────────────────────────

/**
 * Stamp a soft disc of "damage depth" into a field, keeping the deepest value.
 * @param {Float32Array} field
 * @param {number} cx @param {number} cy centre, texels
 * @param {number} r radius, texels
 * @param {number} depth 0..1 at the centre
 * @returns {void}
 */
function stamp(field, cx, cy, r, depth) {
  const x0 = Math.max(X_MIN, Math.floor(cx - r));
  const x1 = Math.min(X_MAX - 1, Math.ceil(cx + r)); // one column spare for the lit lip
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(S - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const d = Math.sqrt(dx * dx + dy * dy) / r;
      if (d > 1) continue;
      const v = depth * (1 - d * d * 0.75);
      const i = (y << 6) | x;
      if (v > field[i]) field[i] = v;
    }
  }
}

/**
 * Walk one jagged fracture across the field: straight runs of a few texels joined at sharp angles,
 * which is what a crack through stone looks like (a smooth random walk reads as a vine).
 *
 * The main path and the branches draw from **separate** streams, so asking for more branches never
 * moves the main path: `crumbling` is visibly the *same* crack as `cracked`, further gone.
 * @param {Float32Array} field
 * @param {Rng} path stream for this path's own shape
 * @param {Rng} twigs stream that decides and shapes the branches
 * @param {number} x @param {number} y start
 * @param {number} heading radians; the run deviates around it
 * @param {number} length texels
 * @param {number} width radius at the start; tapers to a hair
 * @param {number} branches how many more levels of branch may leave this path
 * @param {number} branchChance 0..1 per joint
 * @returns {void}
 */
function fracture(field, path, twigs, x, y, heading, length, width, branches, branchChance) {
  let done = 0;
  while (done < length) {
    const run = 4 + path.int(6);
    const dir = heading + path.range(-0.85, 0.85);
    const dx = Math.cos(dir);
    const dy = Math.sin(dir);
    for (let k = 0; k < run && done < length; k++, done++) {
      x += dx;
      y += dy;
      // Held inside the writable columns: a crack that reaches the seam is cut off by it.
      if (x < X_MIN + 3) x = X_MIN + 3;
      else if (x > X_MAX - 4) x = X_MAX - 4;
      if (y < 0 || y > S - 1) return;
      const taper = 1 - (done / length) * 0.7;
      stamp(field, x, y, Math.max(0.75, width * taper), 1);
    }
    if (branches <= 0) continue;
    // One child stream PER JOINT, keyed by how far along the path the joint is. The decision, the
    // side and the shape of a branch all come from it, so the same joint makes the same branch
    // whatever else was drawn — and because a higher chance accepts a superset of the same draws,
    // the crumbling wall keeps every branch the cracked one had and adds to them.
    const joint = twigs.fork(done);
    if (!joint.chance(branchChance)) continue;
    const side = joint.chance(0.5) ? 1 : -1;
    fracture(
      field,
      joint.fork('path'),
      joint.fork('twigs'),
      x,
      y,
      heading + side * joint.range(0.7, 1.25),
      7 + joint.int(12),
      Math.max(1, width * 0.6),
      branches - 1,
      branchChance * 0.6,
    );
  }
}

/**
 * Turn the damage fields into texels.
 *
 * A **crack** is three depths of dark with a one-texel lit lip down its right-hand side: the light
 * in every painting here comes from the upper left, so it is the far wall of a crevice that catches
 * it, and that lip is the whole difference between a fracture and a line drawn on the stone.
 *
 * A **pit** is a hollow, and a hollow is lit the other way round from a lump: its upper-left inner
 * wall is in its own shadow and its lower-right inner wall faces the light. Painting that — deep at
 * the top left, a lit band inside the bottom right — is what makes it read as a piece knocked *out*
 * rather than as a blot painted *on* (which is exactly what the first pass's uniform black discs
 * looked like at the texel).
 * @param {Uint8Array} src the undamaged wall
 * @param {Uint8Array} out receives the damaged wall (already a copy of `src`)
 * @param {Float32Array} field crack depth
 * @param {Float32Array|null} pits pit mask, or null
 * @returns {void}
 */
function applyDamage(src, out, field, pits) {
  const t = toneTables();
  for (let y = 0; y < S; y++) {
    for (let x = X_MIN; x <= X_MAX; x++) {
      const i = (y << 6) | x;
      if (pits !== null && pits[i] > 0) {
        // How far inside the pit's lower-right boundary this texel is: the first texel in is the lit
        // inner wall, then it falls away in steps to the hollow.
        const in1 = y + 1 < S ? pits[i + S + 1] > 0 : false;
        const in2 = y + 2 < S ? pits[i + 2 * S + 2] > 0 : false;
        const in3 = y + 3 < S ? pits[i + 3 * S + 3] > 0 : false;
        out[i] = !in1 ? t.lip[t.lip[src[i]]] : !in2 ? t.shade[src[i]] : !in3 ? t.dark[src[i]] : t.deep[src[i]];
        continue;
      }
      const v = field[i];
      if (v > 0.62) out[i] = t.deep[src[i]];
      else if (v > 0.34) out[i] = t.dark[src[i]];
      else if (v > 0) out[i] = t.shade[src[i]];
      else if (field[i - 1] > 0.62) out[i] = t.lip[src[i]];
    }
  }
}

/**
 * Paint the fracture shared by `cracked` and `crumbling`.
 * @param {Float32Array} field
 * @param {number} seed
 * @param {boolean} worse the crumbling version: wider, more and longer branches
 * @returns {void}
 */
function paintFracture(field, seed, worse) {
  const root = createRng(seed);
  const main = root.fork('main');
  // Off-centre start, so two cracked walls side by side do not read as a pattern.
  const x0 = 22 + main.int(20);
  fracture(field, main, root.fork('twigs'), x0, 1, Math.PI / 2, 68, worse ? 2.9 : 1.9, worse ? 2 : 1, worse ? 0.9 : 0.5);
}

/**
 * Knock pits out of a crumbling wall: two or three ragged hollows *on* the fracture, where a blow
 * would actually have taken a piece out.
 * @param {Float32Array} field the fracture, read to find where it runs
 * @param {Float32Array} pits receives the pit mask
 * @param {number} seed
 * @returns {void}
 */
function paintPits(field, pits, seed) {
  const rng = createRng(seed).fork('pits');
  // Candidates are texels on the spine of the fracture.
  /** @type {number[]} */
  const on = [];
  for (let y = 8; y < S - 8; y++) {
    for (let x = X_MIN + 9; x <= X_MAX - 9; x++) if (field[(y << 6) | x] > 0.85) on.push((y << 6) | x);
  }
  const want = 3;
  /** @type {number[]} */
  const placed = [];
  for (let tries = 0; tries < 60 && placed.length < want && on.length > 0; tries++) {
    const at = on[rng.int(on.length)];
    // Beside the spine, not on it: a hollow centred on a black crack is a wider black crack.
    const px = (at & 63) + (rng.chance(0.5) ? 3 : -3);
    const py = at >> 6;
    // Spread down the wall rather than clustered: three pits in one place read as one blotch.
    if (placed.some((p) => Math.abs((p >> 6) - py) < 15)) continue;
    placed.push(at);
    const r = 5 + rng.range(0, 2);
    // A ragged outline from a few overlapping discs, not one circle.
    stamp(pits, px, py, r, 1);
    for (let k = 0; k < 4; k++) stamp(pits, px + rng.range(-r, r) * 0.8, py + rng.range(-r, r) * 0.6, r * rng.range(0.45, 0.75), 1);
  }
}

// ─── Spikes ─────────────────────────────────────────────────────────────────

/**
 * ## Why a spike is a SQUAT triangle with a long shadow
 *
 * The first pass painted tall thin cones standing tip-UP on a full-width iron strap. Every texel of
 * it was defensible on its own and the whole read as **bottles on a shelf** — the wine rack its own
 * comment set out to avoid, arrived at from the other direction. Two things did it:
 *
 * - **A tall thin triangle is a thing lying FLAT on the wall.** A spike that points out of the wall
 *   at the player is foreshortened, so it projects SHORT and WIDE. Height over width is the whole
 *   difference between "driven through the stone at me" and "propped against it".
 * - **A continuous horizontal bar is a shelf**, whatever stands on it. The bar is gone; each spike
 *   now sits in its own short collar, and what ties a course together is the rhythm, not a rail.
 *
 * The third cue is the one a flat texture cannot do without: a **long cast shadow, offset**. A
 * shadow tight under an object says the object is touching the surface; a shadow thrown several
 * texels down and to the side says it stands off it. That, plus the rust the iron bleeds into the
 * stone below each socket, is what makes 64×64 texels of masonry read as a trap.
 *
 * `wallfx.test.mjs` asserts all three as measurements over every tileset — no shelf, a silhouette no
 * taller than 1.35× its width, and shadow behind the steel — because "it looks like a wine rack" is
 * a judgement about a shape, and a shape can be measured.
 */

/** Courses of spikes up the wall, and spikes per course (the odd courses carry one less, offset). */
const SPIKE_COURSES = 3;
const SPIKE_PER_COURSE = 5;

/**
 * A spike's length, its half-width where it leaves the stone, and how far its point is thrown to
 * the side over that length — all in texels.
 *
 * ## Why it is CANTED
 * Three passes drew spikes on a vertical axis, and all three read as vessels: bottles, then
 * funnels, then bells. That is not a coincidence about shading. A shape that is symmetric about a
 * vertical axis and sits on a horizontal surface is how every container ever drawn is drawn, and
 * the eye reaches for that reading before it reaches for "weapon". Cant the axis and the reading is
 * simply unavailable — nothing pours out of a spike leaning 20° off plumb, and iron driven through
 * stone at an angle is exactly what a spiked wall is.
 *
 * ## …and why the cant is not the SAME cant everywhere
 * Canting them all by the same five texels swapped one wrong reading for another: eighteen copies
 * of one shape at one angle is a rack of hung tools, which is what the wall still looked like after
 * the bottles were gone. Iron pointing OUT of a wall at the viewer **splays** — the spike in the
 * middle of the face points at your eye and projects short and steep, the ones near the edges are
 * seen side-on and project long and thrown wide — so the lean grows with, and takes its sign from,
 * where the spike sits across the tile. The centre never quite reaches plumb (`SPIKE_TILT_MIN`),
 * because plumb is where the bottles live.
 */
const SPIKE_HALF = 3;
const SPIKE_LEN_NEAR = 7;
const SPIKE_LEN_FAR = 12;
const SPIKE_TILT = 5;
const SPIKE_TILT_MIN = 2.4;

/**
 * The cast shadow: how far down the socket's own shadow starts, and how much further from the
 * upper-left key light the shadow's axis leans than the spike's (see `paintSpikeShadow`).
 */
const SHADOW_DY = 2;
const SHADOW_DX = 3;
/** How much longer than the spike its shadow runs, so it emerges past the point. */
const SHADOW_LONG = 1.45;
/** Half-width of the shadow where it leaves the socket; it tapers to a texel at its far end. */
const SHADOW_HALF = 3.2;

/**
 * One spike's geometry, drawn once into the three passes below. `tilt` is signed: negative leans to
 * the left of the socket, positive to the right.
 * @typedef {{cx:number, topY:number, len:number, tilt:number, tipY:number, rustLen:number}} Spike
 */

/**
 * Centre of a spike's shaft at row y: the axis leans AWAY FROM THE MIDDLE of the tile as it comes
 * down out of the wall, by its own signed `tilt`.
 * @param {Spike} k @param {number} y
 * @returns {number}
 */
function axisAt(k, y) {
  return k.cx + ((y - k.topY) / k.len) * k.tilt;
}

/**
 * Half-width of a spike's shaft at row y: `SPIKE_HALF` at the socket, 0 at the point.
 * @param {Spike} k @param {number} y
 * @returns {number}
 */
function halfAt(k, y) {
  return ((k.tipY - y) / k.len) * SPIKE_HALF;
}

/**
 * Pass 1 — the rust each socket bleeds down the stone.
 *
 * It falls PLUMB from the socket while the shaft leans away from it, so the stain and the metal are
 * two different lines and neither can be mistaken for the other. Warm, because a grey stain on grey
 * stone is what let the first spiked wall read as clean display metal.
 * @param {Uint8Array} out @param {Uint8Array} rust tone table
 * @param {Spike} k
 * @returns {void}
 */
function paintRust(out, rust, k) {
  for (let step = 1; step <= k.rustLen; step++) {
    const y = k.topY + step;
    if (y >= S) continue;
    // The streak leaves the shoulder the shaft is leaning AWAY from, and drifts further that way as
    // it runs. Run straight down it was simply under the metal: four of every five texels were
    // painted over by the shaft and the stain never reached the screen. Now that the lean has a
    // sign, so does this — a stain always thrown left sits under every left-leaning spike, which is
    // half the wall.
    const away = k.tilt >= 0 ? -1 : 1;
    const mid = k.cx + away * (SPIKE_HALF + 0.5 + step * 0.22);
    // Wet at the socket, a streak further down: corrosion pools where the iron pierces the stone
    // and only runs from there. A stain of even width reads as a painted line.
    const halfW = step <= 3 ? 2 : 1;
    for (let x = Math.round(mid - halfW); x <= Math.round(mid + halfW); x++) {
      if (x < X_MIN || x > X_MAX) continue;
      if (((x + y) & 1) === 0 && step > 3) continue; // thinning dither
      const i = (y << 6) | x;
      out[i] = rust[out[i]];
    }
  }
}

/**
 * Pass 2 — the shadow each spike throws on the stone, and the bruise around its socket.
 *
 * Down and away from the upper-left key light every effect in this file shares. A shadow tight
 * under an object says the object is TOUCHING the surface; a displaced one says it stands off it,
 * and standing off it is the whole claim a flat texture has to make here.
 *
 * ## Why it FANS from the socket instead of being the spike moved four texels right
 * A rigid translation was right while every spike leaned the same way, and went wrong the moment
 * they splayed: a spike leaning right lies along its own shadow, so the metal is painted straight
 * over it and a third of the wall loses the depth cue entirely — measurably, the shadow centroid
 * fell to the LEFT of the steel centroid (31.2 against 31.7) and the "thrown sideways" assertion
 * that has guarded this since the first pass went red. Which is correct: a protruding spike and its
 * shadow share a socket and diverge from it, because they are two projections of the same iron
 * along two different directions. `SHADOW_SPREAD` is how much further from the light the shadow's
 * axis leans than the spike's own — so every spike's shadow clears its shaft, whichever way it
 * leans, and they all lean the same way as each other because there is one light.
 * @param {Uint8Array} out
 * @param {{dark:Uint8Array, deep:Uint8Array, shade:Uint8Array}} t
 * @param {Spike} k
 * @returns {void}
 */
function paintSpikeShadow(out, t, k) {
  const len = k.len * SHADOW_LONG;
  for (let y = k.topY; y <= k.topY + len; y++) {
    const sy = y + SHADOW_DY;
    if (sy < 0 || sy >= S) continue;
    const f = (y - k.topY) / len;
    const ax = k.cx + SHADOW_DX + f * k.tilt * SHADOW_LONG;
    const half = (1 - f) * SHADOW_HALF + 1;
    for (let x = Math.round(ax - half - 1); x <= Math.round(ax + half + 1); x++) {
      if (x < X_MIN || x > X_MAX) continue;
      const i = (sy << 6) | x;
      const core = x >= Math.round(ax - half) && x <= Math.round(ax + half);
      out[i] = core ? t.dark[out[i]] : t.shade[out[i]];
    }
  }
  // The stone knocked about where the iron went through — a BRUISE, not a lintel.
  //
  // This was nine texels of the darkest tone on one shared row, once every eleven texels, on every
  // course. On a flat test wall those leave three-texel gaps and the shape gate (which measures a
  // flat wall, and only measures STEEL) saw nothing wrong. On the masonry the tile actually ships,
  // the gaps land on the stone's own mortar course and the rail closes: `temple` went from a
  // longest dark run of 0 texels at that row to 55 of 58. A shelf drawn in shadow is still a shelf.
  // Narrower, and the shoulders dithered, so a bruise cannot join the one next to it.
  for (let x = Math.round(k.cx - SPIKE_HALF); x <= Math.round(k.cx + SPIKE_HALF); x++) {
    if (x < X_MIN || x > X_MAX || k.topY - 1 < 0) continue;
    if (Math.abs(x - k.cx) > SPIKE_HALF - 1 && ((x + k.topY) & 1) === 0) continue;
    const i = ((k.topY - 1) << 6) | x;
    out[i] = t.deep[out[i]];
  }
}

/**
 * Pass 3 — the metal itself: the socket's dark collar row, the shaft, and the point.
 *
 * Three value steps across the shaft, and the LIT one is the ramp's hilite rather than its palest
 * step: at steel[5] against steel[1] the two flanks were so far apart that they stopped reading as
 * one object — what reached the screen was a white slash beside a dark cup.
 * @param {Uint8Array} out
 * @param {Spike} k
 * @returns {void}
 */
function paintShaft(out, k) {
  const steel = RAMPS.steel;
  const outline = steel[0];
  // A row of dark metal at the socket — a row, never a rail. A bar across the tile is a shelf
  // whatever stands on it, and that is exactly what the first pass drew.
  for (let x = Math.round(k.cx - SPIKE_HALF); x <= Math.round(k.cx + SPIKE_HALF); x++) {
    if (x < X_MIN || x > X_MAX || k.topY < 0 || k.topY >= S) continue;
    out[(k.topY << 6) | x] = steel[1];
  }
  for (let y = k.topY; y <= k.tipY; y++) {
    if (y < 0 || y >= S) continue;
    const ax = axisAt(k, y);
    const half = halfAt(k, y);
    const from = Math.round(ax - half);
    const to = Math.round(ax + half);
    for (let x = from - 1; x <= to + 1; x++) {
      if (x < X_MIN || x > X_MAX) continue;
      const i = (y << 6) | x;
      if (x < from || x > to) {
        // Outlined on the SHADOW side only. A dark line down both flanks put 38% of every spike's
        // steel at the ramp's darkest step — and that step is darker (luma 17) than anything the
        // shadow pass writes (36), so the edge and the cast shadow merged into one black region
        // with a pale stripe lying on it. That is a chevron, not a cone. The lit flank needs no
        // line: it is the ramp's palest step against masonry, which separates on value alone.
        if (y > k.topY && x > to) out[i] = outline;
        continue;
      }
      const u = to === from ? 0 : ((x - from) / (to - from)) * 2 - 1; // −1 lit … +1 turning away
      // Five bands, and the lit one is the ramp's PALE step rather than its hilite. At 4/2/1 the
      // shaft averaged darker than the masonry it is driven through — 51 against 57 on `keep`, 54
      // against 67 on `temple` — so on four of seven tilesets the trap read as a recess in the wall
      // rather than as iron standing out of it. The one thing a spiked tile has to do at the far
      // end of a corridor is look brighter than the wall, and steel in torchlight does.
      //
      // Five and not four because the four skipped the ramp's own MIDDLE step entirely: the steel
      // went 31, 76 with nothing between, so the lit half and the dark half had no join and the
      // spike read as two stripes. The step that was missing is the one that makes it one object.
      out[i] = steel[u < -0.5 ? 5 : u < -0.1 ? 4 : u < 0.3 ? 3 : u < 0.66 ? 2 : 1];
    }
  }
  // The point: the brightest texels on the wall, so the eye finds the business end first, and a
  // texel of outline past it so it ends on something.
  //
  // A CLUSTER, not a texel. One glint per spike is fourteen on the whole tile, and a wall seen down
  // a corridor is a dozen screen pixels across — the glint that was meant to say "sharp" was
  // reliably the first thing the mip and the distance threw away. The three texels back up the
  // shaft from the point read as a point at every distance the wall is seen from.
  for (let b = 0; b <= 3; b++) {
    const y = k.tipY - b;
    if (y < 0 || y >= S) continue;
    const ax = axisAt(k, y);
    const half = halfAt(k, y);
    const from = Math.round(ax - Math.min(half, b * 0.5));
    const to = Math.round(ax + Math.min(half, b * 0.5));
    for (let x = from; x <= to; x++) {
      if (x < X_MIN || x > X_MAX) continue;
      // The top step for the point itself and the texel behind it; the pale step for the two
      // behind THAT. All four at the pale step was a no-op — the shaft's own lit flank is already
      // drawn there, so the "cluster" was the same colour as the blade it sat on and a mutant that
      // deleted it outright survived the gate that was written for it.
      out[(y << 6) | x] = steel[b <= 1 ? 6 : 5];
    }
  }
  const px = Math.round(axisAt(k, k.tipY));
  if (px >= X_MIN && px <= X_MAX && k.tipY + 1 < S) out[((k.tipY + 1) << 6) | px] = outline;
}

/**
 * Paint the spiked wall over a copy of the masonry.
 *
 * Three passes over the whole FIELD, not three steps per spike: a spike's mark has to land on top
 * of every neighbour's, not just its own. Per-spike ordering put one spike's rust under the next
 * spike's shadow, and eighteen warm streaks reached the texture as a hundred texels of nothing in
 * particular — which the test caught and no screenshot would have.
 * @param {Uint8Array} src
 * @param {Uint8Array} out already a copy of `src`
 * @param {number} seed
 * @returns {void}
 */
function paintSpikes(src, out, seed) {
  const t = toneTables();
  const rng = createRng(seed).fork('spikes');
  // The course behind the spikes goes a step darker, feathered over two columns with a checker so
  // the untouched seam columns do not end on a hard vertical line. This is what lets a player tell
  // a spiked tile from a plain one down a corridor, before the steel itself is resolvable.
  for (let y = 0; y < S; y++) {
    for (let x = X_MIN; x <= X_MAX; x++) {
      const edge = Math.min(x - X_MIN, X_MAX - x);
      if (edge < 2 && ((x + y) & 1) === 0) continue;
      out[(y << 6) | x] = t.shade[src[(y << 6) | x]];
    }
  }

  /** @type {Spike[]} */
  const field = [];
  // Twenty-one rows a course. A spike is at most `SPIKE_LEN_FAR + 1` long, plus its outline row and
  // a texel of stagger, so its point stops four rows clear of the collar below it. Four courses did
  // not leave that room: at 15.6 rows the longest spike's outline row landed directly on the next
  // course's collar and the two merged into one 16x26 steel shape, which is a bar — and the aspect
  // gate duly reported one spike far too tall to be pointing at anybody. Three courses of longer,
  // nastier iron is also simply the better wall.
  const pitchY = 21;
  // Room on BOTH sides now, because the lean has a sign: the leftmost spike throws its point left.
  const margin = SPIKE_HALF + SPIKE_TILT + 1;
  const pitchX = (X_MAX - X_MIN - 2 * margin) / (SPIKE_PER_COURSE - 1);
  const halfSpan = (X_MAX - X_MIN) / 2;
  const centreX = X_MIN + halfSpan;
  // The widest a spike's own centre gets from the middle of the face — the denominator that turns a
  // position into "how side-on is this one", so the outermost spike is a full 1 and not 0.73.
  const reach = halfSpan - margin;
  for (let r = 0; r < SPIKE_COURSES; r++) {
    // Alternate courses are offset half a pitch and carry one spike fewer, so the wall reads as a
    // FIELD of spikes rather than as a grid — a grid is a fence, and a fence is something you
    // stand behind.
    const odd = (r & 1) === 1;
    const count = odd ? SPIKE_PER_COURSE - 1 : SPIKE_PER_COURSE;
    const first = X_MIN + margin + (odd ? pitchX * 0.5 : 0);
    const courseY = Math.round(2 + r * pitchY);
    for (let i = 0; i < count; i++) {
      const cx = first + i * pitchX + rng.range(-0.4, 0.4);
      // −1 at the left edge of the field, 0 dead centre, +1 at the right: how far off the middle of
      // the wall this spike is, which is the only thing that decides how it projects.
      const u = Math.max(-1, Math.min(1, (cx - centreX) / reach));
      const side = u < 0 ? -1 : 1;
      // Splayed: the lean grows with |u| and takes its sign, so the field opens outward at the
      // viewer instead of eighteen tools hanging off one rail. Never plumb, even dead centre — the
      // minimum is what keeps the middle of the wall from growing bottles again.
      const tilt = side * (SPIKE_TILT_MIN + (SPIKE_TILT - SPIKE_TILT_MIN) * Math.abs(u));
      // Foreshortened, by the SAME number: a spike in the middle of the face points at your eye and
      // projects short, one near the edge is seen side-on and projects its whole length. Length and
      // lean have to grow together, or the aspect gate catches a long spike that never leaned.
      // A course of identical spikes is wallpaper, so a texel of variation on top.
      const len = Math.round(SPIKE_LEN_NEAR + (SPIKE_LEN_FAR - SPIKE_LEN_NEAR) * Math.abs(u)) + rng.int(2);
      // …and no two sockets next to each other sit on the same row. Four shared rows of bruise is
      // how the rail got drawn in the first place, and alternating the stagger GUARANTEES the
      // neighbours differ where a random jitter only makes it likely — which is the difference
      // between a gate that holds and a gate that usually holds.
      const topY = courseY + ((i & 1) === 0 ? -1 : 1);
      field.push({
        cx,
        topY,
        len,
        tilt,
        tipY: topY + len,
        rustLen: 5 + rng.int(4),
      });
    }
  }
  // Shadow, then stain, then metal. The stain goes on TOP of the shadows on purpose: a shadow cast
  // over a stain is what happens in the world, but at 64 texels it simply deletes it — more than
  // half of every streak fell inside a neighbour's shadow, and the wall lost the one mark that says
  // this iron is old and wet rather than on display. Read the other way round, the stain is fresh.
  for (const k of field) paintSpikeShadow(out, t, k);
  for (const k of field) paintRust(out, t.rust, k);
  for (const k of field) paintShaft(out, k);
}

// ─── Rubble ─────────────────────────────────────────────────────────────────

/**
 * Texels at each edge of a FLOOR that no effect may touch.
 *
 * All four edges, unlike a wall's two columns: a floor tile meets a neighbour on every side, and
 * the set's variants are painted to meet each other. Deriving from `floor[0]` and keeping its
 * border means the rubble meets everything `floor[0]` already meets, which is everything.
 */
const FLOOR_MARGIN = 3;

/** Chunks of fallen stone on a broken tile, and how big one is (texels). */
const CHUNK_COUNT = 16;
const CHUNK_MIN = 2.2;
const CHUNK_MAX = 5.4;

/**
 * Paint one block of fallen masonry: a lit top, a dark face turned away, and the shadow it throws.
 *
 * Angular, never round. A round lump on a floor is a stone that has been in a river; this stone was
 * a wall four seconds ago, and the thing that says so is the straight edges and the sharp corners.
 * @param {Uint8Array} out
 * @param {{dark:Uint8Array, deep:Uint8Array, shade:Uint8Array, lip:Uint8Array}} t
 * @param {number} cx @param {number} cy centre, texels
 * @param {number} r half-size
 * @param {{range:(a:number,b:number)=>number}} rng
 * @returns {void}
 */
function paintChunk(out, t, cx, cy, r, rng) {
  const lo = FLOOR_MARGIN;
  const hi = S - 1 - FLOOR_MARGIN;
  // A squashed, tilted box: wider than it is deep, because we are looking DOWN at it.
  const w = r;
  const h = r * rng.range(0.5, 0.75);
  const skew = rng.range(-0.45, 0.45);
  for (let dy = -Math.ceil(h) - 2; dy <= Math.ceil(h) + 3; dy++) {
    const y = Math.round(cy + dy);
    if (y < lo || y > hi) continue;
    const t01 = (dy + h) / (2 * h); // 0 at the top face, 1 at the foot
    if (t01 < -0.25 || t01 > 1.45) continue;
    const half = t01 < 0 || t01 > 1 ? w * 0.82 : w * (1 - 0.12 * Math.abs(t01 - 0.5));
    for (let dx = -Math.ceil(half) - 3; dx <= Math.ceil(half) + 3; dx++) {
      const x = Math.round(cx + dx + skew * dy);
      if (x < lo || x > hi) continue;
      const i = (y << 6) | x;
      const inside = Math.abs(dx) <= half && t01 >= 0 && t01 <= 1;
      if (inside) {
        // The top third catches the light; the rest is the block's own face, turning away.
        out[i] = t01 < 0.34 ? t.lip[out[i]] : t01 < 0.72 ? out[i] : t.dark[out[i]];
      } else if (t01 > 0.45 && dx > half * 0.2 && dx < half + 3.5) {
        // The shadow, thrown down and right like every other effect in this file.
        out[i] = t.shade[out[i]];
      }
    }
  }
  // A hard dark line under the block: the contact edge, which is what seats it on the floor rather
  // than letting it float as a bright patch.
  const footY = Math.round(cy + h);
  if (footY >= lo && footY <= hi) {
    for (let dx = -Math.ceil(w); dx <= Math.ceil(w); dx++) {
      const x = Math.round(cx + dx + skew * h);
      if (x < lo || x > hi) continue;
      out[(footY << 6) | x] = t.deep[out[(footY << 6) | x]];
    }
  }
}

/**
 * Derive the floor of a knocked-out tile from a tileset's own plain floor (§4.13).
 *
 * A wall that has just been broken through left something behind, and until this existed the tile
 * where it stood was indistinguishable from corridor that had never had a wall in it — which makes
 * the whole feature read as a door that was always open. Derived per tileset for the same reason
 * the cracked wall is: the Keep's rubble lying in the Glacier is a patch of somebody else's dungeon.
 * @param {Texture} floorTexture the set's `floor[0]`
 * @param {number} seed
 * @returns {Texture}
 */
export function deriveRubbleFloor(floorTexture, seed) {
  const t = toneTables();
  const rng = createRng(Number.isFinite(seed) ? Number(seed) >>> 0 : 0xf100).fork('rubble');
  const src = cleanCopy(floorTexture ? floorTexture.indices : null);
  const out = src.slice();
  // Grit first, under everything: a dusting of knocked-about stone over the whole tile.
  for (let y = FLOOR_MARGIN; y <= S - 1 - FLOOR_MARGIN; y++) {
    for (let x = FLOOR_MARGIN; x <= S - 1 - FLOOR_MARGIN; x++) {
      if (!rng.chance(0.16)) continue;
      const i = (y << 6) | x;
      out[i] = rng.chance(0.5) ? t.shade[out[i]] : t.lip[out[i]];
    }
  }
  for (let k = 0; k < CHUNK_COUNT; k++) {
    paintChunk(
      out,
      t,
      rng.range(FLOOR_MARGIN + 5, S - FLOOR_MARGIN - 5),
      rng.range(FLOOR_MARGIN + 5, S - FLOOR_MARGIN - 5),
      rng.range(CHUNK_MIN, CHUNK_MAX),
      rng,
    );
  }
  return wrap(out);
}

// ─── Public surface ──────────────────────────────────────────────────────────────────────────

/**
 * Wrap an index buffer in the exact shape `textures.js`'s `finish(indices, null, false)` returns
 * (`wallfx.test.mjs` compares the two), without importing it — see the file header.
 * @param {Uint8Array} indices
 * @returns {Texture}
 */
function wrap(indices) {
  const pixels = new Uint32Array(AREA);
  for (let i = 0; i < AREA; i++) pixels[i] = PALETTE[indices[i]];
  return { w: S, h: S, indices, pixels, stipple: null, emissive: false };
}

/**
 * Copy a wall, replacing anything that is not a drawable colour (the key, an off-palette byte) with
 * the first real colour, so no derived wall can carry a hole it was handed.
 * @param {ArrayLike<number>|null|undefined} src
 * @returns {Uint8Array}
 */
function cleanCopy(src) {
  const out = new Uint8Array(AREA);
  for (let i = 0; i < AREA; i++) {
    const v = src && i < src.length ? src[i] | 0 : 0;
    out[i] = v > 0 && v < PALETTE_SIZE ? v : 1;
  }
  return out;
}

/**
 * Derive the three Deep-wave walls from a tileset's own plain wall (§4.13).
 * @param {Texture} wallTexture the set's `wall[0]`
 * @param {number} seed
 * @returns {WallFx}
 */
export function deriveWallFx(wallTexture, seed) {
  const used = Number.isFinite(seed) ? Number(seed) >>> 0 : 0xdee9;
  const src = cleanCopy(wallTexture ? wallTexture.indices : null);

  const field = new Float32Array(AREA);
  paintFracture(field, used, false);
  const cracked = src.slice();
  applyDamage(src, cracked, field, null);

  field.fill(0);
  paintFracture(field, used, true);
  const pits = new Float32Array(AREA);
  paintPits(field, pits, used);
  const crumbling = src.slice();
  applyDamage(src, crumbling, field, pits);

  const spiked = src.slice();
  paintSpikes(src, spiked, used);

  return { cracked: wrap(cracked), crumbling: wrap(crumbling), spiked: wrap(spiked) };
}
