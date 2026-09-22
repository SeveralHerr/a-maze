// @ts-check
/**
 * @file The colormap: the whole of A-MAZE's shading, as one already-packed lookup table
 * (ARCHITECTURE.md §4.5).
 *
 * Split out of `raycaster.js` because it is a closed subject — palette in, packed RGBA out, no
 * frame state, no canvas — and because a gate that wants to know what a colour *actually looks
 * like on screen* has to be able to shade it through the real table rather than through a copy of
 * the arithmetic. (`enemies.test.mjs` shades the Gorger's hide ramp through `buildColormap` for
 * exactly that reason: the hide is authored purple and the sconce tint is what decides whether it
 * stays purple.)
 *
 * The addressing scheme is `colormap[(warm << WARM_SHIFT) | (level << 8) | paletteIndex]`; see
 * `WARM_STEPS` and {@link buildColormap} for what the two axes mean.
 */

import { C, PALETTE_GLOW, PALETTE_RGB, PALETTE_SIZE, pack } from './palette.js';

/** Shade levels in the colormap. 64 + ordered dither is indistinguishable from continuous. */
export const LEVELS = 64;
export const LEVEL_MAX = LEVELS - 1;

/** Colormap row stride. 256 lets the index be `(level << 8) | paletteIndex`. */
export const CM_STRIDE = 256;

/**
 * Sconce-tint steps in the colormap: step 0 is a surface lit only by the player's own torch and the
 * ambient, step `WARM_STEPS - 1` is one lit entirely by wall sconces.
 *
 * WHY a second axis on the table rather than a warmer ramp: the first colormaps warmed every
 * material by *brightness*, so whatever the player's torch lit hardest went orange — measured, the
 * cobbles 1–2 tiles ahead read r−b +48…+83 (tan sand) and the stone beside the player was neutral
 * grey, while a sconce three tiles away only made its wall brighter (r−b −12 → −3). The reference
 * is the other way round: blue-grey stone and grey cobbles, with the orange living in the pools
 * *around the wall torches*. So warmth is now a property of **which light** reaches a surface, and a
 * shade level alone never makes anything orange.
 *
 * Eight steps, ordered-dithered between (with a Bayer table decorrelated from the level dither, see
 * `BAYER_W`), are indistinguishable from a continuous blend and keep the lookup a single read:
 * `colormap[(warm << WARM_SHIFT) | (level << 8) | paletteIndex]`. Step 0 occupies the first
 * `LEVELS × CM_STRIDE` entries, so `(level << 8) | index` — what `particles.js` uses — still reads
 * the untinted table.
 */
export const WARM_STEPS = 8;

/** Bit position of the sconce-tint step in a colormap index (above 6 level bits + 8 index bits). */
export const WARM_SHIFT = 14;

/** Largest sconce-tint value in 16.16 fixed point; `(warm + dither) >> 16` stays < `WARM_STEPS`. */
export const WARM_FX_MAX = ((WARM_STEPS - 1) << 16) - 1;


/**
 * Upper clamp on summed illumination before fog.
 *
 * WHY above 1: the player's torch alone tops out at `PLAYER_TORCH_CEILING`, and a clamp at 1 left a
 * sconce next to a full tank almost nothing to add — measured +25 % luminance on the wall beside it,
 * with no colour. With headroom a sconce still brightens a surface the player is standing next to,
 * and one down the corridor survives the fog.
 */
export const ILLUM_MAX = 1.3;
export const INV_ILLUM_MAX = 1 / ILLUM_MAX;

/**
 * Shade level (as a fraction of the ramp) at which the player-torch tint is fully applied.
 * See `buildColormap`.
 */
const WARM_FULL = 0.7;

/**
 * Per-channel multipliers the player's own torch applies at full strength (`tint` at
 * `WARM_FULL`). Deliberately small: tintR ≤ 1.08 and tintB ≥ 0.88 keep the stone ramp's blue alive
 * at full light (stoneBase lands near r−b −15), so the near field reads as firelit *blue-grey*
 * masonry, the way the reference's pillars do, not as warm grey concrete.
 */
const PLAYER_TINT_R = 1.04;
const PLAYER_TINT_G = 1.0;
const PLAYER_TINT_B = 0.94;

/**
 * Colour of wall-sconce light, as multipliers on top of the player tint at full sconce share —
 * `fireMid` from the palette, desaturated to what a lit stone surface can plausibly reflect.
 *
 * Deliberately short of the flame's own saturation, and paired with a weaker `SCONCE_POWER` and the
 * `OVERBRIGHT_SLOPE` shoulder. At r×1.45 g×0.74 b×0.3 with power 0.7 and linear over-bright, stone a
 * step from a sconce washed out to peach and the cobbles went tan (near wall r−b +31 at luminance
 * p95 131, near floor +51, preview pose 3) — light you could no longer tell was falling on stone.
 * Here the same wall is firelit tan-grey (+25, p95 ≤ 135 with the shoulder), the cobbles
 * warm brown (+32), and the stone past the pool keeps its blue.
 */
const SCONCE_TINT_R = 1.38;
const SCONCE_TINT_G = 0.86;
const SCONCE_TINT_B = 0.45;

/**
 * Per-channel colormap gammas `[r, g, b]` for untinted light and for full sconce light. Untinted,
 * red falls off fastest and blue slowest, so darkness drifts to the reference's deep blue. Under a
 * sconce the order reverses — a dim surface lit by a flame is dim *amber*, not blue — which is what
 * lets a pool still read as firelight at the edge of its radius instead of only next to the flame.
 */
const GAMMA_COOL_R = 1.55;
const GAMMA_COOL_G = 1.35;
const GAMMA_COOL_B = 1.1;
const GAMMA_FIRE_R = 1.22;
const GAMMA_FIRE_G = 1.3;
const GAMMA_FIRE_B = 1.45;

/**
 * Slope of the colormap above light 1 (the over-bright headroom only sconces reach), as a fraction
 * of linear. Linear let a wall the player hugs next to a sconce reach 1.3× its texel colour, which
 * clipped the bright stone steps to cream; a shoulder keeps the brightening visible and the stone.
 */
const OVERBRIGHT_SLOPE = 0.55;



/**
 * Least light a glow colour (`PALETTE_GLOW`) is ever shaded at: bright enough to read as self-lit
 * down a dark corridor, dim enough that the player's torch still visibly brightens it up close.
 */
export const GLOW_MIN_LIGHT = 0.8;

/**
 * Fill the `WARM_STEPS × 64 × 256` colormap.
 *
 * For shade level `t` ∈ [0,1] and sconce share `s` ∈ [0,1] a texel becomes
 * `colour × tint(t, s) × gamma(t, s) + fog × (1 − gamma(t, s))`.
 *
 * - **Level** (`t`) is how much light arrives. Untinted, the three channels fall off with different
 *   gammas so darkness drifts to the reference's deep blue-black rather than to neutral grey.
 * - **Sconce share** (`s`, the table's first axis) is how much of that light comes from wall
 *   torches. It blends the tint toward firelight and reverses the gamma order, so a pool reads as
 *   amber all the way to its edge.
 *
 * The player's own torch gets only a slight warm lift at the bright end (`PLAYER_TINT_*`). The
 * history matters here: two earlier versions tied warmth to brightness alone — first parking it in
 * the top few levels no light but a point-blank sconce reached (everything read cool), then
 * saturating it by 70 % of the ramp (the player's pool turned the cobbles tan and the stone neutral
 * grey; measured near-floor r−b +48…+83 against the reference's +9, near walls −5…+3 against
 * −20…−27). Measure the preview poses before retuning any of these numbers.
 *
 * `fogIndex` is the palette colour darkness fades into — each tileset brings its own (a green murk
 * in the cistern, a red haze in the forge). Glow colours (`PALETTE_GLOW`) never drop below
 * `GLOW_MIN_LIGHT`, so a lava seam or a patch of fungus stays lit in the dark at no per-pixel cost.
 * @param {Uint32Array} out length `WARM_STEPS * LEVELS * CM_STRIDE`
 * @param {number} [fogIndex] palette index of the fog colour (default `C.fog`)
 * @param {number} [warmth] 0..1 how strongly firelight tints the palette (the tileset's `warmth`):
 *   1 is the Keep's amber; a cold tileset (ice, fungus) turns it down so its own hue survives the torch
 * @returns {void}
 */
export function buildColormap(out, fogIndex = C.fog, warmth = 1) {
  const wm = warmth < 0 ? 0 : warmth > 1 ? 1 : warmth;
  const fogR = PALETTE_RGB[fogIndex * 3];
  const fogG = PALETTE_RGB[fogIndex * 3 + 1];
  const fogB = PALETTE_RGB[fogIndex * 3 + 2];
  const fogPacked = pack(fogR, fogG, fogB, 255);
  for (let k = 0; k < WARM_STEPS; k++) {
    const s = (k / (WARM_STEPS - 1)) * wm;
    const expR = GAMMA_COOL_R + (GAMMA_FIRE_R - GAMMA_COOL_R) * s;
    const expG = GAMMA_COOL_G + (GAMMA_FIRE_G - GAMMA_COOL_G) * s;
    const expB = GAMMA_COOL_B + (GAMMA_FIRE_B - GAMMA_COOL_B) * s;
    const fireR = 1 + (SCONCE_TINT_R - 1) * s;
    const fireG = 1 + (SCONCE_TINT_G - 1) * s;
    const fireB = 1 + (SCONCE_TINT_B - 1) * s;
    for (let l = 0; l < LEVELS; l++) {
      // Level 63 is `ILLUM_MAX` of light, not 1: the top of the table is over-bright headroom only
      // sconces reach (see `ILLUM_MAX`). Light 1 is still the texel's own colour.
      const t = (l / LEVEL_MAX) * ILLUM_MAX;
      // Over-bright light scales all three channels alike, on a shoulder (`OVERBRIGHT_SLOPE`).
      // Continuing the per-channel gammas past 1 would grow blue fastest under a sconce (its
      // exponent is the largest there) and bleach the hottest part of every pool from amber to cream.
      const over = 1 + (t - 1) * OVERBRIGHT_SLOPE;
      const gR = t < 1 ? Math.pow(t, expR) : over;
      const gG = t < 1 ? Math.pow(t, expG) : over;
      const gB = t < 1 ? Math.pow(t, expB) : over;
      // The player tint eases in with a smoothstep up to `WARM_FULL`, so shadow keeps the palette's
      // own hue and only the lit end of the ramp picks up the torch's slight warmth.
      const wu = t >= WARM_FULL ? 1 : t / WARM_FULL;
      const warm = wu * wu * (3 - 2 * wu) * wm;
      const tintR = (1 + (PLAYER_TINT_R - 1) * warm) * fireR;
      const tintG = (1 + (PLAYER_TINT_G - 1) * warm) * fireG;
      const tintB = (1 + (PLAYER_TINT_B - 1) * warm) * fireB;
      const base = (k << WARM_SHIFT) | (l << 8);
      // A glow colour reads the table at `GLOW_MIN_LIGHT` at least, untinted by the sconce.
      const tg = t > GLOW_MIN_LIGHT ? t : GLOW_MIN_LIGHT;
      const glowL = tg < 1 ? tg : 1 + (tg - 1) * OVERBRIGHT_SLOPE;
      for (let i = 0; i < PALETTE_SIZE; i++) {
        if (PALETTE_GLOW[i] === 1) {
          const lr = t > GLOW_MIN_LIGHT ? gR * tintR : glowL;
          const lg = t > GLOW_MIN_LIGHT ? gG * tintG : glowL;
          const lb = t > GLOW_MIN_LIGHT ? gB * tintB : glowL;
          out[base + i] = pack(PALETTE_RGB[i * 3] * lr, PALETTE_RGB[i * 3 + 1] * lg, PALETTE_RGB[i * 3 + 2] * lb, 255);
          continue;
        }
        // Past light 1 the fog term is gone entirely rather than subtracted.
        const r = PALETTE_RGB[i * 3] * tintR * gR + (gR < 1 ? fogR * (1 - gR) : 0);
        const g = PALETTE_RGB[i * 3 + 1] * tintG * gG + (gG < 1 ? fogG * (1 - gG) : 0);
        const b = PALETTE_RGB[i * 3 + 2] * tintB * gB + (gB < 1 ? fogB * (1 - gB) : 0);
        out[base + i] = pack(r, g, b, 255);
      }
      // Slots past the palette can only be reached by a corrupt index; make them opaque fog rather
      // than transparent black so such a bug shows as a dark patch, never as a see-through hole.
      for (let i = PALETTE_SIZE; i < CM_STRIDE; i++) out[base + i] = fogPacked;
    }
  }
}
