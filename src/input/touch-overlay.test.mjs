// @ts-check
/**
 * @file Unit tests for `src/input/touch-overlay.js` in isolation.
 * Run: `node src/input/touch-overlay.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTouchOverlay, DECK, SYS_ROW_MAX_W, PRIMARY_ROW_MAX_W } from './touch-overlay.js';
import { STICK_ZONE_FRACTION } from './input.js';
import { createFakeEnv } from './fake-dom.test-util.mjs';

/**
 * Pull a pixel length out of a MOUNTED node's inline style. Throws rather than defaulting: a
 * silently-zero measurement would let a clearance check pass for the wrong reason, which is the
 * failure mode this whole file exists to avoid.
 * @param {any} node
 * @param {RegExp} re  one capture group, the number
 * @param {string} what
 * @returns {number}
 */
function px(node, re, what) {
  const hit = re.exec(node.style.cssText);
  assert.ok(hit, `could not measure ${what} from the mounted node`);
  return Number(hit[1]);
}

/**
 * Width of the mounted system row, measured from its own buttons and its own gap rather than
 * recomputed from `DECK`.
 * @param {{bar:any}} m
 * @returns {number} CSS px
 */
function measureSysRow(m) {
  const gap = px(m.bar, /(?:^|;)gap:(\d+)px/, "the system row's gap");
  /** @type {any[]} */
  const buttons = m.bar.childNodes;
  let w = 0;
  for (let i = 0; i < buttons.length; i++) {
    w += px(buttons[i], /(?:^|;)width:(\d+)px/, `system button ${i}`);
    if (i > 0) w += gap;
  }
  return w;
}

/**
 * Width of the mounted PRIMARY row as it is currently displayed: the buttons whose `display` is not
 * `none`, plus the row's own gap between them. Measured, not recomputed from `DECK` — and it
 * refuses to measure a button whose width is not FIXED, because a clearance that rests on a
 * `min-width` is a promise about the device's substitute font, not about this layout.
 * @param {{primary:any}} m
 * @returns {{width:number, shown:string[]}} CSS px, and the labels that were counted
 */
function measurePrimaryRow(m) {
  const gap = px(m.primary, /(?:^|;)gap:(\d+)px/, "the primary row's gap");
  /** @type {any[]} */
  const buttons = m.primary.childNodes;
  /** @type {string[]} */
  const shown = [];
  let width = 0;
  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i];
    // `style.display` is what `update()` writes; the birth value lives in cssText.
    const display = b.style.display !== undefined && b.style.display !== '' ? b.style.display : 'flex';
    if (display === 'none') continue;
    const w = px(b, /(?:^|;)width:(\d+)px/, `primary-row button "${b.textContent}"`);
    const minW = px(b, /(?:^|;)min-width:(\d+)px/, `the min-width of "${b.textContent}"`);
    assert.equal(minW, w, `"${b.textContent}": min-width may not exceed the fixed width`);
    assert.match(b.style.cssText, /flex:0 0 auto/, `"${b.textContent}" neither grows nor shrinks`);
    assert.match(b.style.cssText, /box-sizing:border-box/, `"${b.textContent}": the border is inside the width`);
    if (shown.length > 0) width += gap;
    width += w;
    shown.push(b.textContent);
  }
  return { width, shown };
}

/**
 * The viewports the deck's clearances are promised at: [label, CSS px wide, safe-area-inset-right].
 * One list for both rows, so a device added for one is a device checked for the other.
 * @type {[string, number, number][]}
 */
const PHONE_VIEWPORTS = [
  ['the narrowest promised width', DECK.MIN_SAFE_WIDTH, 0],
  ['portrait 375px (iPhone SE)', 375, 0],
  ['portrait 390px (iPhone 14)', 390, 0],
  ['portrait 412px (Pixel)', 412, 0],
  ['landscape 844px', 844, 0],
  // A notched phone on its side puts the cutout on one edge, and the deck's padding carries an
  // `env(safe-area-inset-right)` term precisely for it. Without a case here the clearance was
  // proven only for a device with NO right inset — i.e. not for the iPhone the deck was designed
  // on. 44px is what iOS reports beside the sensor housing. Portrait stays at 0 deliberately: a
  // notched phone's right inset is a landscape phenomenon.
  ['landscape 844px, notch on the right (44px inset)', 844, 44],
  ['landscape 736px, notch on the right (44px inset)', 736, 44],
];

/**
 * The deck's right padding as a browser would resolve it, for a given `safe-area-inset-right`.
 * Parsed out of the mounted node, so dropping the `env()` term trips this rather than a player.
 * @param {{deck:any}} m
 * @param {number} safeAreaRight  CSS px the device reports for the right inset
 * @returns {number} CSS px
 */
function measureDeckRightPad(m, safeAreaRight) {
  const inset = px(
    m.deck,
    /padding:0 calc\(env\(safe-area-inset-right,\s*0px\)\s*\+\s*(\d+)px\)/,
    "the deck's right padding",
  );
  return inset + safeAreaRight;
}

/** @param {{onAction?: (a:any) => void}} [opts] */
function mount(opts) {
  const env = createFakeEnv();
  /** @type {string[]} */
  const fired = [];
  const overlay = createTouchOverlay(env.touchRoot, {
    document: env.document,
    onAction: (a) => {
      fired.push(a);
      if (opts && opts.onAction) opts.onAction(a);
    },
  });
  const layer = /** @type {any} */ (overlay.element);
  // Ring, knob, the stick's resting mark, then the thumb deck: a system row (CHALK / MAP / PAUSE)
  // above the mode's primary button (ATTACK or AUTO). Named here so a test reads the structure
  // rather than an index (§4.12).
  const home = layer.childNodes[2];
  const deck = layer.childNodes[3];
  const bar = deck.childNodes[0];
  const primary = deck.childNodes[1];
  return { env, overlay, fired, layer, home, deck, bar, primary };
}

test('mounts one layer with the stick and both buttons', () => {
  const m = mount();
  assert.equal(m.env.touchRoot.childNodes.length, 1);
  assert.ok(m.layer.findByText('PAUSE'));
  assert.ok(m.layer.findByText('MAP'));
  // Ring + knob + the stick's resting mark + the thumb deck.
  assert.equal(m.layer.childNodes.length, 4);
  m.overlay.destroy();
});

test('the buttons are exposed to assistive tech; only the stick decoration is hidden', () => {
  // These are the ONLY controls a phone player has. The layer used to carry aria-hidden="true",
  // which removed every one of them from the accessibility tree and made the role/aria-label on
  // each button — and the aria-pressed toggled on AUTO — dead attributes plus a wasted DOM write
  // per toggle. The module said both things at once; it now says one: decoration is hidden,
  // controls are controls.
  const m = mount();
  assert.equal(m.layer.attributes['aria-hidden'], undefined, 'the deck is not hidden wholesale');
  const [ring, knob, home] = m.layer.childNodes;
  for (const [label, node] of /** @type {[string, any][]} */ ([
    ['the stick ring', ring],
    ['the thumb knob', knob],
    ['the resting mark', home],
  ])) {
    assert.equal(node.attributes['aria-hidden'], 'true', `${label} is decoration`);
  }
  for (const label of ['PAUSE', 'MAP', 'CHALK', 'ATTACK', 'AUTO', 'PICK']) {
    const btn = m.layer.findByText(label);
    assert.ok(btn, `${label} exists`);
    assert.equal(btn.attributes['aria-hidden'], undefined, `${label} is not hidden`);
    assert.equal(btn.attributes.role, 'button', `${label} announces itself as a button`);
    assert.equal(btn.attributes['aria-label'], label, `${label} is named`);
  }
  m.overlay.destroy();
});

test('style follows the art direction and stays out of the gesture path', () => {
  const m = mount();
  // The layer never eats touches — only the buttons opt back in.
  assert.match(m.layer.style.cssText, /pointer-events:none/);
  const pause = m.layer.findByText('PAUSE');
  assert.match(pause.style.cssText, /pointer-events:auto/);
  // Chunky 2px gold border on translucent dark, square corners (no border-radius).
  assert.match(pause.style.cssText, /border:2px solid #d9a441/);
  assert.match(pause.style.cssText, /color:#d9a441/);
  assert.doesNotMatch(pause.style.cssText, /border-radius/);
  // Comfortable hit target (Apple/Google both say 44px minimum).
  assert.match(pause.style.cssText, new RegExp('min-width:' + DECK.SYS_MIN_W + 'px'));
  assert.match(pause.style.cssText, new RegExp('min-height:' + DECK.SYS_MIN_H + 'px'));
  assert.ok(DECK.SYS_MIN_W >= 44 && DECK.SYS_MIN_H >= 44, 'a system button is at least a 44px target');
  // The primary button is several times that, because it is the one pressed constantly (§4.12).
  const attack = m.layer.findByText('ATTACK');
  assert.match(attack.style.cssText, new RegExp('min-width:' + DECK.PRIMARY_W + 'px'));
  assert.ok(
    DECK.PRIMARY_W * DECK.PRIMARY_H >= 3 * DECK.SYS_MIN_W * DECK.SYS_MIN_H,
    'the primary button dwarfs a system button',
  );
  // Safe-area insets are respected on notched phones — the BOTTOM and right ones now, because the
  // deck is anchored to the bottom right and the home indicator is the hardware in its way.
  assert.match(m.deck.style.cssText, /env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(m.deck.style.cssText, /env\(safe-area-inset-right,\s*0px\)/);
  assert.doesNotMatch(m.deck.style.cssText, /safe-area-inset-top/, 'nothing in the deck is top-anchored');
  m.overlay.destroy();
});

test('buttons fire on press, invert while held and restore on release', () => {
  const m = mount();
  const pause = m.layer.findByText('PAUSE');
  const idle = pause.style.cssText;

  pause.dispatchEvent({ type: 'touchstart', cancelable: true });
  assert.deepEqual(m.fired, ['pause']);
  assert.equal(pause.style.background, '#d9a441', 'inverted while held');
  assert.equal(pause.style.color, '#10131c');

  // Re-entrant touchstart (multi-finger) must not double-fire.
  pause.dispatchEvent({ type: 'touchstart', cancelable: true });
  assert.deepEqual(m.fired, ['pause']);

  pause.dispatchEvent({ type: 'touchend' });
  // Back to the system skin's stone body — near-opaque, so the button has an actual body over the
  // black control deck rather than reading as a wireframe outline (§4.12).
  assert.equal(pause.style.background, 'rgba(19,24,34,0.92)');
  assert.equal(pause.style.transform, '');
  assert.ok(idle.length > 0);

  m.layer.findByText('MAP').dispatchEvent({ type: 'touchstart', cancelable: true });
  assert.deepEqual(m.fired, ['pause', 'map']);
  m.overlay.destroy();
});

test('a button press never reaches the canvas underneath', () => {
  const m = mount();
  /** @type {any} */
  const ev = { type: 'touchstart', cancelable: true, bubbles: true };
  m.layer.findByText('MAP').dispatchEvent(ev);
  assert.equal(ev.propagationStopped, true, 'the look-drag handler must not see this touch');
  assert.equal(ev.defaultPrevented, true, 'and the browser must not zoom on it');
  m.overlay.destroy();
});

test('the synthetic click that follows a tap is ignored', () => {
  const m = mount();
  const pause = m.layer.findByText('PAUSE');
  pause.dispatchEvent({ type: 'touchstart', cancelable: true });
  pause.dispatchEvent({ type: 'touchend' });
  pause.dispatchEvent({ type: 'click' }); // mobile browsers emit this ~300ms later
  assert.deepEqual(m.fired, ['pause'], 'one tap, one action');
  m.overlay.destroy();
});

test('a genuine mouse click still works (hybrid laptops)', () => {
  const m = mount();
  m.layer.findByText('MAP').dispatchEvent({ type: 'click' });
  assert.deepEqual(m.fired, ['map']);
  m.overlay.destroy();
});

test('setStick shows, moves and hides the virtual stick', () => {
  const m = mount();
  const ring = m.layer.childNodes[0];
  const knob = m.layer.childNodes[1];
  assert.match(ring.style.cssText, /opacity:0/);

  m.overlay.setStick(true, 100, 500, 130, 470);
  assert.equal(ring.style.opacity, '1');
  assert.equal(knob.style.opacity, '1');
  assert.equal(ring.style.transform, 'translate3d(100px,500px,0)');
  assert.equal(knob.style.transform, 'translate3d(130px,470px,0)');

  // Repeating the same position writes nothing new (cheap enough to call per touchmove).
  knob.style.transform = 'SENTINEL';
  m.overlay.setStick(true, 100, 500, 130, 470);
  assert.equal(knob.style.transform, 'SENTINEL');

  m.overlay.setStick(false, 0, 0, 0, 0);
  assert.equal(ring.style.opacity, '0');
  assert.equal(knob.style.opacity, '0');
  m.overlay.destroy();
});

test('the ATTACK button is ringed while the swing runs, and a release cannot wipe it (§4.12)', () => {
  const m = mount();
  const attack = m.layer.findByText('ATTACK');
  const playing = (/** @type {number} */ st) => ({
    phase: 'playing',
    mode: 'combat',
    run: { mapFound: true },
    attack: { st, t: 0, hits: 0 },
  });

  m.overlay.update(playing(0));
  assert.ok(!attack.style.outline, 'idle: no ring');
  m.overlay.update(playing(2));
  assert.match(attack.style.outline, /solid #d9a441/, 'lit while the blade is moving');

  // The press inversion owns background/colour/box-shadow; the lit ring is an `outline` precisely
  // so a thumb lifting mid-swing does not black it out.
  attack.dispatchEvent({ type: 'touchstart', cancelable: true });
  attack.dispatchEvent({ type: 'touchend' });
  assert.match(attack.style.outline, /solid #d9a441/, 'still lit after the release repaint');

  m.overlay.update(playing(0));
  assert.equal(attack.style.outline, '');

  // Classic Descent has no sword, so nothing lights however the state is shaped.
  m.overlay.update({ phase: 'playing', mode: 'classic', run: { mapFound: true }, attack: { st: 2 } });
  assert.equal(attack.style.outline, '');
  m.overlay.destroy();
});

test("the stick's resting mark shows the empty half of the deck is walkable (§4.12)", () => {
  // Once the buttons moved to the bottom right, the bottom left became a few hundred pixels of
  // black with nothing saying a drag there walks. The mark is that hint — and it is the stick's
  // *absence*, so exactly one ring is ever on screen.
  const m = mount();
  assert.match(m.home.style.cssText, /left:/, 'parked on the left, where the stick zone is');
  assert.match(m.home.style.cssText, /bottom:/);
  assert.match(m.home.style.cssText, /pointer-events:none/, 'a hint, not a target');
  // The fake DOM does not parse `cssText` into properties, so the birth state is read off the
  // declaration and the toggles off the properties the module writes.
  assert.match(m.home.style.cssText, /opacity:1/, 'visible before anything is touched');

  m.overlay.setStick(true, 60, 700, 60, 700);
  assert.equal(m.home.style.opacity, '0', 'the live stick replaces it');
  m.overlay.setStick(false, 0, 0, 0, 0);
  assert.equal(m.home.style.opacity, '1');
  m.overlay.destroy();
});

test('update() binds visibility to the phase and hides the stick with it', () => {
  const m = mount();
  const ring = m.layer.childNodes[0];
  m.overlay.setStick(true, 10, 10, 10, 10);
  assert.equal(ring.style.opacity, '1');

  m.overlay.update({ phase: 'paused' });
  assert.equal(m.layer.style.display, 'none');
  assert.equal(ring.style.opacity, '0', 'a menu takes over: drop the stick');
  // While hidden, the stick cannot be shown by a stray touch.
  m.overlay.setStick(true, 10, 10, 10, 10);
  assert.equal(ring.style.opacity, '0');

  m.overlay.update({ phase: 'playing' });
  assert.equal(m.layer.style.display, '');
  for (const phase of ['title', 'loading', 'levelComplete', 'gameOver']) {
    m.overlay.update({ phase });
    assert.equal(m.layer.style.display, 'none', phase);
  }
  // Missing/garbage state keeps the controls visible rather than stranding a touch player.
  m.overlay.update(null);
  assert.equal(m.layer.style.display, '');
  m.overlay.update(undefined);
  assert.equal(m.layer.style.display, '');
  m.overlay.destroy();
});

test('the MAP button never moves when the map mode changes (a second tap must land)', () => {
  const m = mount();
  const bar = m.bar;
  const mapBtn = m.layer.findByText('MAP');
  const snapshot = () => [bar.style.cssText, bar.style.transform, bar.style.top, bar.style.marginTop, bar.style.padding, mapBtn.style.transform, mapBtn.style.margin].join('|');

  m.overlay.update({ phase: 'playing', settings: { mapMode: 'corner' } });
  const before = snapshot();
  // The player presses MAP; main.js opens the full map; the next frame's update() runs while the
  // thumb is still on the glass.
  mapBtn.dispatchEvent({ type: 'touchstart', cancelable: true });
  assert.deepEqual(m.fired, ['map']);
  const held = mapBtn.style.transform; // the press visual, not a layout move
  m.overlay.update({ phase: 'playing', settings: { mapMode: 'full' } });
  assert.equal(bar.style.transform, undefined, 'the bar is not shifted');
  assert.equal(mapBtn.style.transform, held);
  mapBtn.dispatchEvent({ type: 'touchend' });
  assert.equal(snapshot(), before, 'geometry identical with the full map open');
  assert.equal(bar.attributes['data-map'], 'full', 'the styling hook still reports the mode');

  // Tap the same spot again: it fires, and closing the map moves nothing either.
  mapBtn.dispatchEvent({ type: 'touchstart', cancelable: true });
  mapBtn.dispatchEvent({ type: 'touchend' });
  assert.deepEqual(m.fired, ['map', 'map']);
  for (const mapMode of ['off', 'corner', 'full', /** @type {any} */ (7)]) {
    m.overlay.update({ phase: 'playing', settings: { mapMode } });
    assert.equal(snapshot(), before, String(mapMode));
  }
  m.overlay.update({ phase: 'playing' });
  assert.equal(snapshot(), before);
  assert.equal(bar.attributes['data-map'], 'default');
  m.overlay.destroy();
});

test('a locked map dims the MAP button and flags the bar, without moving anything', () => {
  const m = mount();
  const bar = m.bar;
  // The fake DOM has no removeAttribute; give the bar the real browser behaviour.
  bar.removeAttribute = (/** @type {string} */ k) => {
    delete bar.attributes[k];
  };
  const mapBtn = m.layer.findByText('MAP');
  const pauseBtn = m.layer.findByText('PAUSE');
  const geometry = () => [bar.style.cssText, bar.style.transform, mapBtn.style.cssText, mapBtn.style.transform, mapBtn.style.margin].join('|');

  m.overlay.update({ phase: 'playing', settings: { mapMode: 'corner' }, run: { mapFound: true } });
  const before = geometry();
  assert.equal(bar.attributes['data-map-locked'], undefined);
  assert.ok(!mapBtn.style.opacity, 'lit while the map is found');

  m.overlay.update({ phase: 'playing', settings: { mapMode: 'corner' }, run: { mapFound: false } });
  assert.equal(bar.attributes['data-map-locked'], '1');
  assert.ok(Number(mapBtn.style.opacity) > 0 && Number(mapBtn.style.opacity) < 1, 'dimmed, not hidden');
  assert.ok(!pauseBtn.style.opacity, 'PAUSE is untouched');
  assert.equal(geometry(), before, 'locking moves nothing');

  // The button still fires while locked: main.js answers it with a notice.
  mapBtn.dispatchEvent({ type: 'touchstart', cancelable: true });
  mapBtn.dispatchEvent({ type: 'touchend' });
  assert.deepEqual(m.fired, ['map']);

  // Writes only on a change.
  mapBtn.style.opacity = 'SENTINEL';
  m.overlay.update({ phase: 'playing', settings: { mapMode: 'corner' }, run: { mapFound: false } });
  assert.equal(mapBtn.style.opacity, 'SENTINEL');
  mapBtn.style.opacity = '0.4';

  m.overlay.update({ phase: 'playing', settings: { mapMode: 'corner' }, run: { mapFound: true } });
  assert.equal(bar.attributes['data-map-locked'], undefined, 'the flag is removed on unlock');
  assert.ok(!mapBtn.style.opacity);
  assert.equal(geometry(), before);

  // An older state without the field (or no run at all) is treated as found.
  m.overlay.update({ phase: 'playing', run: { mapFound: false } });
  m.overlay.update({ phase: 'playing', run: {} });
  assert.equal(bar.attributes['data-map-locked'], undefined);
  m.overlay.update({ phase: 'playing', run: { mapFound: false } });
  m.overlay.update({ phase: 'playing' });
  assert.equal(bar.attributes['data-map-locked'], undefined);
  m.overlay.destroy();
});

test('the deck is anchored to the bottom right, never the top (§4.12)', () => {
  const m = mount();
  // The whole point of the rewrite: the top of the screen is instruments — the fuel gauge, the
  // health bar, the score plaque, and in New Descent the corner map — and the bottom is controls.
  // A button anchored to the top is both on top of a panel and out of a thumb's reach.
  assert.match(m.deck.style.cssText, /bottom:0/);
  assert.match(m.deck.style.cssText, /right:0/);
  assert.doesNotMatch(m.deck.style.cssText, /top:0/);
  // Rows stack upward and are right-aligned, which is what makes CHALK appear on the LEFT and
  // leave MAP and PAUSE exactly where a thumb already found them.
  assert.match(m.deck.style.cssText, /flex-direction:column/);
  assert.match(m.deck.style.cssText, /align-items:flex-end/);
  assert.equal(m.deck.childNodes.length, 2, 'the system row, then the primary button');
  assert.equal(m.bar.childNodes[m.bar.childNodes.length - 1].textContent, 'PAUSE', 'PAUSE is rightmost');
  m.overlay.destroy();
});

test('the system row clears the virtual stick zone on a phone, both orientations (§4.12)', () => {
  // `input.js` gives the left STICK_ZONE_FRACTION of the viewport to the virtual stick at ANY
  // height, so a bottom row reaching into it is a row a walking thumb can press by accident.
  // Right-aligned, the row's left edge is `width - inset - rowWidth`. This is asserted rather than
  // eyeballed because the failure is a player pausing the game when they meant to walk — which
  // happens on a real phone, to a real thumb, and never once in a screenshot.
  // `STICK_ZONE_FRACTION` is IMPORTED from input.js, not re-typed: a test that restates the number
  // it is checking is asserting against itself, and would sail through a retune of the zone.
  const m = mount();
  // The row's width and the deck's right padding are likewise MEASURED off the mounted nodes
  // rather than recomputed from DECK, so a layout change the formula does not know about (a fourth
  // system button, a different gap, a dropped safe-area term) trips this test.
  const rowWidth = measureSysRow(m);
  assert.equal(rowWidth, SYS_ROW_MAX_W, 'the mounted row is as wide as SYS_ROW_MAX_W claims');

  assert.ok(PHONE_VIEWPORTS.length >= 7, 'a floor: the loop below is not vacuous');
  for (const [label, width, safeRight] of PHONE_VIEWPORTS) {
    const rowLeft = width - measureDeckRightPad(m, safeRight) - rowWidth;
    const zoneEnd = width * STICK_ZONE_FRACTION;
    assert.ok(
      rowLeft >= zoneEnd,
      `${label}: row starts at ${rowLeft}px, stick zone ends at ${zoneEnd}px`,
    );
  }
  m.overlay.destroy();
  // The floor is a promise about real devices, not an arbitrary number: assert it covers the
  // narrowest phones anyone still plays on, so shrinking it later trips this rather than a player.
  assert.ok(DECK.MIN_SAFE_WIDTH <= 360, 'the promise must cover a 360px Android');
});

test('the CHALK button appears only with the unlock, dims at zero charges, and never moves MAP', () => {
  const m = mount();
  const bar = m.bar;
  // Leftmost in the right-aligned system row, so appearing mid-run grows the row leftwards and
  // leaves MAP and PAUSE exactly where they were (§4.12).
  const chalk = bar.childNodes[0];
  assert.equal(chalk.textContent, 'CHALK');
  m.overlay.update({ phase: 'playing', run: { mapFound: true, chalk: 0 }, perks: { chalk: 0 } });
  assert.equal(chalk.style.display, 'none', 'hidden without the unlock');
  m.overlay.update({ phase: 'playing', run: { mapFound: true, chalk: 4 }, perks: { chalk: 4 } });
  assert.equal(chalk.style.display, 'flex', 'shown, and still centring its label');
  assert.ok(!chalk.style.opacity, 'lit while there are charges');
  m.overlay.update({ phase: 'playing', run: { mapFound: true, chalk: 0 }, perks: { chalk: 4 } });
  assert.equal(chalk.style.opacity, '0.4', 'dimmed once the charges are spent');
  chalk.style.opacity = 'SENTINEL';
  m.overlay.update({ phase: 'playing', run: { mapFound: true, chalk: 0 }, perks: { chalk: 4 } });
  assert.equal(chalk.style.opacity, 'SENTINEL', 'written only on a change');
  m.overlay.destroy();
});

test('showing a button restores its flex centring, not a bare display (§4.12)', () => {
  // Every button centres its label with `display:flex`. Showing one by clearing the inline
  // property falls back to a div's `block`, which drops the label to the top of the box — which is
  // exactly what shipped: CHALK, ATTACK and AUTO all had their labels riding the top border while
  // MAP and PAUSE, which are never toggled, looked correct.
  const m = mount();
  const chalk = m.bar.childNodes[0];
  const attack = m.layer.findByText('ATTACK');
  const auto = m.layer.findByText('AUTO');
  assert.match(chalk.style.cssText, /display:flex/, 'centred at birth');

  m.overlay.update({ phase: 'playing', run: { mapFound: true, chalk: 2 }, perks: { chalk: 2 }, mode: 'combat' });
  assert.equal(chalk.style.display, 'flex');
  assert.equal(attack.style.display, 'flex');
  assert.equal(auto.style.display, 'none');

  m.overlay.update({ phase: 'playing', run: { mapFound: true, chalk: 2 }, perks: { chalk: 2 }, mode: 'classic' });
  assert.equal(auto.style.display, 'flex');
  assert.equal(attack.style.display, 'none');
  m.overlay.destroy();
});

test('destroy() unmounts the layer, removes every listener and is idempotent', () => {
  const m = mount();
  assert.ok(m.env.totalListeners() > 0);
  m.overlay.destroy();
  assert.equal(m.env.touchRoot.childNodes.length, 0);
  assert.equal(m.env.totalListeners(), 0);
  m.overlay.destroy();

  // Every method stays callable (and silent) after teardown.
  m.overlay.update({ phase: 'playing' });
  m.overlay.setStick(true, 1, 2, 3, 4);
  assert.deepEqual(m.fired, []);
});

test('an unusable root yields an inert overlay instead of throwing', () => {
  for (const root of [null, undefined, /** @type {any} */ ({})]) {
    const overlay = createTouchOverlay(/** @type {any} */ (root), { document: /** @type {any} */ (null) });
    assert.equal(overlay.element, null);
    overlay.update({ phase: 'playing' });
    overlay.setStick(true, 1, 1, 1, 1);
    overlay.destroy();
  }
});

test('works without an onAction callback', () => {
  const env = createFakeEnv();
  const overlay = createTouchOverlay(env.touchRoot, { document: env.document });
  const layer = /** @type {any} */ (overlay.element);
  layer.findByText('PAUSE').dispatchEvent({ type: 'touchstart', cancelable: true });
  overlay.destroy();
  assert.equal(env.totalListeners(), 0);
});

test('the AUTO button fires the auto action, is lit while Auto Explore is on, and never moves MAP (§4.10)', () => {
  const m = mount();
  // AUTO is Classic Descent's primary button and lives in the big bottom-right slot, not in the
  // system row: it and ATTACK are never both on screen, so they share the one target a thumb rests
  // on (§4.12). Either way it cannot shift MAP or PAUSE — it is not in their row at all.
  const auto = m.layer.findByText('AUTO');
  assert.ok(m.primary.childNodes.indexOf(auto) !== -1, 'AUTO lives in the primary row');
  const mapBtn = m.layer.findByText('MAP');
  const mapCss = mapBtn.style.cssText;

  auto.dispatchEvent({ type: 'touchstart', cancelable: true });
  auto.dispatchEvent({ type: 'touchend' });
  assert.deepEqual(m.fired, ['auto']);

  m.overlay.update({ phase: 'playing', settings: { autoExplore: false } });
  assert.equal(auto.style.opacity, '0.7', 'dim while off');
  assert.ok(!auto.style.outline);
  m.overlay.update({ phase: 'playing', settings: { autoExplore: true } });
  assert.equal(auto.style.opacity, '', 'full while on');
  assert.match(auto.style.outline, /2px solid/);
  assert.equal(auto.attributes['aria-pressed'], 'true');
  // A press while lit inverts and restores the button without wiping the lit outline.
  auto.dispatchEvent({ type: 'touchstart', cancelable: true });
  auto.dispatchEvent({ type: 'touchend' });
  assert.match(auto.style.outline, /2px solid/);
  m.overlay.update({ phase: 'playing', settings: { autoExplore: false } });
  assert.ok(!auto.style.outline, 'unlit again when switched off');
  assert.equal(mapBtn.style.cssText, mapCss, 'MAP untouched throughout');
  m.overlay.destroy();
});

// ─── The pickaxe (Deep wave, ARCHITECTURE.md §4.13) ──────────────────────────────────────────────

/** A New Descent state carrying `picks` pickaxes. */
const withPicks = (/** @type {number} */ picks, mode = 'combat') => ({
  phase: 'playing',
  mode,
  run: { mapFound: true, chalk: 0, picks },
  perks: { chalk: 0 },
});

test('the PICK button exists only in combat while a pickaxe is carried, and never moves ATTACK (§4.13)', () => {
  const m = mount();
  // Leftmost in the right-aligned primary row: picking one up mid-fight grows the row leftwards and
  // leaves ATTACK exactly where the thumb already is — the CHALK rule, one row down.
  assert.deepEqual(
    m.primary.childNodes.map((/** @type {any} */ n) => n.textContent),
    ['PICK', 'AUTO', 'ATTACK'],
  );
  const pick = m.primary.childNodes[0];
  const attack = m.layer.findByText('ATTACK');
  const attackCss = attack.style.cssText;
  assert.equal(pick.style.display, 'none', 'hidden at birth: no state has said a pickaxe is carried');

  m.overlay.update(withPicks(0));
  assert.equal(pick.style.display, 'none', 'combat, but nothing to swing');
  m.overlay.update(withPicks(1));
  assert.equal(pick.style.display, 'flex', 'shown, and still centring its label');
  m.overlay.update(withPicks(3));
  assert.equal(pick.style.display, 'flex', 'a second pickaxe changes nothing');
  pick.style.display = 'SENTINEL';
  m.overlay.update(withPicks(2));
  assert.equal(pick.style.display, 'SENTINEL', 'written only on a change');
  m.overlay.update(withPicks(0));
  assert.equal(pick.style.display, 'none', 'gone the moment the last one is spent');

  // Classic Descent has no pickaxes; a stale count must not put a dig button beside AUTO.
  m.overlay.update(withPicks(2, 'classic'));
  assert.equal(pick.style.display, 'none', 'never in classic');
  m.overlay.update(withPicks(2));
  assert.equal(pick.style.display, 'flex');
  // Every subset of the state degrades to "no button", never to a throw or a stuck one.
  for (const partial of [{ phase: 'playing', mode: 'combat' }, { phase: 'playing', mode: 'combat', run: {} }, null, undefined]) {
    m.overlay.update(withPicks(1));
    m.overlay.update(/** @type {any} */ (partial));
    assert.equal(pick.style.display, 'none', `hidden for ${JSON.stringify(partial)}`);
  }

  assert.equal(attack.style.cssText, attackCss, 'ATTACK untouched throughout');
  // The system row keeps exactly its three buttons: PICK is not in it.
  assert.deepEqual(
    m.bar.childNodes.map((/** @type {any} */ n) => n.textContent),
    ['CHALK', 'MAP', 'PAUSE'],
  );
  m.overlay.destroy();
});

test('PICK is an ordinary system-size TAP: one press, one dig — it spends a single-use pickaxe (§4.13)', () => {
  /** @type {[string, boolean][]} */
  const holds = [];
  const env = createFakeEnv();
  /** @type {string[]} */
  const fired = [];
  const overlay = createTouchOverlay(env.touchRoot, {
    document: env.document,
    onAction: (a) => fired.push(a),
    onHold: (a, down) => holds.push([a, down]),
  });
  const layer = /** @type {any} */ (overlay.element);
  const pick = layer.findByText('PICK');
  const pause = layer.findByText('PAUSE');
  overlay.update(withPicks(1));

  // Ordinary size and skin: it is PAUSE's twin, not a second primary button.
  for (const prop of ['width', 'height', 'min-width', 'min-height', 'border', 'font']) {
    const re = new RegExp('(?:^|;)' + prop + ':([^;]+)');
    const a = re.exec(pick.style.cssText);
    const b = re.exec(pause.style.cssText);
    assert.ok(a && b, `both declare ${prop}`);
    assert.equal(a[1], b[1], `PICK's ${prop} is a system button's`);
  }
  assert.match(pick.style.cssText, new RegExp('(?:^|;)width:' + DECK.SYS_MIN_W + 'px'));
  assert.match(pick.style.cssText, new RegExp('(?:^|;)height:' + DECK.SYS_MIN_H + 'px'));

  pick.dispatchEvent({ type: 'touchstart', cancelable: true });
  pick.dispatchEvent({ type: 'touchstart', cancelable: true });
  assert.deepEqual(fired, ['dig'], 'a second touchstart without a release is not a second dig');
  pick.dispatchEvent({ type: 'touchend' });
  assert.deepEqual(fired, ['dig'], 'and nothing fires on release');
  pick.dispatchEvent({ type: 'touchstart', cancelable: true });
  pick.dispatchEvent({ type: 'touchend' });
  assert.deepEqual(fired, ['dig', 'dig'], 'a fresh press digs again');
  // It reports its hold like every button, as 'dig' — which input.js must NOT treat as a held sword.
  assert.deepEqual(holds.map((h) => h[0]), ['dig', 'dig', 'dig', 'dig']);
  overlay.destroy();
});

test('the primary row with PICK showing clears the virtual stick zone, down to a 320px phone (§4.13)', () => {
  // Same subtraction as the system row's, one row down: right-aligned, so the row's left edge is
  // `width - rightPad - rowWidth`, and it must not reach into the left STICK_ZONE_FRACTION that
  // `input.js` hands to the walking thumb. The stakes are higher here than for PAUSE: a walking
  // thumb that lands on PICK does not open a menu, it SPENDS the run's only pickaxe.
  const m = mount();

  // The measurement has to see the thing it is about. Without a pickaxe the row is one button
  // wide; with one it is PICK + gap + ATTACK. If `measurePrimaryRow` could not tell the two apart
  // the loop below would be proving the clearance of a row with no PICK in it.
  m.overlay.update(withPicks(0));
  assert.deepEqual(measurePrimaryRow(m), { width: DECK.PRIMARY_W, shown: ['ATTACK'] });
  m.overlay.update(withPicks(1));
  const row = measurePrimaryRow(m);
  assert.deepEqual(row.shown, ['PICK', 'ATTACK'], 'PICK is LEFT of ATTACK, and AUTO is not in the way');
  assert.equal(row.width, PRIMARY_ROW_MAX_W, 'the mounted row is as wide as PRIMARY_ROW_MAX_W claims');
  assert.equal(row.width, DECK.SYS_MIN_W + DECK.PICK_GAP + DECK.PRIMARY_W, 'every term a fixed size');

  // Both rows share the deck's right padding because they share the deck: a column, right-aligned.
  assert.match(m.deck.style.cssText, /align-items:flex-end/);
  assert.equal(m.primary.parentNode, m.deck);

  /** @type {[string, number, number][]} */
  const cases = [
    // Below MIN_SAFE_WIDTH on purpose. The system row at its widest (CHALK owned) grazes the zone
    // under 360px and DECK says so; the primary row is narrower and does NOT get that excuse,
    // because what it would hand a walking thumb is the pickaxe. It clears with 0px to spare —
    // which is why PICK_GAP is 10 and not 12.
    ['portrait 320px (iPhone SE 1st gen / small Android)', 320, 0],
    ...PHONE_VIEWPORTS,
  ];
  assert.ok(cases.length >= 8, 'a floor: the loop below is not vacuous');
  for (const [label, width, safeRight] of cases) {
    const rowLeft = width - measureDeckRightPad(m, safeRight) - row.width;
    const zoneEnd = width * STICK_ZONE_FRACTION;
    assert.ok(rowLeft >= zoneEnd, `${label}: PICK starts at ${rowLeft}px, stick zone ends at ${zoneEnd}px`);
  }

  // Carrying a pickaxe never pushes the deck further left than owning Chalk already does.
  assert.ok(PRIMARY_ROW_MAX_W <= SYS_ROW_MAX_W, `${PRIMARY_ROW_MAX_W} <= ${SYS_ROW_MAX_W}`);
  m.overlay.destroy();
});

test('PICK keeps its distance: bottom-aligned beside ATTACK, a full target away from the system row (§4.13)', () => {
  const m = mount();
  // `align-items:flex-end` parks the 44px PICK on the bottom edge of the 92px row, so the dead space
  // above it is ROW_GAP plus the height difference. A thumb sliding off MAP must not land on PICK.
  assert.match(m.primary.style.cssText, /align-items:flex-end/);
  const clearAbove = DECK.ROW_GAP + (DECK.PRIMARY_H - DECK.SYS_MIN_H);
  assert.ok(clearAbove >= 44, `${clearAbove}px of nothing above PICK — at least one whole touch target`);
  // And it is further from ATTACK than system buttons are from each other: the neighbour is the
  // most-pressed control in the game, and a miss to the left of it must hit nothing.
  assert.ok(DECK.PICK_GAP > DECK.BTN_GAP, `${DECK.PICK_GAP} > ${DECK.BTN_GAP}`);
  m.overlay.destroy();
});
