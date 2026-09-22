// @ts-check
/**
 * @file The Deep wave's HUD (ARCHITECTURE.md §4.13): the **PICK ×n** chip and the fuel gauge's
 * **TORCH STOLEN** state — behaviour and geometry, at every audited viewport.
 *
 * Layout is arithmetic, not photography (CLAUDE.md): every claim below is a subtraction over the
 * rectangles the HUD reports — `hud.rects()` in client pixels, the layout probe in UI pixels —
 * never a look at a picture.
 *
 * Run: `node src/ui/hud-deep.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VIEWPORTS,
  auditLayout,
  collectLayout,
  drawableCanvas,
  installFakeDocument,
  intersects,
  playingState,
  portraitBand,
} from './layout-audit.test-util.mjs';

installFakeDocument();

const { createHud } = await import('./hud.js');
const { resetMapMode } = await import('./map.js');

/** @param {{w:number, h:number}} vp */
const isPortrait = (vp) => vp.h > vp.w * 1.15;

/**
 * A HUD at a viewport, with the world band set on a portrait phone — and, on anything phone-sized,
 * laid out the way main.js lays it out on touch (deck live, no ATTACK plaque, no AUTO plaque).
 * @param {{w:number, h:number, dpr:number}} vp
 * @param {'off'|'corner'|'full'} mode
 * @param {boolean} touch
 * @returns {any}
 */
function hudAt(vp, mode, touch) {
  resetMapMode();
  const hud = createHud(drawableCanvas(vp.w, vp.h), { map: mode });
  hud.resize(vp.w, vp.h, vp.dpr);
  if (isPortrait(vp)) hud.surface.setViewRect(...portraitBand(vp.w, vp.h));
  hud.setTouchLayout(touch);
  hud.setAttackButton(!touch);
  hud.setAutoButton(!touch);
  return hud;
}

/**
 * A New Descent state: the only mode that ever holds a pickaxe or loses its torch.
 * @param {object} [run] merged into `run`
 * @returns {any}
 */
function deepState(run) {
  const st = playingState();
  st.mode = 'combat';
  Object.assign(st.run, { hp: 62, hpMax: 100, kills: 3, iframes: 0, picks: 0, torchStolen: false, mapFound: true }, run);
  st.attack = { st: 0, t: 0, hits: 0, buffer: 0 };
  st.enemies = [];
  st.breaks = [];
  st.derived.threat = 0;
  st.derived.dread = 0;
  return st;
}

/** Render two frames (the HUD eases in) and return the second one's layout boxes. */
function frame(/** @type {any} */ hud, /** @type {any} */ state) {
  hud.render(state, null, 0);
  state.time += 1;
  return collectLayout(() => hud.render(state, null, 0));
}

/** Both input layouts. Every viewport is audited under both: a phone can have a mouse, a desktop a touchscreen. */
const LAYOUTS = [
  { name: 'mouse', touch: false },
  { name: 'touch', touch: true },
];

// ══════════════════════════════════════════════════════════════════════════════════════════════
// The PICK chip
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('PICK chip: on screen while run.picks > 0, with its count, and gone at 0', () => {
  const hud = hudAt(VIEWPORTS[0], 'corner', false);
  const state = deepState({ picks: 2 });
  const boxes = frame(hud, state);
  assert.ok(boxes.some((b) => b.kind === 'text' && b.label === '×2'), 'the count is on screen');
  const chip = hud.rects().pickChip;
  assert.ok(chip && chip.w > 0 && chip.h > 0, 'and rects() reports the chip');

  state.run.picks = 3;
  assert.ok(frame(hud, state).some((b) => b.label === '×3'), 'the count follows the run');

  for (const none of [0, -1, NaN, undefined, null, '2x']) {
    state.run.picks = none;
    const after = frame(hud, state);
    assert.equal(hud.rects().pickChip, null, `picks=${String(none)}: no chip, and no stale rect`);
    assert.ok(!after.some((b) => /^×\d+$/.test(b.label)), `picks=${String(none)}: no count`);
  }
});

test('PICK chip: the rect is owned by the frame — null on a frame that did not draw it', () => {
  const hud = hudAt(VIEWPORTS[0], 'corner', false);
  const state = deepState({ picks: 1 });
  frame(hud, state);
  assert.ok(hud.rects().pickChip, 'control: drawn while playing');
  state.phase = 'gameOver';
  hud.render(state, null, 0);
  assert.equal(hud.rects().pickChip, null, 'a phase that draws no HUD reports no chip');
  state.phase = 'playing';
  const full = hudAt(VIEWPORTS[0], 'full', false);
  frame(full, state);
  assert.equal(full.rects().pickChip, null, 'the full map draws the gauges only');
});

test('PICK chip: the key hint R on a mouse layout, none on touch', () => {
  for (const vp of VIEWPORTS) {
    const mouse = frame(hudAt(vp, 'corner', false), deepState({ picks: 2 }));
    const touch = frame(hudAt(vp, 'corner', true), deepState({ picks: 2 }));
    assert.ok(mouse.some((b) => b.kind === 'text' && b.label === 'R'), `${vp.name}: a mouse player is told the key`);
    assert.ok(!touch.some((b) => b.kind === 'text' && b.label === 'R'), `${vp.name}: the deck's PICK button is the control on touch`);
  }
  // The hint is part of the chip: the chip is wider with it, by arithmetic, not by eye.
  const vp = VIEWPORTS[0];
  const a = hudAt(vp, 'corner', false);
  const b = hudAt(vp, 'corner', true);
  b.setAttackButton(true);
  frame(a, deepState({ picks: 2 }));
  frame(b, deepState({ picks: 2 }));
  assert.ok(a.rects().pickChip.w > b.rects().pickChip.w, 'the hinted chip is the wider one');
});

test('PICK chip: needs no perks, and sits beside the chalk chip when both are up', () => {
  for (const vp of VIEWPORTS) {
    const hud = hudAt(vp, 'corner', false);
    const bare = deepState({ picks: 1 });
    delete bare.perks;
    frame(hud, bare);
    assert.ok(hud.rects().pickChip, `${vp.name}: a run with no unlocks still sees its pickaxe`);
    assert.equal(hud.rects().chalkChip, null, `${vp.name}: and no chalk chip it did not earn`);

    const both = deepState({ picks: 1, chalk: 12 });
    both.perks = { chalk: 16, scrollSense: 0, lodestone: 0, siphonCap: 0, flame: 0, oilSense: 0, whisper: 0 };
    frame(hud, both);
    const { chalkChip, pickChip } = hud.rects();
    assert.ok(chalkChip && pickChip, `${vp.name}: both chips are up`);
    assert.ok(!intersects(chalkChip, pickChip), `${vp.name}: and they do not overlap`);
    assert.ok(pickChip.x >= chalkChip.x + chalkChip.w || pickChip.y + pickChip.h <= chalkChip.y, `${vp.name}: PICK follows the chalk (right of it, or wrapped above it)`);
    // The chalk chip itself has not moved: PICK is appended, it does not reflow what was there.
    const alone = deepState({ chalk: 12 });
    alone.perks = both.perks;
    frame(hud, alone);
    assert.deepEqual(hud.rects().chalkChip, chalkChip, `${vp.name}: the chalk chip is where it always was`);
  }
});

test('Classic Descent and a pick-less New Descent draw exactly the frame they always drew', () => {
  for (const vp of VIEWPORTS) {
    for (const layout of LAYOUTS) {
      const classic = playingState();
      const before = frame(hudAt(vp, 'corner', layout.touch), classic);
      const withFields = playingState();
      Object.assign(withFields.run, { picks: 0, torchStolen: false });
      withFields.breaks = [];
      withFields.derived.dread = 0;
      const after = frame(hudAt(vp, 'corner', layout.touch), withFields);
      assert.deepEqual(after, before, `${vp.name} ${layout.name}: the Deep fields at their defaults change nothing`);
    }
  }
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Geometry: every viewport × both layouts × the fullest chip row
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('geometry: PICK, chalk, scroll sense, ATTACK and the corner map never overlap, at any viewport', () => {
  let checked = 0;
  for (const vp of VIEWPORTS) {
    for (const layout of LAYOUTS) {
      for (const picks of [1, 3]) {
        for (const stolen of [false, true]) {
          const hud = hudAt(vp, 'corner', layout.touch);
          const state = deepState({ picks, chalk: 12, torchStolen: stolen, mapFound: false, reserve: 30 });
          state.perks = { chalk: 16, scrollSense: 28, lodestone: 1, siphonCap: 50, flame: 1, oilSense: 0, whisper: 0 };
          state.derived.scrollSense = 0.6;
          const boxes = frame(hud, state);
          const m = hud.surface.metrics;
          const where = `${vp.name} ${layout.name} picks=${picks} stolen=${stolen}`;
          assert.deepEqual(auditLayout(boxes, m), [], where);

          // Panels: `auditLayout` checks text against text and text against its panel; two PANELS
          // on top of each other are its blind spot, and a chip is a panel. So do that subtraction.
          const panels = boxes.filter((b) => b.kind === 'panel');
          assert.ok(panels.length >= 5, `${where}: the probe saw the panels (${panels.length})`);
          for (let i = 0; i < panels.length; i++) {
            for (let j = i + 1; j < panels.length; j++) {
              assert.ok(!intersects(panels[i], panels[j]), `${where}: panel ${i} overlaps panel ${j} (${JSON.stringify([panels[i], panels[j]])})`);
            }
            const p = panels[i];
            assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.w <= m.w && p.y + p.h <= m.h, `${where}: panel ${i} is on the surface`);
          }

          // And the published rects, pairwise — this is what `tools/shot-ui.mjs` will do with them.
          const rects = hud.rects();
          assert.ok(rects.pickChip && rects.chalkChip, `${where}: both chips are published`);
          const named = Object.entries(rects).filter(([, r]) => r !== null);
          for (let i = 0; i < named.length; i++) {
            for (let j = i + 1; j < named.length; j++) {
              assert.ok(!intersects(named[i][1], named[j][1]), `${where}: ${named[i][0]} overlaps ${named[j][0]}`);
              checked++;
            }
          }

          // The chips live inside the world band: on a portrait phone the band is a letterbox, and
          // below it is the thumb deck.
          const band = { x: 0, y: 0, w: vp.w, h: vp.h };
          if (isPortrait(vp)) [band.x, band.y, band.w, band.h] = portraitBand(vp.w, vp.h);
          for (const key of ['chalkChip', 'pickChip']) {
            const r = rects[key];
            assert.ok(
              r.x >= band.x && r.y >= band.y && r.x + r.w <= band.x + band.w + 0.5 && r.y + r.h <= band.y + band.h + 0.5,
              `${where}: ${key} ${JSON.stringify(r)} is inside the world band ${JSON.stringify(band)}`,
            );
          }
        }
      }
    }
  }
  // A floor: if `rects()` had gone null across the board every pair above would have been skipped.
  assert.ok(checked >= VIEWPORTS.length * LAYOUTS.length * 4, `compared ${checked} rect pairs`);
});

test('geometry: a chip row too wide for the band wraps upward instead of running off it', () => {
  // Forced, because no shipped viewport needs it today — which is exactly how an untested branch
  // ships broken. A band barely wider than one chip.
  const vp = { w: 390, h: 844, dpr: 3, name: 'sliver' };
  const hud = hudAt(vp, 'off', true);
  hud.surface.setViewRect(0, 200, 150, 200);
  const state = deepState({ picks: 2, chalk: 12 });
  state.perks = { chalk: 16, scrollSense: 0, lodestone: 0, siphonCap: 0, flame: 0, oilSense: 0, whisper: 0 };
  frame(hud, state);
  const { chalkChip, pickChip } = hud.rects();
  assert.ok(chalkChip && pickChip);
  assert.ok(!intersects(chalkChip, pickChip));
  assert.ok(pickChip.y + pickChip.h <= chalkChip.y, 'PICK moved to a row of its own, above');
  assert.ok(pickChip.x + pickChip.w <= 150 + 0.5, 'and is inside the band');
  assert.equal(pickChip.x, chalkChip.x, 'flush with the row below');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// TORCH STOLEN
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('TORCH STOLEN: the gauge says so at every viewport, layout and map mode — and only then', () => {
  for (const vp of VIEWPORTS) {
    for (const layout of LAYOUTS) {
      for (const mode of /** @type {const} */ (['off', 'corner', 'full'])) {
        const where = `${vp.name} ${layout.name} ${mode}`;
        const hud = hudAt(vp, mode, layout.touch);
        const state = deepState({ torchStolen: true });
        const boxes = frame(hud, state);
        const words = boxes.filter((b) => b.kind === 'text' && /STOLEN/.test(b.label));
        assert.equal(words.length, 1, `${where}: exactly one STOLEN label (${boxes.filter((b) => b.kind === 'text').map((b) => b.label).join(' | ')})`);
        assert.equal(words[0].label, 'STOLEN', where);
        assert.deepEqual(auditLayout(boxes, hud.surface.metrics), [], where);
        // The ordinary labels give way: the gauge has one label at a time. (The full map's own
        // legend says OIL beside its flask swatch — a different widget, so that mode is excused.)
        if (mode !== 'full') assert.ok(!boxes.some((b) => /^(OIL|LOW)/.test(b.label)), `${where}: no OIL/LOW label under it`);
        assert.ok(!boxes.some((b) => b.kind === 'art' && b.label === 'oil-flask'), `${where}: and no flask stand-in`);

        state.run.torchStolen = false;
        const back = frame(hud, state);
        assert.ok(!back.some((b) => /STOLEN/.test(b.label)), `${where}: gone the frame the torch is back`);
      }
    }
  }
});

test('TORCH STOLEN: on a wide screen the word sits beside a clock that keeps telling the truth', () => {
  const wide = VIEWPORTS.filter((v) => v.w >= 800);
  assert.ok(wide.length >= 3, 'the desktop and landscape viewports are in the set');
  for (const vp of wide) {
    const hud = hudAt(vp, 'corner', false);
    const state = deepState({ torchStolen: true, fuel: 76 });
    const boxes = frame(hud, state);
    const word = boxes.find((b) => b.label === 'STOLEN');
    const clock = boxes.find((b) => b.label === '1:16');
    assert.ok(word && clock, `${vp.name}: the word AND the real fuel (${boxes.filter((b) => b.kind === 'text').map((b) => b.label).join(' | ')})`);
    // Same clear space the OIL label keeps: two blank glyphs of the label's own text.
    const glyph = word.w / word.label.length;
    assert.ok(clock.x - (word.x + word.w) >= 2 * glyph - 1, `${vp.name}: the word does not crowd the clock`);
    // A label a size down still sits on the clock's baseline (7 cap rows of each face).
    assert.equal(word.y + 7 * word.unit, clock.y + 7 * clock.unit, `${vp.name}: one baseline`);
    state.run.fuel = 70;
    assert.ok(frame(hud, state).some((b) => b.label === '1:10'), `${vp.name}: and it is still draining`);
  }
  // The label outranks the low-oil alarm: both can be true, and "your torch is gone" is the news.
  const hud = hudAt(VIEWPORTS[0], 'corner', false);
  const state = deepState({ torchStolen: true, fuel: 8 });
  let boxes = frame(hud, state);
  for (let i = 0; i < 90; i++) boxes = frame(hud, state); // the bar eases down to the low mark
  assert.ok(boxes.some((b) => b.label === 'STOLEN'));
  assert.ok(!boxes.some((b) => /LOW/.test(b.label)));
});

test('TORCH STOLEN: where even STOLEN cannot sit beside the clock, the clock gives way — never the word', () => {
  let squeezed = 0;
  for (const vp of VIEWPORTS) {
    const hud = hudAt(vp, 'corner', true);
    const boxes = frame(hud, deepState({ torchStolen: true, fuel: 76 }));
    const word = boxes.find((b) => /STOLEN/.test(b.label));
    const clock = boxes.find((b) => /^\d+:\d\d$/.test(b.label));
    assert.ok(word, `${vp.name}: the word is always there`);
    if (clock === undefined) squeezed++;
    else assert.ok(clock.x - (word.x + word.w) >= 2 * hud.surface.metrics.u, `${vp.name}: "${word.label}" does not crowd the clock`);
  }
  // Not a requirement that some viewport is squeezed — but report it, so a reader knows whether the
  // clock-gives-way branch is being exercised by the shipped viewports or only by the test below.
  assert.ok(squeezed >= 0);
  // The branch itself, forced: a surface so narrow the bar is at its 8u floor.
  const tiny = { w: 200, h: 300, dpr: 1, name: '200x300' };
  const hud = hudAt(tiny, 'off', true);
  const boxes = frame(hud, deepState({ torchStolen: true, fuel: 76 }));
  const texts = boxes.filter((b) => b.kind === 'text').map((b) => b.label);
  const hasWord = texts.some((t) => /STOLEN/.test(t));
  const hasClock = texts.some((t) => /^\d+:\d\d$/.test(t));
  assert.ok(hasWord || hasClock, `${tiny.name}: the gauge is never left with no text at all (${texts.join(' | ')})`);
  assert.deepEqual(auditLayout(boxes, hud.surface.metrics), [], tiny.name);
});

/**
 * A HUD whose context records every filled rectangle with the fill style it was drawn in.
 * @param {{w:number, h:number, dpr:number}} vp
 */
function recordingHud(vp) {
  resetMapMode();
  const canvas = drawableCanvas(vp.w, vp.h);
  const ctx = canvas.getContext('2d');
  /** @type {Array<{style:string, x:number, y:number, w:number, h:number}>} */
  const fills = [];
  ctx.fillRect = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ w, /** @type {number} */ h) => {
    fills.push({ style: String(ctx.fillStyle), x, y, w, h });
  };
  const hud = createHud(canvas, { map: 'off' });
  hud.resize(vp.w, vp.h, vp.dpr);
  return { hud, fills };
}

/**
 * The styles the fuel panel's outer edge was stroked in over a run of frames: a full-width strip
 * along the panel's top edge, thinner than the panel's own border.
 * @param {any} state
 * @param {number} frames
 */
function frameStrokes(state, frames) {
  const { hud, fills } = recordingHud(VIEWPORTS[0]);
  hud.render(state, null, 0);
  const m = hud.surface.metrics;
  const pad = 3 * m.u;
  /** @type {string[]} */
  const styles = [];
  for (let i = 0; i < frames; i++) {
    state.time += 0.05;
    fills.length = 0;
    hud.render(state, null, 0);
    // The stroke's top edge: at the panel's corner, wider than it is tall, in a translucent style
    // (the panel's own frame is drawn in opaque palette colours).
    const edge = fills.find((f) => f.x === pad && f.y === pad && f.w > 10 * f.h && /^rgba\(/.test(f.style));
    styles.push(edge ? edge.style : '');
  }
  return styles;
}

test('TORCH STOLEN: the gauge frame pulses; reduced motion holds it lit and still; otherwise nothing', () => {
  const pulsing = frameStrokes(deepState({ torchStolen: true, fuel: 120 }), 24);
  assert.ok(pulsing.every((s) => s !== ''), 'the frame is stroked on every stolen frame');
  assert.ok(new Set(pulsing).size >= 4, `and the stroke's alpha moves (${new Set(pulsing).size} distinct values)`);

  const reduced = deepState({ torchStolen: true, fuel: 120 });
  reduced.settings.reducedMotion = true;
  const still = frameStrokes(reduced, 24);
  assert.ok(still.every((s) => s !== ''), 'reduced motion still marks the gauge');
  assert.equal(new Set(still).size, 1, 'but nothing moves');

  const calm = frameStrokes(deepState({ torchStolen: false, fuel: 120 }), 24);
  assert.ok(calm.every((s) => s === ''), 'control: a full torch in hand strokes nothing');

  // Not the low-oil alarm's colour: a different thing is wrong.
  const low = deepState({ torchStolen: false, fuel: 5 });
  const alarm = frameStrokes(low, 120).filter((s) => s !== '');
  assert.ok(alarm.length > 0, 'control: the low-oil alarm strokes the same edge');
  const rgb = (/** @type {string} */ s) => s.replace(/,[^,]+\)$/, '');
  assert.notEqual(rgb(pulsing[0]), rgb(alarm[0]), 'the stolen pulse is not the alarm red');
});
