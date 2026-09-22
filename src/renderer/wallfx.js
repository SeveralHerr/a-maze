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
  const lut = new Uint8Array(256);
  for (let src = 0; src < 256; src++) {
    const from = src > 0 && src < PALETTE_SIZE ? src : 1;
    const r = Math.min(255, PALETTE_RGB[from * 3] * k);
    const g = Math.min(255, PALETTE_RGB[from * 3 + 1] * k);
    const b = Math.min(255, PALETTE_RGB[from * 3 + 2] * k);
    const l0 = luma(from);
    let best = from;
    let bestD = Infinity;
    for (let i = 1; i < PALETTE_SIZE; i++) {
      if (PALETTE_GLOW[i] === 1) continue;
      const l = luma(i);
      if (k < 1 ? l >= l0 : l <= l0) continue;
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
/** @type {{shade:Uint8Array, dark:Uint8Array, deep:Uint8Array, lip:Uint8Array}|null} */
let tones = null;

/**
 * @returns {{shade:Uint8Array, dark:Uint8Array, deep:Uint8Array, lip:Uint8Array}}
 */
function toneTables() {
  if (tones === null) {
    tones = {
      shade: toneTable(0.75), // the shoulder of a crack; the whole course behind the spikes
      dark: toneTable(0.5), // inside the fracture
      deep: toneTable(0.25), // the bottom of it, and a knocked-out pit
      lip: toneTable(1.3), // the lit edge on the far side, which is what gives the crack depth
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

// ─── Spikes ──────────────────────────────────────────────────────────────────────────────────

/** Rows of cones: texel row of each row's base line. Three courses of them up the wall. */
const SPIKE_ROWS = Object.freeze([20, 41, 62]);

/** A cone's height and half-width at its base, texels. A true triangle: the point is one texel. */
const SPIKE_H = 17;
const SPIKE_HALF = 4.4;

/**
 * Paint one steel cone, tip up, lit from the upper left: a bright streak down the lit flank, a dark
 * underside, a one-texel dark outline so it separates from the masonry at corridor distance, and
 * the shadow it throws down-right onto the stone — which is what lifts it off the wall.
 *
 * The first pass grew from a half-texel *neck*, and a shape with a neck and shoulders is a bottle:
 * at sheet scale the wall read as a wine rack. A spike is a triangle whose sides are straight all
 * the way to a single texel.
 * @param {Uint8Array} out
 * @param {Uint8Array} shadow tone table for the cast shadow
 * @param {number} cx base centre, texels
 * @param {number} baseY texel row of the base
 * @returns {void}
 */
function paintCone(out, shadow, cx, baseY) {
  const steel = RAMPS.steel;
  const top = steel.length - 1;
  const outline = steel[0];
  // Cast shadow first, so the cone paints over its own.
  for (let k = 3; k <= SPIKE_H; k++) {
    const y = baseY - SPIKE_H + k + 1;
    if (y < 0 || y >= S) continue;
    const half = (k / SPIKE_H) * SPIKE_HALF;
    for (let x = Math.round(cx + 2); x <= Math.round(cx + 3 + half); x++) {
      if (x < X_MIN || x > X_MAX) continue;
      out[(y << 6) | x] = shadow[out[(y << 6) | x]];
    }
  }
  for (let k = -1; k <= SPIKE_H; k++) {
    const y = baseY - SPIKE_H + k;
    if (y < 0 || y >= S) continue;
    const t = Math.max(0, k) / SPIKE_H; // 0 at the tip → 1 at the base
    const half = t * SPIKE_HALF;
    const from = Math.round(cx - half);
    const to = Math.round(cx + half);
    for (let x = from - 1; x <= to + 1; x++) {
      if (x < X_MIN || x > X_MAX) continue;
      const i = (y << 6) | x;
      if (k < 0 || x < from || x > to) {
        out[i] = outline;
        continue;
      }
      const u = to === from ? -0.3 : ((x - from) / (to - from)) * 2 - 1; // −1 lit flank … +1 underside
      let step;
      if (u < -0.62) step = top - 2; // the flank turning away on the lit side
      else if (u < -0.12) step = top - 1; // the lit face
      else if (u < 0.3) step = 3; // the turn of the cone
      else step = 2; // the underside: dark, but still METAL — at 1 it sank into the wall behind it
      out[i] = steel[step];
    }
    // The glint: one texel wide, down the upper two thirds of the lit face, and the point itself.
    if (k >= 0 && t < 0.7) {
      const gx = Math.round(cx - half * 0.35);
      if (gx >= X_MIN && gx <= X_MAX) out[(y << 6) | gx] = steel[top];
    }
  }
}

/**
 * Paint the spiked wall over a copy of the masonry.
 * @param {Uint8Array} src
 * @param {Uint8Array} out already a copy of `src`
 * @param {number} seed
 * @returns {void}
 */
function paintSpikes(src, out, seed) {
  const t = toneTables();
  const rng = createRng(seed).fork('spikes');
  const steel = RAMPS.steel;
  // The course behind the spikes goes a step darker, feathered over two columns with a checker so
  // the untouched seam columns do not end on a hard vertical line.
  for (let y = 0; y < S; y++) {
    for (let x = X_MIN; x <= X_MAX; x++) {
      const edge = Math.min(x - X_MIN, X_MAX - x);
      if (edge < 2 && ((x + y) & 1) === 0) continue;
      out[(y << 6) | x] = t.shade[src[(y << 6) | x]];
    }
  }
  for (let r = 0; r < SPIKE_ROWS.length; r++) {
    const baseY = SPIKE_ROWS[r];
    // Alternate rows are offset half a pitch, so the wall reads as a field of spikes, not a grid.
    const odd = (r & 1) === 1;
    const count = odd ? 4 : 5;
    const pitch = (X_MAX - X_MIN - 2 * SPIKE_HALF - 2) / 4;
    const first = X_MIN + SPIKE_HALF + 1 + (odd ? pitch * 0.5 : 0);
    // The iron strap the cones are set in: what says "fitted here on purpose" rather than "grew".
    for (let x = X_MIN; x <= X_MAX; x++) {
      for (let dy = 0; dy < 2; dy++) {
        const y = baseY + dy;
        if (y >= S) continue;
        out[(y << 6) | x] = dy === 0 ? steel[3] : steel[0];
      }
    }
    for (let k = 0; k < count; k++) {
      const cx = first + k * pitch + rng.range(-0.5, 0.5);
      paintCone(out, t.dark, cx, baseY);
      // A rivet between cones.
      const rx = Math.round(cx + pitch * 0.5);
      if (k < count - 1 && rx >= X_MIN && rx <= X_MAX) out[(baseY << 6) | rx] = steel[5];
    }
  }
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
