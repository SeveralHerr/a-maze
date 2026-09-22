// @ts-check
/**
 * @file The stolen torch (ARCHITECTURE.md §4.13): the flame a Pilferer runs off with, drawn as a
 * second billboard over its raised hands while `enemy.carry` is true.
 *
 * It is the player's own torch, so it is a **torch** — a short wooden haft with a wrapped head —
 * and not a loose flame: what the player has to read, from the far end of a corridor they can no
 * longer see down, is "that is mine, and it is leaving".
 *
 * The heart of the flame is painted in the palette's **glow** colours (`eyeEmber`, `eyePale`), which
 * the colormap refuses to shade below `GLOW_MIN_LIGHT`: whatever the fog does to the orange body,
 * the core stays a lit point. The renderer also draws it emissive, like a sconce flame.
 *
 * Imports `palette.js` and `textures.js`' pure helpers only; Node-safe and deterministic.
 */

import { C, RAMPS } from './palette.js';
import { AREA, SIZE, h01, putClip, rampPick } from './textures.js';

/** Flicker frames. Four, like the wall sconce, so the two fires in the game beat alike. */
export const FLAME_FRAMES = 4;

/**
 * Texel row of the foot of the haft — the row the renderer rests on the Pilferer's hands.
 */
export const FLAME_FOOT_ROW = 58;

/** Texel row of the flame's root (the top of the wrapped head). */
const FLAME_BASE_ROW = 40;

/** How tall the flame stands above its root, texels. */
const FLAME_H = 26;

/**
 * Paint one frame of the carried torch.
 * @param {number} seed
 * @param {number} frame 0…`FLAME_FRAMES`−1
 * @param {Uint8Array} stipple out-param: halo texels are marked 1
 * @returns {Uint8Array}
 */
export function paintCarriedFlame(seed, frame, stipple) {
  const buf = new Uint8Array(AREA);
  const cx = SIZE / 2 - 0.5;

  // ── The haft and its wrapped head ──
  const wood = RAMPS.wood;
  for (let y = FLAME_BASE_ROW + 5; y <= FLAME_FOOT_ROW; y++) {
    putClip(buf, 30, y, wood[1]);
    putClip(buf, 31, y, wood[5]);
    putClip(buf, 32, y, wood[3]);
    putClip(buf, 33, y, wood[1]);
  }
  for (let y = FLAME_BASE_ROW; y < FLAME_BASE_ROW + 6; y++) {
    for (let x = 28; x <= 35; x++) {
      const edge = x === 28 || x === 35 || y === FLAME_BASE_ROW + 5;
      putClip(buf, x, y, edge ? wood[0] : (x + y) & 1 ? wood[2] : wood[4]);
    }
  }

  // ── The flame ── a teardrop narrowing to a wobbling tip; `t` runs 0 at the tip → 1 at the root.
  const tip = FLAME_BASE_ROW - FLAME_H + (frame & 1) * 2;
  for (let y = tip; y <= FLAME_BASE_ROW; y++) {
    const t = (y - tip) / (FLAME_BASE_ROW - tip);
    const wob = (h01(y - FLAME_BASE_ROW + 40, frame * 7 + 3, seed) - 0.5) * 2;
    // Streaming: a carried flame leans, and leans differently every frame.
    const fx = cx + wob * 3.2 * (1 - t) * (1 - t) + (1 - t) * (frame - 1.5) * 1.1;
    const half = Math.sin(Math.pow(t, 0.7) * Math.PI * 0.88) * 9.2 + 0.7 + wob * 0.5;
    const from = Math.round(fx - half);
    const to = Math.round(fx + half);
    for (let x = from; x <= to; x++) {
      const r = half > 0.01 ? Math.abs(x - fx) / half : 1;
      const heat = (1 - r * r * 0.92) * (0.5 + 0.6 * t) + (1 - t) * 0.1;
      // Body: the ordinary fire ramp. Heart: the two glow colours, so it survives the dark.
      let c = rampPick(RAMPS.fire, heat, x, y + frame);
      if (heat > 0.9) c = C.eyePale;
      else if (heat > 0.72) c = C.eyeEmber;
      putClip(buf, x, y, c);
    }
  }

  // ── Halo ── a stippled warm glow, so the light reads even where the flame is a few pixels.
  const hy = FLAME_BASE_ROW - 11;
  for (let y = Math.max(0, hy - 20); y < Math.min(SIZE, hy + 20); y++) {
    for (let x = Math.max(0, 32 - 19); x < Math.min(SIZE, 32 + 19); x++) {
      const i = (y << 6) | x;
      if (buf[i] !== 0) continue;
      const dx = (x - cx) / 19;
      const dy = (y - hy) / 20;
      const d = dx * dx + dy * dy;
      if (d > 1) continue;
      const n = h01(x >> 1, (y >> 1) + frame * 13, seed ^ 0xf1a3);
      if (n < d * 0.9) continue;
      buf[i] = d > 0.55 ? C.fireDeep : d > 0.24 ? C.fireEmber : C.fireMid;
      stipple[i] = 1;
    }
  }
  return buf;
}
