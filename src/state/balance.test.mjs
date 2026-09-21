// @ts-check
/**
 * @file Unit tests for src/state/balance.js — the difficulty curve, the score formulas pinned by
 * ARCHITECTURE.md §1, and settings validation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ATTRACT,
  BUMP,
  CAP_LEVEL,
  FUEL,
  LEVEL,
  MAP_MODES,
  PLAYER,
  SCORE,
  SETTING_KEYS,
  WORLD,
  coerceSetting,
  defaultSettings,
  drainRate,
  estimatedPathTiles,
  gapSafety,
  gemScore,
  levelBonus,
  levelParams,
  oilFuel,
  resolveTank,
  sanitizeBest,
  sanitizeSettings,
  tankSeconds,
  travelTiles,
} from './balance.js';

// ─── Invariants the sim depends on ───────────────────────────────────────────────────────────

test('constants: the invariants the collision solver and feel depend on', () => {
  assert.ok(PLAYER.RADIUS < 0.5, 'the body must fit in a 1-tile corridor');
  assert.ok(PLAYER.MAX_SUBSTEP < PLAYER.RADIUS, 'a substep must not out-run the body radius');
  assert.ok(PLAYER.MAX_SUBSTEP < 1, 'a substep must not skip a wall tile');
  assert.ok(
    Math.abs(PLAYER.ACCEL * PLAYER.TIME_TO_TOP_SPEED - PLAYER.WALK_SPEED) < 1e-9,
    'ACCEL is derived from TIME_TO_TOP_SPEED',
  );
  assert.ok(PLAYER.FRICTION > PLAYER.ACCEL, 'stopping is at least as snappy as starting');
  assert.ok(WORLD.EXIT_RADIUS > WORLD.PICKUP_RADIUS, 'the portal is easier to hit than an item');
  assert.ok(FUEL.REARM_FRACTION > FUEL.LOW_FRACTION, 'the low-fuel cue needs hysteresis');
  assert.ok(BUMP.MIN_FRACTION > 0 && BUMP.MIN_FRACTION <= 1);
  assert.ok(ATTRACT.SPEED < PLAYER.WALK_SPEED, 'the title camera is calmer than the player');
  assert.ok(Object.isFrozen(PLAYER) && Object.isFrozen(FUEL) && Object.isFrozen(SCORE));
});

// ─── levelParams ─────────────────────────────────────────────────────────────────────────────

test('levelParams: level 1 is the lean first floor — small, unbraided, a short tank, thin pickings', () => {
  const p = levelParams(1);
  assert.equal(p.cols, LEVEL.FIRST_CELLS, 'the first floor is 10×10 cells = 21×21 tiles');
  assert.equal(p.rows, LEVEL.FIRST_CELLS);
  assert.equal(p.braid, 0, 'level 1 is unbraided');
  assert.equal(p.shortcuts, Math.round(p.cells / LEVEL.SHORTCUT_CELLS_START), 'shortcuts scale with area');
  assert.equal(p.shortcutDetour, LEVEL.SHORTCUT_DETOUR_START);
  assert.equal(p.shortcutRouteKeep, LEVEL.SHORTCUT_ROUTE_KEEP_START);
  assert.equal(p.fuelSeconds, LEVEL.FIRST_TANK, 'its own short tank');
  assert.ok(p.fuelSeconds < FUEL.TANK_START, 'shorter than level 2');
  assert.equal(p.drain, 1, 'no extra drain before the ramp');
  assert.equal(p.gems, LEVEL.FIRST_GEM_MIN, 'a handful of gems');
  // A few scatter flasks on top of the refuel chain — by density (`FIRST_OIL_CELLS`), with
  // `FIRST_OIL_MIN` only as the floor under it.
  assert.equal(p.oil, Math.round(p.cells / LEVEL.FIRST_OIL_CELLS));
  assert.ok(p.oil >= LEVEL.FIRST_OIL_MIN && p.oil <= 6, `a handful of flasks, not a stockpile (${p.oil})`);
  assert.ok(
    p.oil / p.cells < levelParams(2).oil / levelParams(2).cells,
    'still thinner pickings than the curve proper',
  );
  // Level 2 is exactly where the massive-maze curve always had it.
  const p2 = levelParams(2);
  assert.equal(p2.cols, LEVEL.BASE_CELLS + LEVEL.GROWTH);
  assert.ok(p2.fuelSeconds >= FUEL.TANK_START);
});

test('levelParams: the tank is independent of the maze area', () => {
  // The whole point of the new economy: 64× the area, well under 1.4× the tank.
  const first = { cells: LEVEL.BASE_CELLS * LEVEL.BASE_CELLS, fuelSeconds: FUEL.TANK_START };
  const capped = levelParams(CAP_LEVEL);
  assert.equal(capped.cells / first.cells, 64, 'the cap level is 64× the area the curve starts from');
  assert.ok(capped.fuelSeconds / first.fuelSeconds < 1.4, 'the tank barely moves');
  assert.equal(capped.fuelSeconds, FUEL.TANK_END);
  // …and past the cap it stops moving entirely: difficulty comes from drain and density.
  assert.equal(levelParams(CAP_LEVEL + 10).fuelSeconds, FUEL.TANK_END);
  assert.ok(levelParams(CAP_LEVEL + 10).drain > capped.drain, 'the torch burns faster instead');
  assert.ok(levelParams(999).drain <= FUEL.DRAIN_MAX, 'drain is capped');
});

test('levelParams: the curve grows, braids and tightens monotonically, then caps', () => {
  let prev = levelParams(1);
  for (let lv = 2; lv <= 60; lv++) {
    const p = levelParams(lv);
    assert.ok(p.cols >= prev.cols, `size never shrinks (level ${lv})`);
    assert.ok(p.braid >= prev.braid - 1e-12, `braid never falls (level ${lv})`);
    assert.ok(p.fuelSeconds >= prev.fuelSeconds, `the tank never shrinks (level ${lv})`);
    assert.ok(p.drain >= prev.drain - 1e-12, `drain never falls (level ${lv})`);
    assert.ok(p.fuelPerCell <= prev.fuelPerCell + 1e-12, `per-cell fuel never rises (level ${lv})`);
    assert.ok(p.oil >= prev.oil * 0.999, `flask count never falls (level ${lv})`);
    assert.equal(p.cols, p.rows, 'mazes are square');
    assert.ok(p.cols <= LEVEL.MAX_CELLS, 'size is capped');
    assert.ok(p.braid <= LEVEL.BRAID_MAX + 1e-12, 'braid is capped');
    assert.ok(p.gems >= LEVEL.GEM_MIN && p.gems <= LEVEL.GEM_MAX);
    assert.ok(p.oil >= LEVEL.OIL_MIN && p.oil <= LEVEL.OIL_MAX);
    assert.ok(Number.isInteger(p.gems) && Number.isInteger(p.oil));
    assert.ok(Number.isInteger(p.fuelSeconds) && Number.isInteger(p.par));
    assert.ok(p.fuelSeconds > 0 && p.fuelPerPathTile > 0);
    prev = p;
  }
  assert.equal(CAP_LEVEL, 15, '128 cells per side at +8 per level from 16 lands on level 15');
  assert.equal(levelParams(CAP_LEVEL).cols, LEVEL.MAX_CELLS, 'the size cap is reached at CAP_LEVEL');
  assert.equal(levelParams(CAP_LEVEL - 1).cols, LEVEL.MAX_CELLS - LEVEL.GROWTH, 'and not before');
  assert.equal(levelParams(200).cols, LEVEL.MAX_CELLS);
  assert.ok(
    levelParams(1 + LEVEL.BRAID_RAMP_LEVELS).braid >= LEVEL.BRAID_MAX - 1e-12,
    'braid tops out at the end of its (post-cap) ramp',
  );
  assert.ok(levelParams(CAP_LEVEL).braid < LEVEL.BRAID_MAX, 'braid is still rising at the size cap');
});

test('levelParams: item counts are a density over the area, hundreds of them deep down', () => {
  const p1 = levelParams(2);
  const t2 = 1 / LEVEL.DENSITY_RAMP_LEVELS;
  const oilCells2 = LEVEL.OIL_CELLS_START + (LEVEL.OIL_CELLS_END - LEVEL.OIL_CELLS_START) * t2;
  const gemCells2 = LEVEL.GEM_CELLS_START + (LEVEL.GEM_CELLS_END - LEVEL.GEM_CELLS_START) * t2;
  assert.ok(Math.abs(p1.oil - p1.cells / oilCells2) <= 1, 'one flask per ~20 cells');
  assert.ok(Math.abs(p1.gems - p1.cells / gemCells2) <= 1, 'one gem per ~50 cells');
  const pc = levelParams(CAP_LEVEL);
  assert.ok(pc.oil > 430 && pc.oil < 530, `~482 flasks at the cap (${pc.oil})`);
  assert.ok(pc.gems > 250 && pc.gems < 300, `~273 gems at the cap (${pc.gems})`);
  assert.ok(pc.oil + pc.gems < 1000, 'the sim and renderer are sized for ≤ ~900 items');
  // Density thins with depth: the deep levels are emptier per cell than level 1.
  assert.ok(pc.oilDensity < p1.oilDensity, 'flasks thin out');
  assert.ok(pc.gemDensity < p1.gemDensity, 'gems thin out');
  assert.ok(1 / pc.oilDensity <= LEVEL.OIL_CELLS_END + 1e-9);
});

test('levelParams: oilTargetGap is a distance one flask can actually pay for', () => {
  for (let lv = 1; lv <= 30; lv++) {
    const p = levelParams(lv);
    const flask = oilFuel(p.fuelSeconds);
    // A flask must buy the wander-inflated walk across the gap, with the level's headroom to spare.
    const cost = (p.oilTargetGap * FUEL.WANDER * FUEL.TRAVEL_OVERHEAD * p.drain) / PLAYER.WALK_SPEED;
    assert.ok(cost <= flask * gapSafety(lv) + 1e-9, `level ${lv}: gap ${p.oilTargetGap} costs ${cost.toFixed(1)} s of a ${flask.toFixed(1)} s flask`);
    // …and a full tank must cover at least one gap, or the first leg is impossible.
    assert.ok(travelTiles(p.fuelSeconds, p.drain) / FUEL.WANDER > p.oilTargetGap, `level ${lv}: the first leg fits in a tank`);
    assert.ok(Number.isInteger(p.oilTargetGap) && p.oilTargetGap > 0);
  }
  // The gap widens with the tank, then narrows again as the drain rises past the cap.
  assert.ok(levelParams(CAP_LEVEL).oilTargetGap > levelParams(1).oilTargetGap);
  assert.ok(levelParams(30).oilTargetGap < levelParams(CAP_LEVEL).oilTargetGap);
});

test('tankSeconds / drainRate / travelTiles / estimatedPathTiles: the derived curve helpers', () => {
  assert.equal(tankSeconds(1), LEVEL.FIRST_TANK, 'the lean first floor');
  assert.ok(tankSeconds(2) > FUEL.TANK_START && tankSeconds(2) < FUEL.TANK_END, 'level 2 is on the curve');
  assert.equal(tankSeconds(CAP_LEVEL), FUEL.TANK_END);
  assert.equal(tankSeconds(1e6), FUEL.TANK_END);
  assert.equal(tankSeconds(NaN), LEVEL.FIRST_TANK, 'garbage degrades to level 1');
  assert.equal(drainRate(1), 1, 'level 1 burns at exactly 1×');
  assert.equal(drainRate(LEVEL.DRAIN_RAMP_START), 1, 'the generous half of the curve is flat');
  assert.equal(
    drainRate(LEVEL.DRAIN_RAMP_START + 5),
    1 + 5 * FUEL.DRAIN_PER_LEVEL,
    'the ramp starts inside the playable curve, not at the size cap',
  );
  assert.ok(drainRate(CAP_LEVEL) > 1.1, `drain at the cap is ${drainRate(CAP_LEVEL)}, not flat`);
  assert.equal(drainRate(1e6), FUEL.DRAIN_MAX);
  // The whole point of the ramp: depth must actually cost more torch, not just more walking.
  for (let lv = 2; lv <= 40; lv++) {
    assert.ok(drainRate(lv) >= drainRate(lv - 1), `drain is non-decreasing at level ${lv}`);
  }
  assert.ok(drainRate(12) > drainRate(3), 'a level-12 route costs more torch than a level-3 one');
  // 110 s of fuel at 3.2 tiles/s with 18 % overhead ≈ 298 tiles of walking.
  assert.ok(Math.abs(travelTiles(110, 1) - 298) < 1, `${travelTiles(110, 1).toFixed(1)} tiles`);
  assert.equal(travelTiles(110, 2), travelTiles(110, 1) / 2, 'drain halves the reach');
  assert.equal(travelTiles(-5), 0);
  assert.equal(travelTiles(NaN), 0);
  assert.equal(estimatedPathTiles(1), LEVEL.FIRST_CELLS * LEVEL.PATH_TILES_PER_SIDE);
  assert.equal(estimatedPathTiles(2), (LEVEL.BASE_CELLS + LEVEL.GROWTH) * LEVEL.PATH_TILES_PER_SIDE);
  assert.ok(estimatedPathTiles(1e6) === LEVEL.MAX_CELLS * LEVEL.PATH_TILES_PER_SIDE);
});

test('resolveTank: the state module owns the tank; level data may lower it, never raise it', () => {
  assert.equal(resolveTank(1, 999), levelParams(1).fuelSeconds, 'a path-derived budget is clamped');
  assert.equal(resolveTank(1, 40), 40, 'a smaller offer (a demo or a fixture) is honoured');
  assert.equal(resolveTank(1, 0), levelParams(1).fuelSeconds, 'nonsense falls back to the tank');
  assert.equal(resolveTank(1, NaN), levelParams(1).fuelSeconds);
  assert.equal(resolveTank(1, undefined), levelParams(1).fuelSeconds);
  assert.equal(resolveTank(CAP_LEVEL, 655), FUEL.TANK_END, 'a 128×128 path budget is ~4× the tank');
});

test('levelParams: garbage input degrades to level 1 instead of producing NaN', () => {
  for (const bad of [0, -5, NaN, Infinity, -Infinity, /** @type {any} */ ('7'), undefined, null]) {
    const p = levelParams(/** @type {any} */ (bad));
    assert.equal(p.cols, LEVEL.FIRST_CELLS, `level ${String(bad)} → level 1`);
    assert.ok(Number.isFinite(p.fuelSeconds));
  }
  assert.equal(levelParams(3.9).cols, levelParams(3).cols, 'fractional levels floor');
});

// ─── Score (ARCHITECTURE.md §1) ──────────────────────────────────────────────────────────────

test('score: the formulas match the design document exactly', () => {
  for (let lv = 1; lv <= 12; lv++) {
    assert.equal(gemScore(lv), 100 * lv);
    for (const fuel of [0, 1, 12.9, 240]) {
      assert.equal(levelBonus(lv, fuel), 500 * lv + Math.floor(fuel) * 10 * lv);
    }
  }
  assert.equal(SCORE.GEM_BASE, 100);
  assert.equal(SCORE.CLEAR_BASE, 500);
  assert.equal(SCORE.FUEL_UNIT, 10);
});

test('score: degenerate arguments never produce NaN or negative points', () => {
  assert.equal(gemScore(NaN), 100);
  assert.equal(gemScore(0), 100);
  assert.equal(levelBonus(NaN, NaN), 500);
  assert.equal(levelBonus(1, -50), 500, 'negative fuel counts as none');
  assert.equal(levelBonus(2, Infinity), 1000, 'infinite fuel is ignored, not multiplied');
});

test('oilFuel: scales with the tank and stays inside its clamps', () => {
  assert.equal(oilFuel(0), FUEL.OIL_MIN);
  assert.equal(oilFuel(NaN), FUEL.OIL_MIN);
  assert.equal(oilFuel(1e9), FUEL.OIL_MAX);
  const mid = oilFuel(110);
  assert.ok(mid > FUEL.OIL_MIN && mid < FUEL.OIL_MAX, `a mid-size tank scales (${mid})`);
  for (let tank = 0; tank <= 400; tank += 0.5) {
    assert.ok(oilFuel(tank + 0.5) >= oilFuel(tank), `monotonic in the tank size at ${tank}`);
  }
  assert.ok(Math.abs(oilFuel(FUEL.TANK_START) / FUEL.TANK_START - FUEL.OIL_FRACTION) < 1e-12);
  assert.ok(Math.abs(oilFuel(FUEL.TANK_END) / FUEL.TANK_END - FUEL.OIL_FRACTION_END) < 1e-12);
  assert.ok(FUEL.OIL_FRACTION_END >= FUEL.OIL_FRACTION, 'flasks grow (never shrink) with depth');
  // Every tank the level curve can produce must land strictly inside the clamps, or the flask
  // stops tracking the tank and the per-flask economy quietly stops holding.
  for (let lv = 1; lv <= 40; lv++) {
    const tank = levelParams(lv).fuelSeconds;
    const v = oilFuel(tank);
    assert.ok(v > FUEL.OIL_MIN && v < FUEL.OIL_MAX, `level ${lv}: flask ${v} s of a ${tank} s tank`);
    const frac = v / tank;
    assert.ok(
      frac >= FUEL.OIL_FRACTION - 1e-9 && frac <= FUEL.OIL_FRACTION_END + 1e-9,
      `level ${lv}: the clamps never bind on the curve (${frac})`,
    );
    assert.ok(v < tank, `level ${lv}: a flask is never a whole tank`);
  }
});

test('no sprint: one walking speed, and the balance tables carry no sprint knobs', () => {
  // Sprint was removed in the unlocks wave (ARCHITECTURE.md §1). A stray knob left behind would be a
  // number that tunes nothing, which is how a later edit "fixes" a mechanic that no longer exists.
  for (const table of [PLAYER, FUEL]) {
    for (const key of Object.keys(table)) assert.ok(!/SPRINT/.test(key), `stale sprint knob ${key}`);
  }
  assert.ok(PLAYER.WALK_SPEED > 0);
});

test('gapSafety: headroom ramps over the size curve and never reaches 1', () => {
  assert.equal(gapSafety(1), FUEL.GAP_SAFETY);
  assert.equal(gapSafety(CAP_LEVEL), FUEL.GAP_SAFETY_END);
  assert.equal(gapSafety(1e6), FUEL.GAP_SAFETY_END);
  assert.equal(gapSafety(NaN), FUEL.GAP_SAFETY);
  for (let lv = 1; lv <= 40; lv++) {
    const g = gapSafety(lv);
    assert.ok(g > 0 && g < 1, `level ${lv}: ${g} keeps the chain provably closed`);
    if (lv > 1) assert.ok(g >= gapSafety(lv - 1), `non-decreasing at level ${lv}`);
  }
});

// ─── Settings ────────────────────────────────────────────────────────────────────────────────

test('defaultSettings: a complete, fresh, in-range object every call', () => {
  const a = defaultSettings();
  const b = defaultSettings();
  assert.notEqual(a, b, 'callers own the object');
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), [...SETTING_KEYS].sort());
  assert.ok(a.volume >= 0 && a.volume <= 1);
  assert.ok(a.sensitivity >= 0.2 && a.sensitivity <= 3);
});

test('coerceSetting: clamps numbers, is strict about booleans, rejects unknown keys', () => {
  assert.equal(coerceSetting('volume', 0.5), 0.5);
  assert.equal(coerceSetting('volume', 4), 1);
  assert.equal(coerceSetting('volume', -4), 0);
  assert.equal(coerceSetting('volume', NaN), undefined);
  assert.equal(coerceSetting('volume', '0.5'), undefined, 'strings are not coerced');
  assert.equal(coerceSetting('sensitivity', 0.01), 0.2);
  assert.equal(coerceSetting('sensitivity', 99), 3);
  assert.equal(coerceSetting('scanlines', true), true);
  assert.equal(coerceSetting('scanlines', 1), true);
  assert.equal(coerceSetting('scanlines', 0), false);
  assert.equal(coerceSetting('scanlines', 'true'), undefined);
  assert.equal(coerceSetting('scanlines', 2), undefined);
  assert.equal(coerceSetting('nope', 1), undefined);
  assert.equal(coerceSetting('toString', 1), undefined, 'inherited properties are not settings');
  assert.equal(coerceSetting('volume', Infinity), undefined);
});

test('coerceSetting: mapMode is an enum — only a listed value is taken', () => {
  for (const mode of MAP_MODES) assert.equal(coerceSetting('mapMode', mode), mode);
  assert.equal(coerceSetting('mapMode', 'sideways'), undefined, 'an unlisted value is rejected');
  assert.equal(coerceSetting('mapMode', 1), undefined, 'a number is not a mode');
  assert.equal(coerceSetting('mapMode', true), undefined);
  assert.equal(coerceSetting('mapMode', null), undefined);
  assert.equal(defaultSettings().mapMode, 'corner', 'the corner window is the default');
  // The legacy boolean survives alongside it: other consumers (audio, touch, older call sites)
  // still read `minimap`, and main.js writes both on every cycle.
  assert.equal(typeof defaultSettings().minimap, 'boolean');
  // A persisted record from before this wave has no mapMode and must still load.
  const legacy = sanitizeSettings({ volume: 0.3, minimap: false });
  assert.equal(legacy.mapMode, 'corner', 'missing enum falls back to the default');
  assert.equal(legacy.minimap, false, 'the legacy boolean is still honoured');
});

test('sanitizeSettings: fills gaps, drops junk, survives any input', () => {
  assert.deepEqual(sanitizeSettings(undefined), defaultSettings());
  assert.deepEqual(sanitizeSettings(null), defaultSettings());
  assert.deepEqual(sanitizeSettings(42), defaultSettings());
  assert.deepEqual(sanitizeSettings('{}'), defaultSettings());
  const s = sanitizeSettings({ volume: 0.25, minimap: false, sensitivity: 100, junk: 'x' });
  assert.equal(s.volume, 0.25);
  assert.equal(s.minimap, false);
  assert.equal(s.sensitivity, 3);
  assert.equal(s.music, defaultSettings().music, 'untouched keys keep their default');
  assert.equal(/** @type {any} */ (s).junk, undefined);
  assert.deepEqual(Object.keys(s).sort(), [...SETTING_KEYS].sort());
});

test('sanitizeBest: only non-negative integers survive', () => {
  assert.deepEqual(sanitizeBest(undefined), { score: 0, level: 0 });
  assert.deepEqual(sanitizeBest({ score: 1200.7, level: 3.9 }), { score: 1200, level: 3 });
  assert.deepEqual(sanitizeBest({ score: -5, level: -1 }), { score: 0, level: 0 });
  assert.deepEqual(sanitizeBest({ score: '900', level: null }), { score: 0, level: 0 });
  assert.deepEqual(sanitizeBest({ score: NaN, level: Infinity }), { score: 0, level: 0 });
  assert.deepEqual(sanitizeBest([1, 2]), { score: 0, level: 0 });
});

// ─── The contract has to agree with the code (state gauntlet round 2) ────────────────────────

test('the documented drain ramp matches the shipped one, block for block', () => {
  // `DRAIN_PER_LEVEL`'s own doc block said "1.25x on level 10 and DRAIN_MAX (1.35x) from level 13"
  // while `DRAIN_MAX` forty lines below said 1.45 finishing at level 16, and the shipped ramp agreed
  // with the second. In a file whose entire value is its commentary, two adjacent doc blocks
  // contradicting each other is a real defect — so the numbers the comments quote are asserted.
  assert.equal(FUEL.DRAIN_MAX, 1.45, 'the ceiling both doc blocks now quote');
  assert.ok(Math.abs(drainRate(10) - 1.25) < 0.005, `drainRate(10) = ${drainRate(10)}, documented 1.25x`);
  assert.ok(Math.abs(drainRate(15) - 1.42) < 0.005, `drainRate(15) = ${drainRate(15)}, documented 1.42x`);
  assert.equal(drainRate(16), FUEL.DRAIN_MAX, 'the ramp finishes at level 16, as DRAIN_MAX says');
  assert.ok(drainRate(15) < FUEL.DRAIN_MAX, 'and has not finished at the size cap');
});

test('ARCHITECTURE.md quotes the GAP_SAFETY and LOW_FRACTION values this module actually exports', () => {
  // CLAUDE.md makes ARCHITECTURE.md binding, and it drifted: it documented GAP_SAFETY 0.7 -> 0.8 in
  // two places long after 0.62/0.62 shipped. Documentation drift is invisible to every other test in
  // this repo, so this one greps the contract and fails loudly when a tuning number moves without it.
  const doc = readFileSync(new URL('../../ARCHITECTURE.md', import.meta.url), 'utf8');
  /**
   * Every number ARCHITECTURE.md attributes to `FUEL.<name>`, in the form `FUEL.NAME` followed
   * *immediately* by a number — "`FUEL.GAP_SAFETY` 0.62" or "`FUEL.LOW_FRACTION` (0.35)".
   *
   * The run of characters allowed between the two excludes a comma and a newline on purpose. Prose
   * like "(`FUEL.DRAIN_MAX`, 1.42x at the cap, 1.45x from level 16)" quotes the ramp, not the
   * constant, and a looser pattern reported it as drift — a green gate nobody can trust is worse
   * than no gate, and so is a red one that cries wolf.
   * A value the contract writes as a **percentage** ("3.5 %/level" for 0.035) is converted back,
   * so the gate reads the contract the way a person does instead of demanding one spelling.
   * @param {string} name
   * @returns {number[]} values in the constant's own units
   */
  function quoted(name) {
    // `(?![A-Z_])` is a word boundary for SCREAMING_CASE: without it `FUEL.DRAIN` matches inside
    // `FUEL.DRAIN_MAX` and reports the ceiling as drift in the base rate. Deriving the names from
    // the export instead of hand-listing them is what exposed that — the hand-written list happened
    // not to contain any name that was a prefix of another.
    const re = new RegExp('FUEL\\.' + name + '(?![A-Z_])`?\\**[^0-9\\n,;]{0,10}(\\d+(?:\\.\\d+)?)\\s*(%?)', 'g');
    /** @type {number[]} */
    const found = [];
    for (const m of doc.matchAll(re)) found.push(m[2] === '%' ? Number(m[1]) / 100 : Number(m[1]));
    return found;
  }
  // The names are DERIVED from the export, not transcribed. A hand-written list
  // (`['GAP_SAFETY', 'LOW_FRACTION', …]`) would be a copy of the thing being guarded: add a new
  // tuning constant, document it, let it drift, and the gate stays green because the constant was
  // never on the list. Every numeric key of `FUEL` that the contract actually quotes is checked,
  // so the gate grows by itself.
  const numeric = Object.keys(FUEL).filter((k) => typeof (/** @type {any} */ (FUEL)[k]) === 'number');
  assert.ok(numeric.length >= 10, `FUEL's numeric keys were read (${numeric.length})`);

  /** @type {string[]} */
  const documented = [];
  for (const name of numeric) {
    const values = quoted(name);
    if (values.length === 0) continue; // the contract need not quote every constant
    documented.push(name);
    const expected = /** @type {Record<string, number>} */ (FUEL)[name];
    for (const v of values) {
      assert.equal(v, expected, `ARCHITECTURE.md quotes FUEL.${name} as ${v}; the module exports ${expected}`);
    }
  }

  // A FLOOR, not a pin: if the extraction ever silently matches nothing — the file moves, the
  // contract is reformatted, the regex rots — every assertion above becomes vacuous and the gate
  // would pass while checking exactly zero things. This is the line that notices its own blindness.
  assert.ok(
    documented.length >= 4,
    `ARCHITECTURE.md should quote several FUEL constants; the parse found ${documented.length} ` +
      `(${documented.join(', ')}) — if the contract moved or was reformatted, fix this gate`,
  );
  // And the ones the drift was actually found in must still be among them.
  for (const name of ['GAP_SAFETY', 'GAP_SAFETY_END', 'LOW_FRACTION']) {
    assert.ok(documented.includes(name), `ARCHITECTURE.md must keep documenting FUEL.${name}`);
  }
});
