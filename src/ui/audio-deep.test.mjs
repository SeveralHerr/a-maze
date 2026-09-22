// @ts-check
/**
 * Unit tests for the Deep wave's audio (ARCHITECTURE.md §4.13): `audio/cues-deep.js`, the kind-keyed
 * creature voices in `audio/cues-combat.js`, the new router arms in `audio/events.js`, and the
 * dread layer (`audio/dread.js` + `graph.js` `buildDread`).
 *
 * Runs against the recording fake AudioContext in `audio-fake.test-util.mjs`.
 *
 * Run: `node src/ui/audio-deep.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { AUDIO } from './audio.js';
import { graphOf, makeAudio, makeState } from './audio-fake.test-util.mjs';

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Helpers
// ══════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Every node of `kind` that had its frequency set in an op slice, as `{type, f, node}`.
 * @param {any} ctx @param {number} from @param {string} kind
 */
function freqSpecs(ctx, from, kind) {
  /** @type {Map<any, {type:string, f:number, node:any}>} */
  const seen = new Map();
  for (const o of ctx.opsSince(from)) {
    if (o.param !== 'frequency' || o.node.kind !== kind || o.method !== 'set') continue;
    if (!seen.has(o.node)) seen.set(o.node, { type: o.node.type, f: o.value, node: o.node });
  }
  return [...seen.values()];
}

/** The loudest gain any voice envelope reaches in an op slice. @param {any} ctx @param {number} from */
function peakGain(ctx, from) {
  let peak = 0;
  for (const o of ctx.opsSince(from)) {
    if (o.param === 'gain' && (o.method === 'lin' || o.method === 'exp') && o.value > peak) peak = o.value;
  }
  return peak;
}

/** The pan values written in an op slice. @param {any} ctx @param {number} from */
function pans(ctx, from) {
  return ctx.opsSince(from).filter((/** @type {any} */ o) => o.param === 'pan').map((/** @type {any} */ o) => o.value);
}

/**
 * Play one event on a fresh engine and return what it scheduled.
 * @param {any} ev @param {any} [over]
 */
function cueOf(ev, over = {}) {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const mark = ctx.ops.length;
  const nodesBefore = ctx.nodes.length;
  audio.handle([ev], makeState(over));
  return {
    ctx,
    audio,
    mark,
    nodes: ctx.nodes.length - nodesBefore,
    filters: freqSpecs(ctx, mark, 'filter'),
    oscs: freqSpecs(ctx, mark, 'osc'),
    peak: peakGain(ctx, mark),
    pans: pans(ctx, mark),
    failures: audio.stats().failures,
  };
}

/** The highest frequency anything in a cue starts at. @param {ReturnType<typeof cueOf>} cue */
function top(cue) {
  return Math.max(0, ...cue.filters.map((f) => f.f), ...cue.oscs.map((o) => o.f));
}

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Stone and steel
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('wallHit is a clack, a ring and a thud — and a phone speaker can play it', () => {
  const hit = cueOf({ type: 'wallHit', x: 2.5, y: 1.5 });
  assert.equal(hit.failures, 0);
  assert.ok(
    hit.filters.some((f) => f.type === 'bandpass' && f.f > 1800),
    'the clack: a hard high band',
  );
  assert.ok(
    hit.oscs.some((o) => o.f < 130),
    'the thud: a low body in the stone',
  );
  assert.ok(
    hit.oscs.some((o) => o.f > 200 && o.f < 400),
    'the thud carries a partial above 200 Hz, so it exists on a phone',
  );
  // It must not be mistaken for the sword missing: that cue is one noise band and no oscillator.
  const miss = cueOf({ type: 'swing', hit: false });
  assert.equal(miss.oscs.length, 0, 'control: the swing itself has no tone in it');
  assert.ok(hit.oscs.length > 0, 'the wall rings, the air does not');
});

test('wallBreak is bigger when it opens a secret chamber', () => {
  const ev = { type: 'wallBreak', x: 2.5, y: 1.5, tx: 2, ty: 1, by: 'sword' };
  const plain = cueOf({ ...ev, secret: false });
  const secret = cueOf({ ...ev, secret: true });
  assert.equal(plain.failures + secret.failures, 0);
  assert.ok(secret.nodes > plain.nodes, `a seal schedules more (${plain.nodes} → ${secret.nodes} nodes)`);
  assert.ok(
    plain.oscs.every((o) => o.type === 'sine'),
    'an ordinary wall has one pitched part: the sine body of the fall (and its knock partial)',
  );
  assert.ok(
    secret.oscs.some((o) => o.type === 'triangle'),
    'a seal adds the tone that opens under it',
  );

  // The rumble lasts longer: compare the latest stop time each cue schedules.
  const lastStop = (/** @type {any} */ c) =>
    Math.max(...c.ctx.nodes.filter((/** @type {any} */ n) => Number.isFinite(n.stopped)).map((/** @type {any} */ n) => n.stopped));
  assert.ok(lastStop(secret) > lastStop(plain), 'and rings on for longer');

  // Debris counts come from the tuning table, not from a literal in the cue.
  const debris = (/** @type {any} */ c) => c.filters.filter((/** @type {any} */ f) => f.type === 'bandpass').length - 1;
  assert.equal(debris(plain), AUDIO.BREAK.plain.debris);
  assert.equal(debris(secret), AUDIO.BREAK.secret.debris);

  // The whole cue must fit an empty pool: a dropped rumble is a wall that falls silently.
  assert.equal(secret.audio.stats().dropped, 0, 'the biggest cue in the wave fits the voice pool');
});

test('a dig that finds nothing is one dull refusal; a dig that works is left to wallBreak', () => {
  const deny = cueOf({ type: 'dig', ok: false, x: 2, y: 1, why: 'reach' });
  assert.ok(deny.nodes > 0, 'a refused dig is audible');
  assert.ok(top(deny) < 800, `and dull — nothing above 800 Hz (top ${top(deny)})`);
  assert.deepEqual(deny.pans, [], 'and centred: a refusal is in the hand, not in the world');

  const ok = cueOf({ type: 'dig', ok: true, x: 2, y: 1, why: '' });
  assert.equal(ok.nodes, 0, 'a dig that works schedules nothing of its own');
  assert.equal(ok.failures, 0);
});

test("a pickaxe pickup is a steel clink, not a gem: no combo step, its own material", () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  const gemRoot = () => {
    const mark = ctx.ops.length;
    audio.handle([{ type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 }], state);
    return freqSpecs(ctx, mark, 'osc')[0].f;
  };
  const first = gemRoot();
  ctx.advance(0.2);
  const mark = ctx.ops.length;
  audio.handle([{ type: 'pickup', kind: 'pick', x: 1, y: 1, value: 0 }], state);
  const pick = freqSpecs(ctx, mark, 'osc');
  assert.ok(pick.length > 0, 'the pick is audible');
  assert.ok(
    pick.every((o) => o.type === 'sine' && o.f > 1500),
    'high sine partials: a bar of steel, not the gem triangle arpeggio',
  );
  ctx.advance(0.2);
  const second = gemRoot();
  // Two gems 0.4 s apart are one combo step apart. If the pick had advanced the ladder the second
  // gem would be two steps up instead.
  const { audio: a2, ctx: c2 } = makeAudio();
  a2.unlock();
  const roots = [];
  for (let i = 0; i < 2; i++) {
    const m = c2.ops.length;
    a2.handle([{ type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 }], state);
    roots.push(freqSpecs(c2, m, 'osc')[0].f);
    c2.advance(0.4);
  }
  assert.ok(second > first, 'control: the gem ladder climbs');
  assert.equal(second, roots[1], 'a pickaxe in between does not take a step on the gem ladder');
});

test("playerHit with kind:'spikes' keeps the whole hurt cue and adds steel", () => {
  const ev = { type: 'playerHit', damage: 1, x: 2.5, y: 1.5 };
  const blow = cueOf({ ...ev, kind: 'wraith' });
  const spikes = cueOf({ ...ev, kind: 'spikes' });
  assert.equal(spikes.failures, 0, 'spikes must not throw');
  assert.ok(spikes.nodes > blow.nodes, 'spikes add to the blow');
  // Everything the creature's blow has, the spikes have too: the danger sounds like the danger.
  for (const o of blow.oscs) {
    assert.ok(
      spikes.oscs.some((s) => s.type === o.type && s.f === o.f),
      `the spikes keep the ${o.type} at ${o.f} Hz`,
    );
  }
  assert.ok(
    spikes.filters.some((f) => f.type === 'bandpass' && f.f > 3000),
    'the stab: one hard narrow high band',
  );
  assert.ok(!blow.filters.some((f) => f.type === 'bandpass'), "control: a creature's blow has no steel in it");
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// The torch changing hands
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('torchStolen: a rising chitter and the flame leaving (a FALLING whoosh)', () => {
  const stolen = cueOf({ type: 'torchStolen', x: 1.5, y: 3.5 }); // abeam: angle 0, item straight to the side
  assert.equal(stolen.failures, 0);
  const chitter = stolen.oscs.filter((o) => o.type === 'triangle').map((o) => o.f);
  assert.ok(chitter.length >= 5, `a chitter is several blips (${chitter.length})`);
  assert.ok(chitter[chitter.length - 1] > chitter[0] * 1.5, 'and it rises');

  // The whoosh is the oil refill's opposite: that one sweeps UP. Read the sweep off the ramp.
  const band = stolen.filters.find((f) => f.type === 'bandpass' && f.f > 2000);
  assert.ok(band, 'the flame is a band of noise');
  const ends = stolen.ctx.ops
    .filter((/** @type {any} */ o) => o.node === band.node && o.param === 'frequency' && o.method !== 'set')
    .map((/** @type {any} */ o) => o.value);
  assert.ok(ends.length > 0 && Math.min(...ends) < band.f / 2, 'and it falls away');

  const oil = cueOf({ type: 'pickup', kind: 'oil', x: 1, y: 1, value: 10 });
  const oilBand = oil.filters.find((f) => f.type === 'bandpass');
  const oilEnds = oil.ctx.ops
    .filter((/** @type {any} */ o) => o.node === oilBand.node && o.param === 'frequency' && o.method !== 'set')
    .map((/** @type {any} */ o) => o.value);
  assert.ok(Math.max(...oilEnds) > oilBand.f, 'control: the refill whoosh rises');

  assert.ok(stolen.pans.some((p) => p > 0.3), 'the chitter comes from where the thief is');
});

test('torchBack is a relative of the ember rekindle: same rising fifth, shorter', () => {
  const back = cueOf({ type: 'torchBack', x: 2, y: 1 });
  const ember = cueOf({ type: 'ember', seconds: 8 });
  assert.equal(back.failures, 0);
  assert.equal(back.oscs.length, 1);
  assert.equal(back.oscs[0].f, ember.oscs[0].f, 'the same note of the level key as the ember');
  assert.equal(back.oscs[0].type, ember.oscs[0].type);
  assert.ok(back.nodes < ember.nodes, 'and a smaller cue: the flame was never out');
  assert.ok(
    back.filters.some((f) => f.type === 'lowpass') && back.filters.some((f) => f.type === 'bandpass'),
    'the intake and the catching wick are both there',
  );
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Predation: panned AND distance-attenuated
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('predation is heard from far away: quieter, duller and wetter with distance, never silent', () => {
  // Player at (1.5, 1.5) facing +x. All three are dead ahead, so pan is out of the comparison.
  const at = (/** @type {number} */ d) => cueOf({ type: 'predation', kind: 'crawler', x: 1.5 + d, y: 1.5 });
  const near = at(1);
  const mid = at(AUDIO.PREDATION.range / 2);
  const far = at(AUDIO.PREDATION.range * 3);
  assert.equal(near.failures + mid.failures + far.failures, 0);

  assert.ok(near.peak > mid.peak && mid.peak > far.peak, `level falls with distance (${near.peak} > ${mid.peak} > ${far.peak})`);
  assert.ok(far.peak > 0.02, 'and never reaches silence: it is MEANT to carry');
  // The floor is the tuning constant, not a literal: the far growl is `floor` of the near one's
  // scale (near is 1 tile out, so compare against the exact expected ratio with a little slack).
  const ratio = far.peak / near.peak;
  assert.ok(ratio > AUDIO.PREDATION.floor * 0.9 && ratio < AUDIO.PREDATION.floor * 1.2, `far/near = ${ratio.toFixed(3)}`);

  const crunchTop = (/** @type {any} */ c) => Math.max(...c.filters.filter((/** @type {any} */ f) => f.type === 'lowpass').map((/** @type {any} */ f) => f.f));
  assert.ok(crunchTop(far) < crunchTop(near) * 0.7, 'stone eats the top of a sound first');

  // A growl that survives a laptop speaker: something between 100 and 300 Hz at any distance.
  assert.ok(near.oscs.some((o) => o.f > 100 && o.f < 300), 'the growl has a harmonic above 100 Hz');
});

test('predation is panned toward where it happened', () => {
  // Facing +x at (1.5, 1.5): +y is to one side, -y the other.
  const right = cueOf({ type: 'predation', kind: 'wraith', x: 1.5, y: 9.5 });
  const left = cueOf({ type: 'predation', kind: 'wraith', x: 1.5, y: -6.5 });
  const ahead = cueOf({ type: 'predation', kind: 'wraith', x: 9.5, y: 1.5 });
  assert.ok(right.pans.length > 0 && right.pans.every((p) => p > 0.3));
  assert.ok(left.pans.length > 0 && left.pans.every((p) => p < -0.3));
  assert.deepEqual(ahead.pans, [], 'dead ahead is centred (no panner node is even built)');
});

test('predation with an unusable position or no player is still audible and does not throw', () => {
  for (const ev of [
    { type: 'predation', kind: 'crawler', x: NaN, y: 1 },
    { type: 'predation', kind: 'crawler' },
    { type: 'predation' },
  ]) {
    const cue = cueOf(ev);
    assert.equal(cue.failures, 0);
    assert.ok(cue.nodes > 0);
  }
  const noPlayer = cueOf({ type: 'predation', kind: 'crawler', x: 3, y: 3 }, { player: null });
  assert.equal(noPlayer.failures, 0);
  assert.ok(noPlayer.nodes > 0);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// The two new creatures
// ══════════════════════════════════════════════════════════════════════════════════════════════

/**
 * The `EnemyKind` union, read out of `src/core/types.js` rather than copied into this file — the
 * kind-keyed voice table is only as good as the list of kinds it is checked against, and a list
 * written here would stay at four when the union grew to five.
 * @returns {string[]}
 */
function contractEnemyKinds() {
  const src = readFileSync(new URL('../core/types.js', import.meta.url), 'utf8');
  const m = src.match(/@typedef \{([^}]+)\} EnemyKind/);
  assert.ok(m, 'src/core/types.js declares an EnemyKind typedef');
  const kinds = [...m[1].matchAll(/'([A-Za-z]+)'/g)].map((k) => k[1]);
  assert.ok(kinds.length >= 4, `parsed the EnemyKind union (${kinds.length} members)`);
  return kinds;
}

test('every EnemyKind in the contract has a voice of its own for hit, wake and wind', () => {
  const kinds = contractEnemyKinds();
  /** @type {Record<string, Map<string, string>>} */
  const seen = { enemyHit: new Map(), enemyWake: new Map(), enemyWind: new Map() };
  for (const type of Object.keys(seen)) {
    for (const kind of kinds) {
      const cue = cueOf({ type, kind, x: 3, y: 1, damage: 1, killed: false });
      assert.equal(cue.failures, 0, `${type}/${kind} threw`);
      assert.ok(cue.nodes > 0, `${type}/${kind} is inaudible`);
      // A signature of the cue's SHAPE (not its random detune): what it is made of.
      const sig = JSON.stringify([
        cue.filters.map((f) => f.type).sort(),
        cue.oscs.map((o) => o.type).sort(),
      ]);
      const twin = seen[type].get(sig);
      assert.equal(twin, undefined, `${type}: '${kind}' is built exactly like '${twin}' — it has no voice of its own`);
      seen[type].set(sig, kind);
    }
  }
});

test('the gorger is much lower and slower than a wraith; the thief is high and quick', () => {
  for (const type of ['enemyHit', 'enemyWake', 'enemyWind']) {
    const ev = { type, x: 3, y: 1, damage: 1, killed: false };
    const wraith = cueOf({ ...ev, kind: 'wraith' });
    const gorger = cueOf({ ...ev, kind: 'gorger' });
    const thief = cueOf({ ...ev, kind: 'thief' });
    assert.ok(top(gorger) < 500, `${type}: nothing in the gorger starts above 500 Hz (top ${top(gorger)})`);
    assert.ok(top(gorger) < top(wraith) / 2, `${type}: the gorger sits far below the wraith`);
    assert.ok(gorger.oscs.some((o) => o.f < 100), `${type}: the gorger has a sub-100 Hz body`);
    const bottom = Math.min(...thief.filters.map((f) => f.f), ...thief.oscs.map((o) => o.f));
    assert.ok(bottom > 1000, `${type}: nothing in the thief starts below 1 kHz (bottom ${bottom})`);
  }
  const lastStop = (/** @type {any} */ c) =>
    Math.max(...c.ctx.nodes.filter((/** @type {any} */ n) => Number.isFinite(n.stopped)).map((/** @type {any} */ n) => n.stopped));
  const wake = (/** @type {string} */ kind) => lastStop(cueOf({ type: 'enemyWake', kind, x: 3, y: 1 }));
  assert.ok(wake('gorger') > wake('wraith') * 1.5, 'the gorger takes its time');
  assert.ok(wake('thief') < wake('wraith') / 2, 'the thief is over at once');
});

test("the gorger's wake is never the one a pack of crawlers swallowed", () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  audio.handle([{ type: 'enemyWake', kind: 'crawler', x: 3, y: 1 }], state);
  // Control: inside AUDIO.WAKE_GAP a second crawler is swallowed…
  let mark = ctx.ops.length;
  audio.handle([{ type: 'enemyWake', kind: 'crawler', x: 4, y: 1 }], state);
  assert.equal(freqSpecs(ctx, mark, 'filter').length, 0, 'control: the pack limit is live');
  // …and a gorger is not.
  mark = ctx.ops.length;
  audio.handle([{ type: 'enemyWake', kind: 'gorger', x: 5, y: 1 }], state);
  assert.ok(freqSpecs(ctx, mark, 'osc').length > 0, 'the gorger speaks anyway');
});

test('a creature kind nobody has voiced yet falls back to the crawler and never throws', () => {
  const crawler = cueOf({ type: 'enemyWind', kind: 'crawler', x: 3, y: 1 });
  for (const kind of ['basilisk', 'constructor', '__proto__', 'toString', undefined, null, 7, {}]) {
    for (const type of ['enemyHit', 'enemyWake', 'enemyWind']) {
      const cue = cueOf({ type, kind, x: 3, y: 1, damage: 1, killed: true });
      assert.equal(cue.failures, 0, `${type} with kind ${String(kind)} threw`);
      assert.ok(cue.nodes > 0, `${type} with kind ${String(kind)} went silent`);
    }
    const wind = cueOf({ type: 'enemyWind', kind, x: 3, y: 1 });
    assert.deepEqual(
      wind.filters.map((f) => f.type),
      crawler.filters.map((f) => f.type),
      `kind ${String(kind)} winds up as a crawler`,
    );
  }
  const hurt = cueOf({ type: 'playerHit', kind: 'basilisk', damage: 1, x: 2, y: 1 });
  assert.equal(hurt.failures, 0);
  assert.ok(hurt.nodes > 0);
  const item = cueOf({ type: 'pickup', kind: 'anvil', x: 2, y: 1, value: 0 });
  assert.equal(item.failures, 0, 'an unknown item kind is silent, not an exception');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// The dread
// ══════════════════════════════════════════════════════════════════════════════════════════════

/** Dread heartbeat thuds (the lub: a sine set to 56 Hz) scheduled in an op slice. */
function dreadBeats(/** @type {any} */ ctx, /** @type {number} */ from) {
  return freqSpecs(ctx, from, 'osc').filter((o) => o.type === 'sine' && o.f === 56).length;
}

/** Run `seconds` of 50 ms frames. */
function run(/** @type {any} */ ctx, /** @type {any} */ audio, /** @type {any} */ state, /** @type {number} */ seconds) {
  const mark = ctx.ops.length;
  for (let i = 0; i < Math.round(seconds / 0.05); i++) {
    audio.update(state);
    ctx.advance(0.05);
  }
  return mark;
}

test('the dread growl opens with derived.dread and closes again; stats() reports its gain', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const { dreadGain } = graphOf(ctx);
  assert.equal(dreadGain.gain.value, 0, 'built parked at 0, like the portal hum');
  const state = makeState();
  const growl = (/** @type {number} */ from) =>
    ctx.opsSince(from).filter((/** @type {any} */ o) => o.node === dreadGain && o.method === 'target');

  // No `dread` field at all (Classic Descent, an older state): silence, and no exception.
  let mark = run(ctx, audio, state, 1);
  assert.ok(growl(mark).every((/** @type {any} */ o) => o.value === 0), 'a missing field is 0');
  assert.equal(audio.stats().dread, 0);
  assert.equal(dreadBeats(ctx, mark), 0);

  state.derived.dread = 1;
  mark = run(ctx, audio, state, 0.1);
  assert.equal(Math.max(...growl(mark).map((/** @type {any} */ o) => o.value)), AUDIO.DREAD.gain, 'full dread is the full growl');
  assert.equal(audio.stats().dread, AUDIO.DREAD.gain, 'and stats() says so');
  const cut = ctx
    .opsSince(mark)
    .filter((/** @type {any} */ o) => o.method === 'target' && o.param === 'frequency')
    .map((/** @type {any} */ o) => o.value);
  assert.ok(cut.includes(AUDIO.DREAD.cutMax), 'the filter opens as it nears');

  state.derived.dread = 0.5;
  mark = run(ctx, audio, state, 0.1);
  assert.equal(audio.stats().dread, AUDIO.DREAD.gain * 0.5, 'the level FOLLOWS dread (linear, by design)');
  assert.deepEqual(
    growl(mark).map((/** @type {any} */ o) => o.value),
    [audio.stats().dread],
    'and stats() reports what was WRITTEN to the gain node, not a recomputation of it',
  );

  state.derived.dread = 0;
  mark = run(ctx, audio, state, 0.1);
  assert.ok(growl(mark).some((/** @type {any} */ o) => o.value === 0), 'walking away closes it');
  assert.equal(audio.stats().dread, 0);
});

test('the dread is silent outside play, while muted, and for garbage', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  state.derived.dread = 0.8;

  run(ctx, audio, state, 0.1);
  assert.ok(audio.stats().dread > 0, 'control: it is on');

  state.phase = 'paused';
  let mark = run(ctx, audio, state, 2);
  assert.equal(audio.stats().dread, 0, 'a paused game has no dread');
  assert.equal(dreadBeats(ctx, mark), 0, 'and no heartbeat');

  state.phase = 'playing';
  run(ctx, audio, state, 0.1);
  assert.ok(audio.stats().dread > 0, 'control: back on');
  audio.setVolume(0);
  mark = run(ctx, audio, state, 2);
  assert.equal(audio.stats().dread, 0, 'mute silences it');
  assert.equal(dreadBeats(ctx, mark), 0);
  audio.setVolume(1);

  for (const junk of [NaN, Infinity, -3, '1', null, {}]) {
    state.derived.dread = /** @type {any} */ (junk);
    run(ctx, audio, state, 0.1);
    assert.equal(audio.stats().dread, 0, `dread ${String(junk)} is silence`);
  }
  state.derived.dread = 7;
  run(ctx, audio, state, 0.1);
  assert.equal(audio.stats().dread, AUDIO.DREAD.gain, 'and an overshoot clamps to 1');
  assert.equal(audio.stats().failures, 0);
});

test('the dread heartbeat runs from ~50 to ~110 bpm with dread', () => {
  const bpmAt = (/** @type {number} */ dread) => {
    const { ctx, audio } = makeAudio();
    audio.unlock();
    const state = makeState();
    state.derived.dread = dread;
    const mark = run(ctx, audio, state, 30);
    return dreadBeats(ctx, mark) * 2;
  };
  const slow = bpmAt(0.05);
  const fast = bpmAt(1);
  assert.ok(slow >= 48 && slow <= 58, `a distant gorger: ~50 bpm (measured ${slow})`);
  assert.ok(fast >= 104 && fast <= 114, `on top of you: ~110 bpm (measured ${fast})`);
  assert.equal(bpmAt(0), 0, 'no gorger, no heartbeat');
  assert.equal(bpmAt(AUDIO.DREAD.floor / 2), 0, 'and none below the floor: a heart beats or it does not');
});

test('each dread beat is a lub-dub a phone can play, and is not the low-fuel heartbeat', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  state.derived.dread = 0.6;
  const mark = run(ctx, audio, state, 3);
  const oscs = freqSpecs(ctx, mark, 'osc').filter((o) => o.type === 'sine');
  const lubs = oscs.filter((o) => o.f === 56);
  const dubs = oscs.filter((o) => o.f === 50);
  assert.ok(lubs.length >= 2, 'control: beats were scheduled');
  assert.equal(lubs.length, dubs.length, 'two thumps per beat');
  // The 3rd harmonic of each thud (168 / 150 Hz) is what a small speaker actually plays.
  assert.ok(oscs.some((o) => o.f === 56 * 3) && oscs.some((o) => o.f === 50 * 3), 'each thud carries a 3rd harmonic');
  // `audio.test.mjs` counts low-fuel beats as sines set between 60 and 75 Hz. None of these are.
  assert.ok(!oscs.some((o) => o.f > 60 && o.f < 75), 'distinct from the low-fuel heartbeat (68/62 Hz)');
});

test('one heart at a time: the low-fuel heartbeat takes over, the growl carries on', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  state.derived.dread = 0.9;
  state.derived.lowFuel = true;
  state.run.fuel = 10;
  const mark = run(ctx, audio, state, 4);
  assert.equal(dreadBeats(ctx, mark), 0, 'no second lub-dub phasing against the first');
  const fuelBeats = freqSpecs(ctx, mark, 'osc').filter((o) => o.f > 60 && o.f < 75).length;
  assert.ok(fuelBeats > 0, 'control: the low-fuel heart is beating');
  assert.ok(audio.stats().dread > 0, 'the growl still carries the dread underneath');

  state.derived.lowFuel = false;
  state.run.fuel = 90;
  const after = run(ctx, audio, state, 4);
  assert.ok(dreadBeats(ctx, after) > 0, 'refuelled: the dread gets its heart back');
});

test('a long stall does not dump a burst of backlogged dread beats', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  state.derived.dread = 1;
  run(ctx, audio, state, 2);
  ctx.advance(30); // the tab was in the background
  const mark = ctx.ops.length;
  audio.update(state);
  assert.ok(dreadBeats(ctx, mark) <= 2, `one frame schedules at most the look-ahead (${dreadBeats(ctx, mark)})`);
});

test('the growl is locked a just fourth below the drone, growls, and follows the level key', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const { dreadGain } = graphOf(ctx);
  // Walk back from the dread gain to its sources.
  const feeds = (/** @type {any} */ node) => ctx.connections.filter(([, b]) => b === node).map(([a]) => a);
  const filter = feeds(dreadGain)[0];
  assert.equal(filter.kind, 'filter');
  assert.equal(filter.type, 'lowpass');
  const mix = feeds(filter)[0];
  const sources = [];
  const stack = [mix];
  while (stack.length) {
    const n = stack.pop();
    for (const a of feeds(n)) (a.kind === 'osc' ? sources : stack).push(a);
  }
  const hz = sources.map((o) => o.frequency.value).sort((x, y) => x - y);
  const base = AUDIO.MUSIC.droneHz * 0.75;
  assert.equal(hz[0], base, `fundamental ${hz[0]} Hz is 3:4 against the ${AUDIO.MUSIC.droneHz} Hz drone`);
  assert.ok(hz.some((f) => f > 80), 'and there is a partial a laptop speaker can play');
  assert.ok(sources.every((o) => o.started >= 0), 'every oscillator is actually running');

  // The roughness: an LFO below 20 Hz modulating the mix GAIN (amplitude, not pitch).
  const lfo = ctx.connections.find(([a, b]) => b === mix.gain || (b && b.node === mix && b.name === 'gain'));
  assert.ok(lfo, 'something modulates the mix gain');
  const lfoOsc = feeds(lfo[0])[0];
  assert.equal(lfoOsc.kind, 'osc');
  assert.ok(lfoOsc.frequency.value > 2 && lfoOsc.frequency.value < 20, `AM at ${lfoOsc.frequency.value} Hz reads as a growl`);
  assert.ok(lfoOsc.started >= 0);

  // Deeper levels change key; the growl must go with the drone or the two lows beat as mud.
  const mark = ctx.ops.length;
  audio.handle([{ type: 'levelStart', level: 2 }], makeState({ level: 2 }));
  const retuned = ctx
    .opsSince(mark)
    .filter((/** @type {any} */ o) => o.method === 'target' && o.param === 'frequency' && sources.includes(o.node));
  assert.equal(retuned.length, sources.length, 'every growl oscillator is retuned with the key');
  const droneMove = Math.pow(2, -2 / 12); // level 2 is two semitones down (MUSIC_KEYS)
  assert.ok(Math.abs(Math.min(...retuned.map((/** @type {any} */ o) => o.value)) - base * droneMove) < 1e-9);
});

test('the dread is torn down with the rest and the engine stays callable', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const { dreadGain } = graphOf(ctx);
  const state = makeState();
  state.derived.dread = 1;
  run(ctx, audio, state, 0.2);
  audio.dispose();
  assert.ok(dreadGain.disconnects > 0, 'the growl is disconnected on dispose');
  assert.equal(audio.stats().dread, 0, 'and reports 0 once there is no graph');
  audio.update(state); // must not throw
  assert.equal(audio.stats().state, 'disposed');
});

test('a steady dread writes no parameters and builds no nodes between beats', () => {
  const { ctx, audio } = makeAudio({ music: 0 });
  audio.unlock();
  const { dreadGain } = graphOf(ctx);
  const state = makeState({ phase: 'playing' });
  state.derived.dread = 0.4;
  run(ctx, audio, state, 1);
  // From here on the value is not moving: the growl's own params must not be touched again.
  const mark = ctx.ops.length;
  run(ctx, audio, state, 3);
  const writes = ctx.opsSince(mark).filter((/** @type {any} */ o) => o.node === dreadGain);
  assert.deepEqual(writes, [], 'an unchanged dread schedules no redundant gain writes');
});
