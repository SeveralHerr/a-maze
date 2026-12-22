// @ts-check
/**
 * @file Unit tests for `src/input/focus.js`, driven through the fake DOM
 * (`fake-dom.test-util.mjs`) so they run in plain Node.
 *
 * The promise under test is the one the itch.io embed broke: a framed game that renders, takes
 * clicks and ignores every movement key because the frame was never handed the keyboard. The
 * assertions are therefore about *when* `window.focus()` is called, not about whether focusing
 * works — and the event list is derived from the module rather than transcribed, so an event that
 * stops being listened for fails here instead of quietly narrowing the fix.
 *
 * Run: `node src/input/focus.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFocusGrab, shouldGrabFocus } from './focus.js';
import { createFakeEnv } from './fake-dom.test-util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * A grab whose frame has lost the keyboard again since it was built, so each event test measures
 * the event and not the grab at creation (which has its own test).
 * @returns {{env: any, win: any, doc: any, fg: ReturnType<typeof createFocusGrab>}}
 */
function setup() {
  const env = createFakeEnv();
  const fg = createFocusGrab({ env: { window: env.window, document: env.document } });
  env.document.focused = false;
  env.window.focusCalls = 0;
  return { env, win: env.window, doc: env.document, fg };
}

/**
 * The events the module actually listens for, read out of its source.
 *
 * A hand-written copy of this list is decoration: the drift arrives in the member nobody
 * transcribed. The floor is a floor, not an equality, so an extraction that silently matched
 * nothing fails instead of passing over an empty set.
 * @returns {string[]}
 */
function grabEventsFromSource() {
  const src = fs.readFileSync(path.join(HERE, 'focus.js'), 'utf8');
  const m = src.match(/const GRAB_EVENTS = \[([^\]]*)\]/);
  assert.ok(m, 'focus.js still declares GRAB_EVENTS as an array literal');
  const types = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(types.length >= 3, `GRAB_EVENTS extracted ${types.length} types; expected at least 3`);
  return types;
}

test('shouldGrabFocus: only inside an embed, never headless', () => {
  for (const headless of [false, true]) {
    for (const embedded of [false, true]) {
      assert.equal(shouldGrabFocus({ headless, embedded }), !headless && embedded, `${headless}/${embedded}`);
    }
  }
  assert.equal(shouldGrabFocus(/** @type {any} */ (undefined)), false, 'garbage is a no');
  assert.equal(shouldGrabFocus({ embedded: true }), true, 'headless absent means not headless');
});

test('building the grab takes the keyboard at once, with no pointer event', () => {
  // The itch.io case the arrival events cannot reach: "Run game", then a key, mouse never moved.
  const env = createFakeEnv();
  assert.equal(env.document.hasFocus(), false, 'a framed document starts without the keyboard');
  const fg = createFocusGrab({ env: { window: env.window, document: env.document } });
  assert.equal(env.window.focusCalls, 1);
  assert.equal(env.document.hasFocus(), true);
  fg.destroy();

  // A frame that already has the keyboard is left alone.
  const had = createFakeEnv();
  had.document.focused = true;
  createFocusGrab({ env: { window: had.window, document: had.document } }).destroy();
  assert.equal(had.window.focusCalls, 0);
});

test('every arrival event takes the keyboard for a frame that does not have it', () => {
  for (const type of grabEventsFromSource()) {
    const { win, doc, fg } = setup();
    assert.equal(doc.hasFocus(), false, 'a framed document starts without the keyboard');
    win.dispatchEvent({ type });
    assert.equal(win.focusCalls, 1, `${type} focuses the frame`);
    assert.equal(doc.hasFocus(), true, `${type} leaves the document focused`);
    fg.destroy();
  }
});

test('the grab is idempotent: a focused document is never re-focused', () => {
  const { win, doc, fg } = setup();
  win.dispatchEvent({ type: 'pointerover' });
  assert.equal(win.focusCalls, 1);
  // `pointerover` fires for every element the cursor crosses; re-focusing on each would fight a
  // player scrolling the page around the game.
  for (let i = 0; i < 20; i++) win.dispatchEvent({ type: 'pointerover' });
  assert.equal(win.focusCalls, 1, 'still one call after twenty more crossings');
  assert.equal(fg.grab(), false, 'grab() reports it did nothing');

  // Losing the keyboard again (leaving fullscreen hands it back to the page) re-arms the grab.
  doc.focused = false;
  assert.equal(fg.grab(), true);
  assert.equal(win.focusCalls, 2);
  fg.destroy();
});

test('the listeners are passive captures, so no handler can cancel or outrank the grab', () => {
  const { win, fg } = setup();
  for (const type of grabEventsFromSource()) {
    const registered = win.listeners.get(type);
    assert.equal(registered.length, 1, `${type} is listened for once`);
    // The splash swallows its press with `stopImmediatePropagation` in capture, and the menus
    // `preventDefault()` theirs — a bubble-phase or cancellable listener would be defeated by both.
    assert.equal(registered[0].opt.capture, true, `${type} listens in capture`);
    assert.equal(registered[0].opt.passive, true, `${type} is passive: it only ever reads`);
  }
  fg.destroy();
});

test('destroy removes every listener and makes grab inert', () => {
  const { env, win, fg } = setup();
  const before = env.totalListeners();
  assert.ok(before >= grabEventsFromSource().length, 'listeners were registered at all');
  fg.destroy();
  assert.equal(env.totalListeners(), 0, 'not one listener is left anywhere');
  assert.equal(fg.grab(), false, 'grab() after destroy does nothing');
  assert.equal(win.focusCalls, 0);
  fg.destroy(); // idempotent
});

test('a window without focus() or addEventListener is survived, not thrown on', () => {
  const bare = createFocusGrab({ env: { window: {}, document: {} } });
  assert.equal(bare.grab(), false);
  bare.destroy();

  // A `focus()` that throws (a parent refusing) is an expected outcome, not an error.
  const throwing = createFocusGrab({
    env: {
      window: {
        focus() {
          throw new Error('refused');
        },
        addEventListener() {},
        removeEventListener() {},
      },
      document: { hasFocus: () => false },
    },
  });
  assert.equal(throwing.grab(), false, 'a refusal reports false rather than escaping');
  throwing.destroy();
});
