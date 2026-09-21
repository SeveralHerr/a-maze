// @ts-check
/**
 * @file Unit tests for the binding tables and the deadzone math (`src/input/bindings.js`).
 * Run: `node src/input/bindings.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ACTIONS,
  ACTION_BIT,
  ACTION_COUNT,
  NAV_MASK,
  HOLD,
  HOLD_COUNT,
  KEY_HOLD,
  KEY_ACTION_MASK,
  PREVENT_DEFAULT_CODES,
  GAMEPAD_BUTTON_ACTION,
  GAMEPAD_BUTTON_HOLD,
  DEADZONE,
  radialDeadzone,
  axisDeadzone,
  codeFromKey,
  CONTROL_HINTS,
  HOLD_NAMES,
  DEFAULT_KEY_BINDINGS,
  DEFAULT_BINDINGS,
  createBindings,
  describeControls,
  keyLabel,
} from './bindings.js';

test('ACTIONS covers the contract vocabulary exactly once', () => {
  // The ORDER is the contract here — an action's index is its bit — so this list is append-only
  // and is spelled out on purpose. What it must not be is the only check: see the next test, which
  // reads the vocabulary off `src/core/types.js` instead of off this line.
  const expected = ['confirm', 'back', 'pause', 'map', 'up', 'down', 'left', 'right', 'mute', 'chalk', 'auto', 'attack', 'dig'];
  assert.deepEqual([...ACTIONS], expected);
  assert.equal(ACTION_COUNT, 13);
  assert.equal(ACTIONS.indexOf('dig'), 12, "'dig' is action 12 (§4.13): appended, nothing reordered");
  assert.equal(new Set(ACTIONS).size, ACTIONS.length);
});

test('ACTIONS is exactly the InputAction union in src/core/types.js — read from the file, not re-typed', () => {
  // A hand-written list beside the real one is decoration: `'dig'` landed in the contract first
  // (§4.13), and until this test nothing in src/input would have noticed the union growing a
  // member that no key, button or bit could ever produce.
  const src = readFileSync(new URL('../core/types.js', import.meta.url), 'utf8');
  const hit = /@typedef\s*\{([^}]*)\}\s*InputAction\b/.exec(src);
  assert.ok(hit, 'found the InputAction typedef in src/core/types.js');
  const union = hit[1].split('|').map((m) => m.trim().replace(/^'|'$/g, ''));
  // A floor, never an exact count: an extraction that silently matched nothing must fail here
  // rather than pass the comparison below vacuously.
  assert.ok(union.length >= 12, `the union parsed to ${union.length} members`);
  for (const m of union) assert.match(m, /^[a-z]+$/, `"${m}" parsed as an action name`);
  assert.deepEqual([...ACTIONS].sort(), [...union].sort());
});

test('every action is reachable from the default keyboard layout', () => {
  // Derived from ACTIONS, so an action appended without a key fails here instead of shipping as a
  // bit nothing can set. (The pad is allowed gaps — Auto Explore has no button — the keyboard is not.)
  let reachable = 0;
  for (const code of Object.keys(KEY_ACTION_MASK)) reachable |= KEY_ACTION_MASK[code];
  assert.ok(ACTIONS.length >= 12, 'a floor: the loop below is not vacuous');
  for (const a of ACTIONS) assert.ok(reachable & ACTION_BIT[a], `${a} has a default key`);
});

test('ACTION_BIT assigns one distinct bit per action, in ACTIONS order', () => {
  let seen = 0;
  for (let i = 0; i < ACTIONS.length; i++) {
    const bit = ACTION_BIT[ACTIONS[i]];
    assert.equal(bit, 1 << i, `${ACTIONS[i]} bit`);
    assert.equal(seen & bit, 0, 'bits are distinct');
    seen |= bit;
  }
  assert.equal(seen, (1 << ACTION_COUNT) - 1);
});

test('ACTION_BIT has a null prototype (no inherited keys leak through)', () => {
  assert.equal(Object.getPrototypeOf(ACTION_BIT), null);
  assert.equal(ACTION_BIT['constructor'], undefined);
  assert.equal(KEY_HOLD['toString'], undefined);
  assert.equal(KEY_ACTION_MASK['hasOwnProperty'], undefined);
});

test('NAV_MASK is exactly the four directions', () => {
  assert.equal(NAV_MASK, ACTION_BIT.up | ACTION_BIT.down | ACTION_BIT.left | ACTION_BIT.right);
  assert.equal(NAV_MASK & ACTION_BIT.confirm, 0);
});

test('keyboard layout matches the design: arrows turn, WASD moves, A/D strafe, Q/E turn', () => {
  assert.equal(KEY_HOLD.KeyW, HOLD.FORWARD);
  assert.equal(KEY_HOLD.ArrowUp, HOLD.FORWARD);
  assert.equal(KEY_HOLD.KeyS, HOLD.BACK);
  assert.equal(KEY_HOLD.ArrowDown, HOLD.BACK);
  assert.equal(KEY_HOLD.KeyA, HOLD.STRAFE_L);
  assert.equal(KEY_HOLD.KeyD, HOLD.STRAFE_R);
  assert.equal(KEY_HOLD.KeyQ, HOLD.TURN_L);
  assert.equal(KEY_HOLD.KeyE, HOLD.TURN_R);
  assert.equal(KEY_HOLD.ArrowLeft, HOLD.TURN_L);
  assert.equal(KEY_HOLD.ArrowRight, HOLD.TURN_R);
  // Sprint was removed (ARCHITECTURE.md §1): Shift drives nothing, and C chalks.
  assert.equal(KEY_HOLD.ShiftLeft, undefined);
  assert.equal(KEY_ACTION_MASK.ShiftLeft, undefined);
  assert.equal(KEY_ACTION_MASK.KeyC, ACTION_BIT.chalk);
  // R digs (§4.13) and is an edge ONLY: a pickaxe is single-use, so there is no hold slot for a
  // held key to keep firing through — the same shape as chalk, not the same shape as the sword.
  assert.equal(KEY_ACTION_MASK.KeyR, ACTION_BIT.dig);
  assert.equal(KEY_HOLD.KeyR, undefined, 'dig is never a hold');
  assert.deepEqual([...DEFAULT_KEY_BINDINGS.KeyR], ['dig']);
  assert.equal(/** @type {any} */ (HOLD).SPRINT, undefined);
  // Every hold slot is reachable from the keyboard, and none points outside the array.
  const used = new Set(Object.values(KEY_HOLD));
  for (let i = 0; i < HOLD_COUNT; i++) assert.ok(used.has(i), `slot ${i} is bound`);
});

test('action keys match the contract (confirm/back/pause/map/mute/nav)', () => {
  assert.equal(KEY_ACTION_MASK.Enter, ACTION_BIT.confirm);
  // Space is both, the way Escape is: menus read `confirm`, New Descent reads `attack` (§4.11).
  assert.equal(KEY_ACTION_MASK.Space, ACTION_BIT.confirm | ACTION_BIT.attack);
  assert.equal(KEY_ACTION_MASK.KeyF, ACTION_BIT.attack);
  assert.equal(KEY_ACTION_MASK.Backspace, ACTION_BIT.back);
  assert.equal(KEY_ACTION_MASK.KeyP, ACTION_BIT.pause);
  assert.equal(KEY_ACTION_MASK.KeyM, ACTION_BIT.map);
  assert.equal(KEY_ACTION_MASK.Tab, ACTION_BIT.map);
  assert.equal(KEY_ACTION_MASK.KeyN, ACTION_BIT.mute);
  // Escape is deliberately both: menus read `back`, gameplay reads `pause`.
  assert.equal(KEY_ACTION_MASK.Escape, ACTION_BIT.back | ACTION_BIT.pause);
  // Arrows and WASD both drive menu navigation.
  assert.equal(KEY_ACTION_MASK.ArrowUp, ACTION_BIT.up);
  assert.equal(KEY_ACTION_MASK.KeyW, ACTION_BIT.up);
  assert.equal(KEY_ACTION_MASK.KeyA, ACTION_BIT.left);
  assert.equal(KEY_ACTION_MASK.ArrowRight, ACTION_BIT.right);
  // No mask may carry a bit outside the 9 defined actions.
  for (const [code, mask] of Object.entries(KEY_ACTION_MASK)) {
    assert.equal(mask & ~((1 << ACTION_COUNT) - 1), 0, `${code} stays inside the action mask`);
    assert.ok(mask > 0, `${code} binds something`);
  }
});

test('only bound, non-typing keys have their browser default suppressed', () => {
  for (const code of PREVENT_DEFAULT_CODES) {
    assert.ok(KEY_HOLD[code] !== undefined || KEY_ACTION_MASK[code] !== undefined, `${code} is bound`);
  }
  // Letters never scroll the page, so we must not swallow them.
  assert.equal(PREVENT_DEFAULT_CODES.has('KeyW'), false);
  assert.equal(PREVENT_DEFAULT_CODES.has('KeyM'), false);
  assert.ok(PREVENT_DEFAULT_CODES.has('Space'));
  assert.ok(PREVENT_DEFAULT_CODES.has('Tab'));
  assert.ok(PREVENT_DEFAULT_CODES.has('ArrowUp'));
});

test('gamepad standard mapping: A/B/Start/Back and the d-pad', () => {
  assert.equal(GAMEPAD_BUTTON_ACTION[0], ACTION_BIT.confirm);
  assert.equal(GAMEPAD_BUTTON_ACTION[1], ACTION_BIT.back);
  assert.equal(GAMEPAD_BUTTON_ACTION[8], ACTION_BIT.map);
  assert.equal(GAMEPAD_BUTTON_ACTION[9], ACTION_BIT.pause);
  assert.equal(GAMEPAD_BUTTON_ACTION[12], ACTION_BIT.up);
  assert.equal(GAMEPAD_BUTTON_ACTION[15], ACTION_BIT.right);
  assert.equal(GAMEPAD_BUTTON_HOLD[12], HOLD.FORWARD);
  assert.equal(GAMEPAD_BUTTON_HOLD[14], HOLD.TURN_L);
  // 7 is the right trigger: it holds the SWING slot now (§4.11), so a held trigger keeps swinging.
  for (const b of [4, 6, 10]) assert.equal(GAMEPAD_BUTTON_HOLD[b], undefined, `button ${b} no longer sprints`);
  assert.equal(GAMEPAD_BUTTON_HOLD[7], HOLD.SWING, 'the right trigger is a hold as well as an edge');
  assert.equal(GAMEPAD_BUTTON_ACTION[2], ACTION_BIT.chalk, 'X chalks');
  assert.equal(GAMEPAD_BUTTON_ACTION[7], ACTION_BIT.attack, 'right trigger swings');
  // The LEFT trigger digs (§4.13): it spends a single-use pickaxe, so it is a deliberate squeeze and
  // an edge with no hold slot (asserted just above: button 6 holds nothing).
  assert.equal(GAMEPAD_BUTTON_ACTION[6], ACTION_BIT.dig, 'left trigger digs');
  assert.equal(GAMEPAD_BUTTON_ACTION[4], undefined, 'the left bumper stays unbound too');
  // One button, one spend: no other pad button may carry the dig bit.
  assert.equal(GAMEPAD_BUTTON_ACTION.filter((m) => m & ACTION_BIT.dig).length, 1);
  // Unbound buttons must read as undefined, never as 0 (= slot FORWARD). Button 5 stays unbound on
  // purpose: a grazed shoulder must not fire anything (same rule that keeps mute off the shoulders).
  assert.equal(GAMEPAD_BUTTON_HOLD[3], undefined);
  assert.equal(GAMEPAD_BUTTON_ACTION[5], undefined);
  // Mute is reachable from a pad (Y / Triangle), and never from a shoulder a thumb grazes.
  assert.equal(GAMEPAD_BUTTON_ACTION[3], ACTION_BIT.mute);
});

test('radialDeadzone: inside the zone is exactly zero', () => {
  const out = [0, 0];
  for (const [x, y] of [
    [0, 0],
    [0.1, 0],
    [0, -0.17],
    [0.12, 0.12], // magnitude 0.1697 < 0.18 — a per-axis deadzone would let this through
  ]) {
    const m = radialDeadzone(x, y, DEADZONE, out);
    assert.equal(m, 0, `(${x},${y}) magnitude`);
    assert.equal(out[0], 0);
    assert.equal(out[1], 0);
  }
});

test('radialDeadzone: rescales (dz,1] onto (0,1] and keeps direction', () => {
  const out = [0, 0];

  // Full deflection stays full.
  assert.equal(radialDeadzone(1, 0, 0.18, out), 1);
  assert.equal(out[0], 1);
  assert.equal(out[1], 0);

  // Just past the edge is near zero, not a jump to 0.18.
  const m = radialDeadzone(0.19, 0, 0.18, out);
  assert.ok(Math.abs(m - 0.01 / 0.82) < 1e-12, `expected tiny magnitude, got ${m}`);
  assert.ok(out[0] > 0 && out[0] < 0.02);

  // Halfway: magnitude 0.59 → (0.59-0.18)/0.82 = 0.5.
  const mid = radialDeadzone(0.59, 0, 0.18, out);
  assert.ok(Math.abs(mid - 0.5) < 1e-12);

  // Direction is preserved for a diagonal, and the magnitude never exceeds 1.
  const diag = radialDeadzone(0.7071067811865476, 0.7071067811865476, 0.18, out);
  assert.ok(Math.abs(out[0] - out[1]) < 1e-12, 'diagonal stays diagonal');
  assert.ok(diag <= 1);
  // An over-range pad report (both axes at 1) is clamped to unit length, so diagonals are not
  // faster than cardinals.
  const over = radialDeadzone(1, 1, 0.18, out);
  assert.equal(over, 1);
  assert.ok(Math.abs(Math.hypot(out[0], out[1]) - 1) < 1e-12);
});

test('radialDeadzone: degenerate inputs are total', () => {
  const out = [9, 9];
  assert.equal(radialDeadzone(NaN, NaN, 0.18, out), 0);
  assert.equal(out[0], 0);
  // Non-finite axes are treated as 0 rather than as "full deflection": a broken driver must not
  // be able to pin the player at full speed.
  assert.equal(radialDeadzone(Infinity, 0, 0.18, out), 0);
  assert.equal(out[0], 0);
  assert.equal(radialDeadzone(0.5, 0, -1, out), 0.5, 'negative deadzone behaves as zero');
  assert.equal(radialDeadzone(0.5, 0, 5, out), 0, 'over-large deadzone swallows everything');
});

test('axisDeadzone: sign preserved, rescaled, total', () => {
  assert.equal(axisDeadzone(0.1, 0.18), 0);
  assert.equal(axisDeadzone(-0.1, 0.18), 0);
  assert.equal(axisDeadzone(1, 0.18), 1);
  assert.equal(axisDeadzone(-1, 0.18), -1);
  assert.ok(Math.abs(axisDeadzone(0.59, 0.18) - 0.5) < 1e-12);
  assert.ok(Math.abs(axisDeadzone(-0.59, 0.18) + 0.5) < 1e-12);
  assert.equal(axisDeadzone(NaN, 0.18), 0);
  assert.equal(axisDeadzone(-2, 0.18), -1, 'over-range clamps');
});

test('codeFromKey covers the bound keys and refuses to guess otherwise', () => {
  assert.equal(codeFromKey('ArrowLeft'), 'ArrowLeft');
  assert.equal(codeFromKey('Escape'), 'Escape');
  assert.equal(codeFromKey(' '), 'Space');
  assert.equal(codeFromKey('Shift'), 'ShiftLeft');
  assert.equal(codeFromKey('w'), 'KeyW');
  assert.equal(codeFromKey('M'), 'KeyM');
  assert.equal(codeFromKey('7'), 'Digit7');
  assert.equal(codeFromKey('F5'), '');
  assert.equal(codeFromKey(''), '');
  assert.equal(codeFromKey(undefined), '');
  assert.equal(codeFromKey(null), '');
  // Every fallback result that claims to be a binding must actually resolve to one.
  for (const key of ['w', 'a', 's', 'd', 'q', 'e', 'ArrowUp', ' ', 'Enter', 'm', 'n', 'p']) {
    const code = codeFromKey(key);
    assert.ok(KEY_HOLD[code] !== undefined || KEY_ACTION_MASK[code] !== undefined, `${key} → ${code}`);
  }
});

test('CONTROL_HINTS is frozen, non-empty and complete enough to render', () => {
  assert.ok(Object.isFrozen(CONTROL_HINTS));
  assert.ok(CONTROL_HINTS.length >= 8);
  for (const h of CONTROL_HINTS) {
    assert.equal(typeof h.label, 'string');
    assert.ok(h.label.length > 0);
    assert.equal(typeof h.keys, 'string');
    assert.equal(typeof h.pad, 'string');
  }
});

test('HOLD is a dense, unique slot table — derived from HOLD itself, never a count', () => {
  // WHY this is not `assert.equal(HOLD_COUNT, 7)`: a pin on a count is a copy of the truth
  // asserted against itself. It goes green forever while the thing it names grows, and it is the
  // line that HIDES the growth rather than catching it.
  //
  // What actually has to hold is that HOLD's VALUES are the dense range 0…n-1. `HOLD_COUNT` is
  // `Object.keys(HOLD).length` — it counts NAMES, not indices — and `input.js` sizes its press
  // counter `new Int32Array(HOLD_COUNT)` from it. So a typo that made `SWING: 7` instead of 6
  // would leave HOLD_COUNT at 7, the array 7 long, and every `hold[7]++` written past the end
  // where a typed array swallows it in silence: the key would simply never register, no error
  // anywhere, and the existing length assertion would stay green through all of it. That is
  // exactly the failure the HOLD_COUNT comment claims to prevent and does not.
  const slots = Object.values(HOLD);

  // A floor, not a pin: it never needs editing when a control is added, and it still fails loudly
  // if this ever reads an empty or mangled table.
  assert.ok(slots.length >= 7, `read the hold table (${slots.length} slots)`);
  assert.equal(slots.length, HOLD_COUNT, 'HOLD_COUNT counts the table it is derived from');

  for (const s of slots) {
    assert.equal(Number.isInteger(s), true, `slot ${s} is an integer index`);
    assert.ok(s >= 0 && s < HOLD_COUNT, `slot ${s} is inside the Int32Array input.js allocates`);
  }
  assert.equal(new Set(slots).size, slots.length, 'no two controls share a slot');
  // Dense: sorted, the values ARE 0…n-1. Catches a gap and a duplicate in one line.
  assert.deepEqual(
    [...slots].sort((a, b) => a - b),
    slots.map((_, i) => i),
    'the slots are the dense range 0…n-1, so none is allocated past the counter array',
  );

  // The serialisable vocabulary is a parallel list, so it is checked in BOTH directions against
  // the table rather than by length alone: a name per slot, and no name that resolves nowhere.
  assert.equal(HOLD_NAMES.length, HOLD_COUNT, 'one JSON-safe name per slot');
  assert.equal(new Set(HOLD_NAMES).size, HOLD_NAMES.length, 'the names are distinct');
  for (let i = 0; i < HOLD_NAMES.length; i++) {
    const b = createBindings({ KeyZ: [HOLD_NAMES[i]] });
    assert.equal(b.keyHold.KeyZ, i, `'${HOLD_NAMES[i]}' is the name of slot ${i}, in slot order`);
  }
  // And every slot the table declares is reachable by SOME name — so a control added to HOLD
  // without a name cannot be remapped, and this says so instead of the remap silently unbinding.
  const reachable = new Set(HOLD_NAMES.map((n) => createBindings({ KeyZ: [n] }).keyHold.KeyZ));
  assert.deepEqual(slots.filter((s) => !reachable.has(s)), [], 'every hold slot is nameable');
});

test('createBindings(null) reproduces the default tables exactly', () => {
  const b = createBindings(null);
  assert.deepEqual({ ...b.keyHold }, { ...KEY_HOLD });
  assert.deepEqual({ ...b.keyActionMask }, { ...KEY_ACTION_MASK });
  assert.equal(Object.getPrototypeOf(b.keyHold), null);
  assert.equal(Object.getPrototypeOf(b.keyActionMask), null);
  assert.ok(Object.isFrozen(DEFAULT_BINDINGS.keyHold), 'the shared defaults cannot be mutated');
  assert.equal(HOLD_NAMES.length, HOLD_COUNT);
  for (const names of Object.values(DEFAULT_KEY_BINDINGS)) assert.ok(Array.isArray(names));
});

test('createBindings applies overrides wholesale per key and is total on garbage', () => {
  const b = createBindings({ KeyI: ['forward', 'up'], KeyW: [], KeyQ: ['turnRight', 'forward', 'mute'] });
  assert.equal(b.keyHold.KeyI, HOLD.FORWARD);
  assert.equal(b.keyActionMask.KeyI, ACTION_BIT.up);
  assert.equal(b.keyHold.KeyW, undefined, 'an empty list unbinds');
  assert.equal(b.keyActionMask.KeyW, undefined);
  assert.equal(b.keyHold.KeyQ, HOLD.TURN_R, 'first hold name wins');
  assert.equal(b.keyActionMask.KeyQ, ACTION_BIT.mute);
  assert.equal(b.keyHold.ArrowUp, HOLD.FORWARD, 'untouched keys keep their defaults');
  // 'back' is the action, 'backward' the slot: no ambiguity.
  const c = createBindings({ KeyK: ['backward'], KeyL: ['back'] });
  assert.equal(c.keyHold.KeyK, HOLD.BACK);
  assert.equal(c.keyActionMask.KeyK, undefined);
  assert.equal(c.keyHold.KeyL, undefined);
  assert.equal(c.keyActionMask.KeyL, ACTION_BIT.back);
  // Escape is locked: a stored remap can never strand the player outside the pause menu.
  const d = createBindings({ Escape: [] });
  assert.equal(d.keyActionMask.Escape, ACTION_BIT.back | ACTION_BIT.pause);
  // Garbage from localStorage.
  for (const junk of [7, 'x', [], { KeyW: 'forward' }, { KeyW: [1, null, 'constructor', '__proto__'] }]) {
    const j = createBindings(/** @type {any} */ (junk));
    assert.equal(typeof j.keyHold, 'object');
  }
  const e = createBindings(/** @type {any} */ ({ KeyW: [1, null, 'constructor', 'toString'] }));
  assert.equal(e.keyHold.KeyW, undefined);
  assert.equal(e.keyActionMask.KeyW, undefined);
});

test('describeControls generates the hints from the tables, so they follow a remap', () => {
  const rows = Object.fromEntries(CONTROL_HINTS.map((h) => [h.label, h]));
  assert.equal(rows.Move.keys, 'W S / ↑ ↓');
  assert.equal(rows.Strafe.keys, 'A D');
  assert.equal(rows.Turn.keys, 'Q E / ← →');
  assert.equal(rows.Sprint, undefined, 'there is no sprint row');
  assert.equal(rows.Chalk.keys, 'C');
  assert.equal(rows.Chalk.pad, 'X');
  assert.equal(rows.Pickaxe.keys, 'R', 'read off the binding table, like the Chalk row');
  assert.equal(rows.Pickaxe.pad, 'LT');
  const labels = CONTROL_HINTS.map((h) => h.label);
  assert.equal(labels.indexOf('Pickaxe'), labels.indexOf('Chalk') + 1, 'the two wall verbs sit together');
  assert.equal(rows.Map.keys, 'M / Tab');
  assert.equal(rows.Pause.keys, 'Esc / P');
  assert.equal(rows.Mute.keys, 'N');
  assert.equal(rows.Mute.pad, 'Y');
  assert.equal(rows.Confirm.keys, 'Enter / Space');
  assert.equal(rows.Back.keys, 'Esc / Backspace');

  const remapped = describeControls(createBindings({ KeyI: ['forward', 'up'], KeyW: [], KeyN: [] }));
  const r = Object.fromEntries(remapped.map((h) => [h.label, h]));
  assert.equal(r.Move.keys, 'I S / ↑ ↓', 'letters pair with letters, arrows with arrows');
  assert.equal(r.Mute.keys, '—', 'an unbound control says so');
  const dug = Object.fromEntries(describeControls(createBindings({ KeyR: [], KeyG: ['dig'] })).map((h) => [h.label, h]));
  assert.equal(dug.Pickaxe.keys, 'G', 'the Pickaxe row follows a remap');
  assert.ok(Object.isFrozen(remapped));
  assert.deepEqual(describeControls(/** @type {any} */ (null)), CONTROL_HINTS);
});

test('keyLabel prints what the keycap says', () => {
  assert.equal(keyLabel('KeyW'), 'W');
  assert.equal(keyLabel('Digit7'), '7');
  assert.equal(keyLabel('Numpad8'), 'Num8');
  assert.equal(keyLabel('ArrowLeft'), '←');
  assert.equal(keyLabel('Escape'), 'Esc');
  assert.equal(keyLabel('Semicolon'), ';');
  assert.equal(keyLabel('F5'), 'F5');
});
