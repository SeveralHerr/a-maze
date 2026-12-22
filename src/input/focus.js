// @ts-check
/**
 * @file Keyboard focus for the itch.io embed.
 *
 * Contract (ARCHITECTURE.md §4.3): `createFocusGrab({env?}) → { grab(), destroy() }` plus the pure
 * `shouldGrabFocus({headless, embedded})`.
 *
 * **The measurement this exists for.** On itch.io the game is an iframe inside the store page, and
 * a frame does not own the keyboard until something focuses it. Measured in Chrome against
 * `tools/embed.html` (the local stand-in for that embed): after load, with no click anywhere, three
 * `w` presses delivered **0** `keydown` events to the framed game — they went to the page around
 * it. Calling `window.focus()` from inside the frame flipped `document.hasFocus()` to true and the
 * same three presses arrived. So "the buttons and the movement keys do not always work on itch" is
 * not a binding, a gamepad or a fullscreen bug: it is a frame that was never handed the keyboard,
 * and the arrows scroll the store page behind a game that renders perfectly.
 *
 * **Why a press is not enough to hang this on.** A trusted click focuses the frame by itself in
 * Chrome. But `src/splash.js` swallows the press that skips the logo and the menus swallow the one
 * that hits a button, and both call `preventDefault()` — which is exactly what suppresses the
 * default focus on engines that move it as the press's default action. Measured in cross-site
 * Chromium on the build before this file existed: clicking "New Descent" started the run, went
 * fullscreen, and left `hasFocus()` false with 0 key presses delivered. So the grab runs when the
 * pointer **arrives over the game** as well as when it presses, and cannot be cancelled by a later
 * handler.
 *
 * **Why it also grabs once when it is built.** itch.io does focus its iframe when "Run game" is
 * pressed. Chromium (Chrome, Brave, Edge) isolates the game's origin in another process, and the
 * focus does not survive the frame's navigation there: measured in Chromium with a cross-site
 * parent, the parent's `activeElement` is the iframe while `document.hasFocus()` in the game is
 * false, and 3 of 3 presses go to the store page. With only the arrival events, a player who presses
 * "Run game" and then a key without moving the mouse still had a dead keyboard. The frame exists
 * because the player pressed that button, so taking the keyboard is finishing what the host began.
 */

import { createLogger } from '../core/log.js';

/**
 * Should this page take the keyboard for itself?
 *
 * Only inside an embed: a top-level tab already owns it, and `window.focus()` there is either a
 * no-op or a window raise nobody asked for. Headless tool runs drive a top-level page and never
 * need it.
 *
 * @param {{headless?: boolean, embedded?: boolean}} o
 * @returns {boolean}
 */
export function shouldGrabFocus(o) {
  return !!o && o.headless !== true && o.embedded === true;
}

/** Events that mean "the player has arrived at the game", in window capture order. */
const GRAB_EVENTS = ['pointerover', 'pointerdown', 'touchstart', 'splash:gesture'];

/**
 * @typedef {Object} FocusGrab
 * @property {() => boolean} grab  take the keyboard now if this document does not already have it;
 *   returns whether `focus()` was actually called. Never throws.
 * @property {() => void} destroy  remove the window listeners.
 */

/**
 * Take the keyboard now, and again whenever the player arrives at the game without it.
 *
 * @param {{env?: {window?: any, document?: any}}} [opts]
 *   `env` injects `{window, document}` for Node tests.
 * @returns {FocusGrab}
 */
export function createFocusGrab(opts) {
  const o = opts || {};
  const env = o.env || {};
  const log = createLogger('focus');
  /** @type {any} */
  const win = env.window || (typeof globalThis !== 'undefined' ? globalThis : null);
  /** @type {any} */
  const doc = env.document || (win && win.document) || null;

  let destroyed = false;

  function grab() {
    if (destroyed || !win || typeof win.focus !== 'function') return false;
    // The guard is the whole reason this is cheap enough to run on `pointerover`, which fires for
    // every element the cursor crosses: once the frame has the keyboard there is nothing to do, and
    // re-focusing it on every mouse move would fight a player scrolling the page around the game.
    if (doc && typeof doc.hasFocus === 'function' && doc.hasFocus()) return false;
    try {
      win.focus();
      return true;
    } catch (err) {
      // A parent that refuses is an expected outcome, not an error — the press may still focus us.
      log.debug('focus refused', err);
      return false;
    }
  }

  const onArrive = () => {
    grab();
  };
  if (win && typeof win.addEventListener === 'function') {
    // Capture and passive: this only ever reads, so it must not delay or alter the event it rides,
    // and it has to run before any handler that stops propagation (the splash swallows in capture).
    for (const type of GRAB_EVENTS) win.addEventListener(type, onArrive, { capture: true, passive: true });
  }
  grab(); // finish the focus the host page started (see the file header)

  return {
    grab,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (win && typeof win.removeEventListener === 'function') {
        for (const type of GRAB_EVENTS) win.removeEventListener(type, onArrive, true);
      }
    },
  };
}
