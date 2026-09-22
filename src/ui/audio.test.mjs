// @ts-check
/**
 * Unit tests for src/ui/audio.js.
 *
 * Everything runs against a **minimal fake AudioContext** that records node creation, connections
 * and every AudioParam operation, so the tests can assert routing, envelopes, voice limiting and
 * node lifetime without a browser (and without making a sound).
 *
 * Run: `node src/ui/audio.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import path from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { createAudio, AUDIO } from './audio.js';
import { FakeCtx, FakeSource, graphOf, makeAudio, makeState } from './audio-fake.test-util.mjs';
// Tests may cross module lines (ARCHITECTURE.md §2 — the same exemption `src/state`'s perf and
// feasibility tests use to build real mazes). The RUNTIME rule is untouched: audio.js still imports
// `src/core` only. This import exists so the constants audio.js documents as "mirrors balance.js"
// are ASSERTED against balance.js instead of against a second hand-copied literal.
import { FUEL, PLAYER } from '../state/balance.js';

/**
 * The TypeScript compiler, if this repo has one. `typescript` is a dev-only tool that is not in
 * `package.json`, so the gates that need it SKIP loudly rather than failing on a fresh clone —
 * the same contract `src/ui/typecheck.test.mjs` uses, and the same reason.
 * @param {import('node:test').TestContext} t
 * @returns {any|null}
 */
function loadTypeScriptOrSkip(t) {
  for (const from of [import.meta.url, new URL('../../package.json', import.meta.url).href]) {
    try {
      return createRequire(from)('typescript');
    } catch {
      // try the next resolution root
    }
  }
  t.skip('no `typescript` resolvable from this repo (see src/ui/typecheck.test.mjs)');
  return null;
}

// The fake WebAudio context lives in `audio-fake.test-util.mjs` (shared with `audio-deep.test.mjs`).

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Graceful degradation
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('no WebAudio at all: every method is a silent no-op and nothing throws', () => {
  const audio = createAudio({ contextFactory: () => null, doc: null });
  assert.equal(audio.unlock(), false);
  assert.equal(audio.unlocked, false);
  assert.equal(audio.available, false);
  audio.handle([{ type: 'footstep', foot: 0 }], makeState());
  audio.update(makeState());
  audio.setVolume(0.5, 0.5);
  audio.playUi('confirm');
  audio.suspend();
  audio.resume();
  // A platform without WebAudio is not a failure of this module and `stats()` must not report it as
  // one: a log that cannot tell "no WebAudio here" from "audio crashed" turns every locked-down
  // browser into a bug report.
  assert.equal(audio.stats().state, 'absent', 'no WebAudio reads as absent, not failed');
  audio.dispose();
  audio.dispose();
  assert.equal(audio.stats().voices, 0);
  assert.equal(audio.stats().state, 'disposed', 'a disposed engine says so');
});

test('createAudio with no options at all is safe in Node (no AudioContext global)', () => {
  const audio = createAudio();
  assert.doesNotThrow(() => {
    audio.unlock();
    audio.update(makeState());
    audio.handle([{ type: 'levelStart', level: 1 }], makeState());
    audio.dispose();
  });
});

test('a throwing context factory is swallowed', () => {
  const audio = createAudio({
    contextFactory: () => {
      throw new Error('blocked by policy');
    },
    doc: null,
  });
  assert.equal(audio.unlock(), false);
  assert.doesNotThrow(() => audio.handle([{ type: 'bump', strength: 1 }], makeState()));
  assert.equal(audio.available, false);
});

test('a factory returning a garbage object degrades instead of throwing', () => {
  const audio = createAudio({ contextFactory: () => /** @type {any} */ ({}), doc: null });
  assert.equal(audio.unlock(), false);
  assert.equal(audio.available, false);
});

test('a context that throws while building the graph degrades to silence', () => {
  const ctx = new FakeCtx();
  ctx.createDynamicsCompressor = () => {
    throw new Error('nope');
  };
  const audio = createAudio({ contextFactory: () => ctx, doc: null });
  assert.equal(audio.unlock(), false);
  assert.equal(audio.available, false);
  assert.doesNotThrow(() => audio.update(makeState()));
});

test('garbage arguments never throw', () => {
  const { audio } = makeAudio();
  audio.unlock();
  assert.doesNotThrow(() => {
    audio.handle(null, null);
    audio.handle(undefined, undefined);
    audio.handle(/** @type {any} */ ('nope'), makeState());
    audio.handle([null, undefined, {}, { type: 'unknownEvent' }], null);
    audio.update(null);
    audio.update(/** @type {any} */ (42));
    audio.setVolume(NaN, NaN);
    audio.setVolume(/** @type {any} */ ('loud'));
    audio.playUi(/** @type {any} */ ('weird'));
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Routing
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('unlock builds master -> compressor -> destination with sfx and music buses', () => {
  const { ctx, audio } = makeAudio();
  assert.equal(audio.unlock(), true);
  assert.equal(audio.unlocked, true);
  assert.equal(ctx.resumes, 1);

  const comp = ctx.of('compressor');
  assert.equal(comp.length, 1, 'exactly one master compressor');
  assert.ok(ctx.reaches(comp[0]), 'the compressor reaches the destination');

  // …through the soft-clip limiter, whose curve must be monotonic, odd and inside [-1, 1].
  const ws = ctx.of('waveshaper');
  assert.equal(ws.length, 1, 'exactly one limiter');
  assert.ok(
    ctx.connections.some(([a, b]) => a === comp[0] && b === ws[0]),
    'compressor -> limiter',
  );
  assert.ok(
    ctx.connections.some(([a, b]) => a === ws[0] && b === ctx.destination),
    'limiter -> destination',
  );
  const curve = ws[0].curve;
  assert.ok(curve instanceof Float32Array && curve.length > 64);
  assert.ok(Math.abs(curve[(curve.length - 1) / 2]) < 1e-9, 'the curve passes through the origin');
  for (let i = 1; i < curve.length; i++) {
    assert.ok(curve[i] >= curve[i - 1], 'the transfer curve must be monotonic');
    assert.ok(Math.abs(curve[i]) < 1, 'the transfer curve can never output a clipped sample');
  }
  // The ceiling the limiter is FOR, stated as a number — and the loudness it costs to have it.
  //
  // WHY both halves: `LIMIT_K` was a bare constant with a comment and no assertion, so the one
  // thing the curve exists to guarantee (a sample above 1.0 is arithmetically impossible) and the
  // one thing it costs (a global soft saturation applied to every sound in the game, forever) were
  // both unstated. A reviewer measuring it at FULL SCALE reads a −3.16 dB tax and wants the
  // constant changed; measured at the level the game actually reaches, it is −2.01 dB. The
  // difference is not opinion, it is which input you evaluate at, so the operating point belongs
  // in the test beside the ceiling.
  //
  // The operating point: over 40 s of real play at slider 1.0 the destination peaked at 0.5988,
  // which inverts through this curve to a 0.755 pre-limiter peak. Both promises are asserted —
  // it FIRES where it must (nothing above the ceiling gets out, whatever is fed in) and stays
  // SILENT where it must (at the level the game actually plays at, it is a gentle saturation, not
  // a limiter squashing the mix).
  const k = AUDIO.LIMIT_K;
  /** Read the shipped curve at an arbitrary input, exactly as WebAudio would (linear interp). */
  const shape = (x) => {
    const pos = ((Math.max(-1, Math.min(1, x)) + 1) / 2) * (curve.length - 1);
    const i = Math.floor(pos);
    return i >= curve.length - 1 ? curve[curve.length - 1] : curve[i] + (pos - i) * (curve[i + 1] - curve[i]);
  };
  const ceiling = Math.tanh(k) / k;
  assert.ok(ceiling < 1, `the ceiling is below full scale (${ceiling.toFixed(4)})`);
  // Fires: anything at or beyond full scale is held under the ceiling. The curve is what makes
  // clipping impossible, and a WaveShaper clamps its input to [-1, 1] before reading the table.
  for (const over of [1, 1.5, 4, 40]) {
    assert.ok(shape(over) <= ceiling + 1e-6, `an input of ${over} still comes out under the ceiling`);
  }
  // Stays silent: at the game's measured operating peak the tax is small, and it is smaller still
  // at ordinary levels. A `LIMIT_K` raised until the curve starts eating the mix fails here.
  const taxDb = (x) => -20 * Math.log10(shape(x) / x);
  assert.ok(taxDb(0.755) < 2.5, `at the measured operating peak the tax is ${taxDb(0.755).toFixed(2)} dB`);
  assert.ok(taxDb(0.3) < 0.6, `a quiet cue is essentially untouched (${taxDb(0.3).toFixed(2)} dB)`);
  // …and the headroom that buys is stated as a BAND, so "the game is quiet" is a number and not a
  // feeling. A full-scale sum leaves the limiter this many dB below 0 dBFS:
  //   > 1.5 dB — the limiter must actually do something. `k` small enough is an identity curve,
  //     and then the compressor's 4 ms attack is the only thing between a twelve-cue frame
  //     (measured peak 1.32) and a hard digital click. That mutation passed every other assertion
  //     here, which is how the band came to be two-sided.
  //   < 4 dB  — and it must not be a brickwall: past that it is throwing away master headroom the
  //     game can never get back, on every sound, forever.
  const headroomDb = -20 * Math.log10(ceiling);
  assert.ok(headroomDb > 1.5, `the limiter is a no-op at this k (only ${headroomDb.toFixed(2)} dB of ceiling)`);
  assert.ok(headroomDb < 4, `the ceiling costs ${headroomDb.toFixed(2)} dB of headroom at full scale`);

  // Every tuning number the compressor is given comes from `AUDIO.COMP`, and the LIST is read off
  // that frozen object rather than transcribed here. A hand-written list of five names beside the
  // real one drifts in the member nobody copied; deriving it means a sixth parameter added to
  // `AUDIO.COMP` and forgotten in `graph.js` fails this assertion instead of passing it.
  // (Found by mutation: deleting the five `pSet` calls outright killed no test at all.)
  const compParams = Object.keys(AUDIO.COMP);
  assert.ok(compParams.length >= 4, `AUDIO.COMP names the compressor's parameters (${compParams.length})`);
  for (const name of compParams) {
    const set = ctx.ops.filter((o) => o.node === comp[0] && o.param === name && o.method === 'set');
    assert.ok(set.length >= 1, `the compressor's ${name} is never written — AUDIO.COMP.${name} is decoration`);
    assert.equal(set[set.length - 1].value, AUDIO.COMP[name], `compressor ${name} comes from AUDIO.COMP`);
  }

  // The only thing allowed into the compressor is the master gain.
  const intoComp = ctx.connections.filter(([, b]) => b === comp[0]).map(([a]) => a);
  assert.equal(intoComp.length, 1);
  const master = intoComp[0];
  assert.equal(master.kind, 'gain');

  // Two independent buses land on the master.
  const intoMaster = ctx.connections.filter(([, b]) => b === master).map(([a]) => a);
  assert.ok(intoMaster.length >= 2, 'sfx and music buses both reach the master');
  for (const bus of intoMaster) assert.equal(bus.kind, 'gain');
});

test('unlock is idempotent: one context, one graph, one noise buffer', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const nodesAfterFirst = ctx.nodes.length;
  audio.unlock();
  audio.unlock();
  assert.equal(ctx.nodes.length, nodesAfterFirst, 'no second graph');
  // One shared noise buffer plus one impulse response per reverb bus, all built once.
  assert.equal(ctx.buffers, 3, 'the noise buffer and the two IRs are created exactly once');
});

test('the noise buffer is shared by every noise voice', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  for (let i = 0; i < 6; i++) {
    audio.handle([{ type: 'bump', strength: 1 }], state);
    ctx.advance(0.5);
    audio.update(state);
  }
  assert.equal(ctx.buffers, 3, 'buffers are created once at unlock, never per voice');
  const sources = ctx.of('bufferSource');
  assert.ok(sources.length >= 6);
  const first = sources[0].buffer;
  for (const s of sources) assert.equal(s.buffer, first, 'all sources share one buffer');
});

test('every cue voice reaches the destination', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  audio.handle(
    [
      { type: 'footstep', foot: 0 },
      { type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 },
      { type: 'pickup', kind: 'oil', x: 1, y: 1, value: 12 },
      { type: 'levelStart', level: 1 },
    ],
    state,
  );
  const sources = ctx.nodes.filter((n) => n instanceof FakeSource && n.started >= 0);
  assert.ok(sources.length > 6);
  for (const s of sources) {
    // Every started source is either audible (reaches the destination) or an LFO (modulates a param).
    assert.ok(
      ctx.reaches(s) || ctx.modulates(s),
      `source ${s.kind}#${s.id} is connected to nothing`,
    );
  }
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Voice limiting & lifetime
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('voice count never exceeds the cap under an event flood', () => {
  const { ctx, audio } = makeAudio({ maxVoices: 8 });
  audio.unlock();
  const state = makeState();
  const flood = [];
  for (let i = 0; i < 40; i++) flood.push({ type: 'bump', strength: 1 });
  audio.handle(flood, state);
  const s = audio.stats();
  assert.ok(s.voices <= 8, `voices ${s.voices} exceeded the cap`);
  assert.ok(s.stolen + s.dropped > 0, 'the limiter actually engaged');
});

test('stolen voices are disconnected, so nodes never leak', () => {
  const { ctx, audio } = makeAudio({ maxVoices: 6 });
  audio.unlock();
  const state = makeState();
  for (let i = 0; i < 60; i++) audio.handle([{ type: 'bump', strength: 1 }], state);
  // Every source created for a voice that is no longer live must have been disconnected, except
  // the ones still sounding: the live voices and the stolen tails still fading in the retire ring
  // (at most one pool's worth). No shipped cue voice owns more than two sources. The always-on
  // generators never get a stop time, which is how they are told apart here.
  const live = audio.stats().voices;
  const voiceNodes = ctx.nodes.filter(
    (n) => (n.kind === 'osc' || n.kind === 'bufferSource') && n.stopped < Infinity,
  );
  const connected = voiceNodes.filter((n) => n.disconnects === 0).length;
  assert.ok(voiceNodes.length > 60, 'the storm actually created voices');
  assert.ok(
    connected <= (live + 6) * 2,
    `${connected}/${voiceNodes.length} voice sources are still connected`,
  );
});

test('voices release on ended and the pool returns to empty', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  audio.handle([{ type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 }], state);
  assert.ok(audio.stats().voices > 0);
  ctx.advance(3); // fires onended for every finished source
  assert.equal(audio.stats().voices, 0, 'onended released every voice');
  for (const n of ctx.nodes) {
    if (n instanceof FakeSource && n.started >= 0 && n.stopped < Infinity) {
      assert.ok(n.disconnects > 0, `node ${n.kind}#${n.id} stayed connected`);
    }
  }
});

test('the per-frame reap releases voices even when onended never fires', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  // A title-screen state so update() itself schedules no torch crackle while we count.
  const state = makeState({ phase: 'title' });
  // Strip onended after scheduling: this is what a suspended context looks like.
  audio.handle([{ type: 'bump', strength: 1 }], state);
  for (const n of ctx.nodes) n.onended = null;
  assert.ok(audio.stats().voices > 0);
  ctx.currentTime += 5;
  audio.update(state);
  assert.equal(audio.stats().voices, 0, 'reap() cleaned up the orphaned voices');
});

test('dispose disconnects every node of the fixed graph, not just the ones it remembered', () => {
  // The "leak-free" invariant says every node is disconnected, and `graph.js` delivers that by
  // registering each one with `keep()` as it is built. A node that is built but never `keep()`ed
  // is invisible to teardown and simply stays wired to the destination for the life of the page —
  // and nothing noticed: dropping `keep()` from the limiter killed no test (found by mutation).
  //
  // So the list is read off the CONTEXT rather than transcribed: every node that exists when the
  // graph has finished building must be disconnected once the engine is disposed.
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const built = ctx.nodes.filter((n) => n.kind !== 'destination');
  // A floor, not a pin: the mixer is a dozen-odd nodes and grows; a filter that found nothing
  // would make the loop below vacuous.
  assert.ok(built.length >= 10, `the fixed graph was built (${built.length} nodes)`);
  audio.dispose();
  const stillWired = built.filter((n) => n.disconnects === 0).map((n) => `${n.kind}#${n.id}`);
  assert.deepEqual(stillWired, [], `left connected after dispose: ${stillWired.join(', ')}`);
});

test('dispose stops and disconnects everything and is idempotent', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  audio.handle([{ type: 'levelStart', level: 3 }], makeState());
  audio.dispose();
  audio.dispose();
  assert.equal(audio.stats().voices, 0);
  assert.equal(audio.available, false);
  assert.equal(ctx.closes, 1);
  assert.doesNotThrow(() => audio.update(makeState()));
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Cue behaviour
// ══════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Peak envelope amplitude in the given op slice: the attack ramps (`lin`) every voice's head gain
 * climbs to. Static `set`s are deliberately ignored — those are send levels and relative partial
 * gains, not loudness.
 */
function peakGain(ops) {
  let peak = 0;
  for (const op of ops) {
    if (op.param === 'gain' && op.method === 'lin') {
      if (op.value > peak) peak = op.value;
    }
  }
  return peak;
}

/** All filter cutoffs scheduled in the given op slice. */
function filterFreqs(ops) {
  return ops.filter((o) => o.param === 'frequency' && o.node.kind === 'filter').map((o) => o.value);
}

test('footsteps alternate pitch per foot and are louder at a full stride', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const walking = makeState({ player: { ...makeState().player, vx: 2.4, vy: 0 } });
  const striding = makeState({ player: { ...makeState().player, vx: 3.2, vy: 0 } });

  const m0 = ctx.ops.length;
  audio.handle([{ type: 'footstep', foot: 0 }], walking);
  const left = ctx.opsSince(m0);
  ctx.advance(0.5);

  const m1 = ctx.ops.length;
  audio.handle([{ type: 'footstep', foot: 1 }], walking);
  const right = ctx.opsSince(m1);
  ctx.advance(0.5);

  const m2 = ctx.ops.length;
  audio.handle([{ type: 'footstep', foot: 0 }], striding);
  const stride = ctx.opsSince(m2);

  const leftF = filterFreqs(left)[0];
  const rightF = filterFreqs(right)[0];
  assert.ok(leftF > 0 && rightF > 0, 'both feet filter the noise burst');
  assert.ok(leftF > rightF, 'the two feet have distinct centre frequencies');

  assert.ok(
    peakGain(stride) > peakGain(left) * 1.2,
    `full stride (${peakGain(stride)}) should be clearly louder than a walk step (${peakGain(left)})`,
  );
  assert.ok(peakGain(left) <= AUDIO.STEP_GAIN.max + 1e-6);
});

test('rapid gem pickups raise the arpeggio pitch (combo), a slow one resets it', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();

  /** @returns {number} the fundamental of the first note of the arpeggio */
  function pickup() {
    const mark = ctx.ops.length;
    audio.handle([{ type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 }], state);
    const freqs = ctx
      .opsSince(mark)
      .filter((o) => o.param === 'frequency' && o.node.kind === 'osc')
      .map((o) => o.value);
    return freqs[0];
  }

  const f0 = pickup();
  ctx.advance(0.2);
  const f1 = pickup();
  ctx.advance(0.2);
  const f2 = pickup();
  assert.ok(f1 > f0 * 1.05, 'second quick gem is higher');
  assert.ok(f2 > f1 * 1.05, 'third quick gem is higher again');

  ctx.advance(AUDIO.COMBO_WINDOW + 0.5);
  const f3 = pickup();
  assert.ok(Math.abs(f3 - f0) < 1e-6, 'the combo lapses back to the base pitch');
});

test('the map scroll has its own cue: not the gem chime, not the oil whoosh, no combo step', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();

  /**
   * What one pickup of `kind` builds: its oscillator fundamentals and its noise filter types.
   * @param {string} kind
   */
  function cue(kind) {
    const mark = ctx.ops.length;
    const nodes = ctx.nodes.length;
    audio.handle([{ type: 'pickup', kind, x: 1, y: 1, value: 0 }], state);
    const added = ctx.nodes.slice(nodes);
    const freqs = ctx
      .opsSince(mark)
      .filter((o) => o.param === 'frequency' && o.node.kind === 'osc' && o.method === 'set')
      .map((o) => Math.round(o.value));
    return {
      freqs,
      oscTypes: added.filter((n) => n.kind === 'osc').map((n) => n.type),
      noise: added.filter((n) => n.kind === 'bufferSource').length,
      filters: added.filter((n) => n.kind === 'filter').map((n) => n.type),
    };
  }

  const gem = cue('gem');
  ctx.advance(AUDIO.COMBO_WINDOW + 0.5);
  const oil = cue('oil');
  ctx.advance(2);
  const map = cue('map');
  assert.ok(map.freqs.length >= 3, `the map cue has a chime (${map.freqs})`);
  assert.ok(map.noise >= 3, 'and a parchment rustle made of several crackles');
  assert.notDeepEqual(map.freqs, gem.freqs, 'not the gem arpeggio');
  assert.notDeepEqual(map.freqs, oil.freqs, 'not the oil refill');
  assert.ok(!map.oscTypes.includes('triangle'), 'no gem/oil triangle voice in the map cue');
  assert.ok(map.filters.includes('bandpass') && map.filters.includes('lowpass'));
  // Fundamentals only (each note also carries a quiet 2.76× bell partial): three notes, rising.
  const notes = map.freqs.filter((f) => f < 1000);
  assert.equal(notes.length, 3, `three chime notes (${map.freqs})`);
  assert.ok(notes[0] < notes[1] && notes[1] < notes[2], `the chime rises (${notes})`);

  // A replayed event inside the throttle window builds nothing.
  const again = cue('map');
  assert.equal(again.freqs.length + again.noise, 0, 'the map cue is rate-limited');

  // The map cue does not touch the gem combo ladder: gem, map, gem climbs exactly one rung — the
  // same as gem, gem — and a map on its own never starts a combo.
  ctx.advance(AUDIO.COMBO_WINDOW + 0.5);
  const base = cue('gem').freqs[0];
  ctx.advance(0.1);
  const rung1 = cue('gem').freqs[0];
  assert.ok(rung1 > base, 'sanity: two quick gems climb');
  ctx.advance(AUDIO.COMBO_WINDOW + 0.5);
  assert.equal(cue('gem').freqs[0], base);
  ctx.advance(0.1);
  assert.ok(cue('map').freqs.length > 0);
  ctx.advance(0.1);
  assert.equal(cue('gem').freqs[0], rung1, 'a map between two gems is not a combo step');
  ctx.advance(AUDIO.COMBO_WINDOW + 0.5);
  assert.ok(cue('map').freqs.length > 0);
  ctx.advance(0.1);
  assert.equal(cue('gem').freqs[0], base, 'a map alone never starts a combo');

  // An unknown kind is silent rather than a gem.
  ctx.advance(3);
  const unknown = cue('relic');
  assert.equal(unknown.freqs.length + unknown.noise, 0);
});

test('bump strength scales the thud', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  const m0 = ctx.ops.length;
  audio.handle([{ type: 'bump', strength: 0.05 }], state);
  const soft = peakGain(ctx.opsSince(m0));
  ctx.advance(1);
  const m1 = ctx.ops.length;
  audio.handle([{ type: 'bump', strength: 1 }], state);
  const hard = peakGain(ctx.opsSince(m1));
  assert.ok(hard > soft * 2, `hard bump ${hard} should dwarf a graze ${soft}`);
});

test('level start, fanfare and game over each schedule several voices', () => {
  for (const ev of [
    { type: 'levelStart', level: 2 },
    { type: 'levelComplete', level: 2, bonus: 1200 },
    { type: 'gameOver', score: 999, newBest: true },
  ]) {
    const { ctx, audio } = makeAudio();
    audio.unlock();
    const before = ctx.nodes.length;
    audio.handle([ev], makeState());
    assert.ok(ctx.nodes.length - before >= 6, `${ev.type} produced too little sound`);
    assert.ok(audio.stats().voices >= 3, `${ev.type} should use several voices`);
  }
});

test('UI blips play through handle() and through playUi()', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const a = ctx.nodes.length;
  audio.handle([{ type: 'uiMove' }, { type: 'uiConfirm' }], makeState({ phase: 'title' }));
  assert.ok(ctx.nodes.length > a);
  const b = ctx.nodes.length;
  audio.playUi('back');
  assert.ok(ctx.nodes.length > b);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Continuous cues
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('portal hum opens with derived.nearExit and closes again', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();

  const { portalGain } = graphOf(ctx);
  const hum = (from) =>
    ctx.opsSince(from).filter((o) => o.node === portalGain && o.method === 'target');

  const far = ctx.ops.length;
  audio.update(state);
  assert.ok(
    hum(far).every((o) => o.value < 0.02),
    'the hum is silent far from the exit',
  );

  state.derived.nearExit = 1;
  ctx.advance(0.016);
  const mark = ctx.ops.length;
  audio.update(state);
  const gains = hum(mark).map((o) => o.value);
  const cutoffs = ctx
    .opsSince(mark)
    .filter((o) => o.method === 'target' && o.param === 'frequency')
    .map((o) => o.value);
  assert.ok(Math.max(...gains) > 0.05, 'the hum gets loud on the portal');
  assert.ok(Math.max(...cutoffs) > AUDIO.PORTAL.cutMax * 0.9, 'the filter opens up');

  state.derived.nearExit = 0;
  ctx.advance(0.016);
  const closing = ctx.ops.length;
  audio.update(state);
  assert.ok(
    hum(closing).some((o) => o.value === 0),
    'walking away closes the hum',
  );
});

test('the portal hum pans toward the exit so it can be navigated by ear', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const { panner } = graphOf(ctx);
  // A 3x3 stub level: the exit sits east of the player at (5.5, 1.5).
  const level = {
    maze: { width: 3, height: 3, cols: 1, rows: 1, tiles: new Uint8Array(9), start: { x: 1, y: 1 }, exit: { x: 5, y: 1 }, seed: 1 },
    validation: null,
    items: [],
    torches: [],
    fuel: 60,
    par: 30,
  };
  const state = makeState({ levelData: level, derived: { exitDist: 4, nearExit: 0.9, lowFuel: false } });
  state.player.x = 1.5;
  state.player.y = 1.5;

  /** @returns {number} the pan value written this frame */
  function panFor(angle) {
    state.player.angle = angle;
    const mark = ctx.ops.length;
    audio.update(state);
    ctx.advance(0.05);
    const ops = ctx.opsSince(mark).filter((o) => o.node === panner);
    return ops.length ? ops[ops.length - 1].value : 0;
  }

  // Facing north (-π/2): the exit is due east, i.e. hard right.
  assert.ok(panFor(-Math.PI / 2) > 0.5, 'exit on the right pans right');
  // Facing south (+π/2): the same exit is now to the left.
  assert.ok(panFor(Math.PI / 2) < -0.5, 'exit on the left pans left');
  // Facing it head on: centred.
  assert.ok(Math.abs(panFor(0)) < 0.2, 'exit dead ahead stays centred');
});

test('the torch crackles only while playing, and thins out as the fuel runs down', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const { torchGain } = graphOf(ctx);

  const count = (state, seconds) => {
    const mark = ctx.nodes.length;
    const frames = Math.round(seconds / 0.05);
    for (let i = 0; i < frames; i++) {
      audio.update(state);
      ctx.advance(0.05);
    }
    return ctx.nodes.slice(mark).filter((n) => n.kind === 'bufferSource').length;
  };

  const title = makeState({ phase: 'title' });
  assert.equal(count(title, 5), 0, 'no torch in the title screen');

  const full = makeState({ run: { ...makeState().run, fuel: 100 } });
  const hot = count(full, 10);
  assert.ok(hot > 8, `a burning torch should crackle (${hot} pops in 10 s)`);

  const dying = makeState({ run: { ...makeState().run, fuel: 2 } });
  const cold = count(dying, 10);
  assert.ok(cold < hot, `a dying torch crackles less (${hot} -> ${cold})`);

  // …and the flame bed follows the fuel too.
  const beds = ctx.ops.filter((o) => o.node === torchGain && o.method === 'target');
  assert.ok(beds.length >= 2);
  assert.ok(beds[beds.length - 1].value < beds[0].value || beds[0].value === 0);
});

test('an unchanged frame schedules no redundant parameter writes', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  audio.update(state);
  ctx.advance(0.016);
  audio.update(state); // settle
  ctx.advance(0.016);
  const mark = ctx.ops.length;
  for (let i = 0; i < 30; i++) {
    audio.update(state);
    ctx.advance(0.016);
  }
  const writes = ctx.opsSince(mark).filter((o) => o.method === 'target');
  // Nothing moved, so nothing may be rescheduled: mixer, portal, torch bed and drone all hold.
  assert.equal(writes.length, 0, `redundant continuous writes: ${writes.length}`);
});

test('the heartbeat only beats while playing on low fuel, and speeds up as fuel drops', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();

  // Not low on fuel: nothing.
  assert.equal(countBeats(ctx, audio, state, 3), 0, 'a full torch has no heartbeat');

  // Low fuel but paused: still nothing.
  state.derived.lowFuel = true;
  state.phase = 'paused';
  assert.equal(countBeats(ctx, audio, state, 3), 0, 'a paused game has no heartbeat');

  // Playing at 15% fuel: beats appear.
  state.phase = 'playing';
  state.run.fuel = 15;
  const slowBeats = countBeats(ctx, audio, state, 6);
  assert.ok(slowBeats > 0, 'low fuel starts the heartbeat');

  // Nearly empty: measurably faster.
  state.run.fuel = 0.5;
  const fastBeats = countBeats(ctx, audio, state, 6);
  assert.ok(
    fastBeats > slowBeats,
    `heartbeat should accelerate (${slowBeats} -> ${fastBeats} beats / 6 s)`,
  );

  // Refuelled: it stops.
  state.derived.lowFuel = false;
  state.run.fuel = 90;
  const after = countBeats(ctx, audio, state, 4);
  assert.equal(after, 0, 'the heartbeat stops once the torch is refilled');
});

/** Run `seconds` of frames and count scheduled heartbeat thumps (sine oscillators under 100 Hz). */
function countBeats(ctx, audio, state, seconds) {
  const mark = ctx.ops.length;
  const frames = Math.round(seconds / 0.05);
  for (let i = 0; i < frames; i++) {
    audio.update(state);
    ctx.advance(0.05);
  }
  return ctx
    .opsSince(mark)
    .filter((o) => o.param === 'frequency' && o.method === 'set' && o.value > 60 && o.value < 75)
    .length;
}

test('generative music schedules plucks over time and stops when music is muted', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState({ phase: 'title' });

  const mark = ctx.ops.length;
  for (let i = 0; i < 600; i++) {
    audio.update(state);
    ctx.advance(0.05); // 30 s
  }
  const notes = ctx.opsSince(mark).filter((o) => o.param === 'gain' && o.method === 'exp').length;
  assert.ok(notes > 4, `expected a handful of plucks in 30 s, saw ${notes}`);

  state.settings.music = 0;
  const mark2 = ctx.ops.length;
  for (let i = 0; i < 600; i++) {
    audio.update(state);
    ctx.advance(0.05);
  }
  const silentNotes = ctx
    .opsSince(mark2)
    .filter((o) => o.param === 'gain' && o.method === 'exp').length;
  assert.equal(silentNotes, 0, 'music 0 must schedule no plucks at all');
});

test('a long stall does not dump a burst of backlogged sounds', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState({ phase: 'title' });
  audio.update(state);
  ctx.currentTime += 600; // ten minutes with a hidden tab
  const mark = ctx.nodes.length;
  audio.update(state);
  assert.ok(ctx.nodes.length - mark < 8, 'the scheduler rebased instead of catching up');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Mixing
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('setVolume moves the master and music buses and mute skips voices entirely', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();

  const mark = ctx.ops.length;
  audio.setVolume(0.5, 0.25);
  const moved = ctx.opsSince(mark).filter((o) => o.method === 'target' && o.param === 'gain');
  assert.ok(moved.length >= 2, 'both buses were retargeted');

  audio.setVolume(0);
  const nodesBefore = ctx.nodes.length;
  audio.handle(
    [
      { type: 'footstep', foot: 0 },
      { type: 'bump', strength: 1 },
      { type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 },
      { type: 'levelComplete', level: 1, bonus: 10 },
    ],
    state,
  );
  assert.equal(ctx.nodes.length, nodesBefore, 'a muted engine allocates no voices');
  assert.equal(audio.stats().voices, 0);
});

test('update() adopts the volume settings from the state', () => {
  const { ctx, audio } = makeAudio({ volume: 1, music: 1 });
  audio.unlock();
  const state = makeState();
  audio.update(state);
  ctx.advance(0.016);

  state.settings.volume = 0;
  const mark = ctx.ops.length;
  audio.update(state);
  const targets = ctx.opsSince(mark).filter((o) => o.method === 'target' && o.param === 'gain');
  assert.ok(
    targets.some((o) => o.value === 0),
    'the master follows Settings.volume without an explicit setVolume call',
  );
});

test('a direct setVolume survives frames where the settings did not change', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  audio.update(state); // adopt the settings once
  audio.setVolume(0); // e.g. a mute hotkey that has not reached the store yet
  for (let i = 0; i < 10; i++) {
    ctx.advance(0.016);
    audio.update(state);
  }
  const before = ctx.nodes.length;
  audio.handle([{ type: 'bump', strength: 1 }], state);
  assert.equal(ctx.nodes.length, before, 'still muted after ten frames of unchanged settings');

  state.settings.volume = 0.9; // the player moves the slider: settings win again
  audio.update(state);
  audio.handle([{ type: 'bump', strength: 1 }], state);
  assert.ok(ctx.nodes.length > before, 'a settings change takes over');
});

test('a context without createWaveShaper still builds a working graph', () => {
  const ctx = new FakeCtx();
  // @ts-ignore — deliberately removing an optional factory method
  ctx.createWaveShaper = undefined;
  const audio = createAudio({ contextFactory: () => ctx, doc: null, seed: 5 });
  assert.equal(audio.unlock(), true);
  const comp = ctx.of('compressor')[0];
  assert.ok(
    ctx.connections.some(([a, b]) => a === comp && b === ctx.destination),
    'the compressor falls back to feeding the destination directly',
  );
  audio.handle([{ type: 'pickup', kind: 'gem', x: 1, y: 1, value: 1 }], makeState());
  assert.ok(audio.stats().voices > 0);
});

test('every optional WebAudio constructor can be missing and the master still reaches the speakers', () => {
  // WHY this is a loop and not one case: `createDynamicsCompressor` was the FIRST node
  // `buildGraph()` builds and the only optional constructor in the file with no guard, so a
  // context without it threw out of `buildGraph()` into `unlock()`'s catch — `built` stayed false,
  // the engine was marked dead with reason `'failed'` and the graph was torn down for the rest of
  // the session. A locked-down browser was reported as a bug in this module and went permanently
  // silent, which is the exact outcome the "never throws / degrades to a silent no-op" invariant
  // promises not to have. The guard existed for the other three, which is why only this one broke.
  //
  // Fixing the instance is half of it. Closing the class means the gate has to prove that EVERY
  // optional constructor can be absent, so the next one added without a guard fails here.
  const optional = ['createDynamicsCompressor', 'createWaveShaper', 'createConvolver', 'createStereoPanner'];
  // A floor, not a pin: a fifth optional node does not need to edit this line, and a list that
  // silently emptied would make the loop vacuous.
  assert.ok(optional.length >= 4, 'the optional-constructor list is non-trivial');

  for (const missing of [...optional, ...[optional]]) {
    const names = Array.isArray(missing) ? missing : [missing];
    const label = names.length > 1 ? 'all of them at once' : names[0];
    // `makeAudio` validates the names, so a typo here throws instead of quietly testing nothing.
    const { ctx, audio } = makeAudio({ omit: names });
    assert.equal(audio.unlock(), true, `${label}: the graph still builds`);
    assert.equal(audio.stats().state, 'running', `${label}: 'running', not 'failed'`);
    assert.equal(audio.stats().failures, 0, `${label}: nothing threw on the way`);

    // The master gain must still have a path to the destination, whichever stages dropped out.
    const gains = ctx.of('gain');
    assert.ok(gains.length > 0, `${label}: a mixer was built`);
    assert.ok(
      gains.some((g) => ctx.reaches(g, ctx.destination)),
      `${label}: nothing in the mixer reaches the destination`,
    );

    // And it must still make a sound, not just exist.
    const before = ctx.nodes.length;
    audio.handle([{ type: 'pickup', kind: 'gem', x: 1, y: 1, value: 1 }], makeState());
    assert.ok(ctx.nodes.length > before && audio.stats().voices > 0, `${label}: a cue is still audible`);
    assert.equal(audio.stats().failures, 0, `${label}: the cue did not throw either`);
  }
});

test('the compressor is present on a normal context (the case above is not vacuous)', () => {
  // The control for the loop above: if `omit` ever stopped removing anything, every case there
  // would pass by testing the ordinary graph. This asserts the ordinary graph is different.
  const { ctx } = makeAudio();
  const plain = makeAudio();
  plain.audio.unlock();
  assert.equal(plain.ctx.of('compressor').length, 1, 'the shipped graph has its compressor');
  const { audio: bare, ctx: bareCtx } = makeAudio({ omit: ['createDynamicsCompressor'] });
  bare.unlock();
  assert.equal(bareCtx.of('compressor').length, 0, 'omit really removed it');
  assert.ok(ctx !== bareCtx);
});

test('music is ducked by the phase (paused is quieter than the title screen)', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();

  const { musicBus } = graphOf(ctx);
  // The bus is only rewritten when the level actually moves, so track the last written value.
  let last = null;

  function busTarget(phase) {
    const state = makeState({ phase });
    const mark = ctx.ops.length;
    audio.update(state);
    ctx.advance(0.05);
    audio.update(state);
    const targets = ctx.opsSince(mark).filter((o) => o.node === musicBus && o.method === 'target');
    if (targets.length) last = targets[targets.length - 1].value;
    return last;
  }

  const paused = busTarget('paused');
  const title = busTarget('title');
  const playing = busTarget('playing');
  assert.ok(typeof paused === 'number' && typeof title === 'number');
  assert.ok(paused < title, `paused (${paused}) must duck under title (${title})`);
  assert.ok(playing < title, `playing (${playing}) sits back under title (${title})`);
  assert.ok(paused < playing, `paused (${paused}) is quieter than playing (${playing})`);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Document integration
// ══════════════════════════════════════════════════════════════════════════════════════════════

/** A tiny document stub that can dispatch to registered listeners. */
function fakeDoc() {
  const listeners = new Map();
  return {
    hidden: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (set) set.delete(fn);
    },
    fire(type) {
      const set = listeners.get(type);
      if (set) for (const fn of [...set]) fn({ type });
    },
    count(type) {
      const set = listeners.get(type);
      return set ? set.size : 0;
    },
  };
}

test('the first gesture unlocks automatically and the listeners are then removed', () => {
  const doc = fakeDoc();
  const ctx = new FakeCtx();
  const audio = createAudio({ contextFactory: () => ctx, doc, seed: 7 });
  assert.ok(doc.count('pointerdown') > 0, 'auto-unlock listener attached');
  assert.equal(audio.unlocked, false);
  doc.fire('pointerdown');
  assert.equal(audio.unlocked, true);
  assert.equal(doc.count('pointerdown'), 0, 'gesture listeners detach once running');
  assert.equal(doc.count('keydown'), 0);
  audio.dispose();
});

test('hiding the document suspends the context and returning resumes it', () => {
  const doc = fakeDoc();
  const ctx = new FakeCtx();
  const audio = createAudio({ contextFactory: () => ctx, doc, seed: 7 });
  audio.unlock();
  assert.equal(ctx.state, 'running');

  doc.hidden = true;
  doc.fire('visibilitychange');
  assert.equal(ctx.suspends, 1);
  assert.equal(ctx.state, 'suspended');
  assert.equal(audio.unlocked, false);

  doc.hidden = false;
  doc.fire('visibilitychange');
  assert.equal(ctx.state, 'running');
  assert.equal(audio.unlocked, true);
  audio.dispose();
  assert.equal(doc.count('visibilitychange'), 0, 'dispose detaches the visibility listener');
});

test('explicit suspend/resume work without a document', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  audio.suspend();
  assert.equal(ctx.state, 'suspended');
  audio.resume();
  assert.equal(ctx.state, 'running');
});

test('handle() before unlock is inert, and works right after', () => {
  const { ctx, audio } = makeAudio();
  audio.handle([{ type: 'bump', strength: 1 }], makeState());
  assert.equal(ctx.nodes.length, 1, 'only the destination exists before unlock');
  audio.unlock();
  audio.handle([{ type: 'bump', strength: 1 }], makeState());
  assert.ok(ctx.nodes.length > 5);
});

test('stats() returns a reused object with live counters', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const a = audio.stats();
  audio.handle([{ type: 'levelStart', level: 1 }], makeState());
  const b = audio.stats();
  assert.equal(a, b, 'stats() must not allocate');
  assert.ok(b.voices > 0);
  assert.equal(b.maxVoices, 24);
  assert.equal(b.state, 'running');
  assert.equal(typeof b.time, 'number');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// One sound per action (the unpause flam)
// ══════════════════════════════════════════════════════════════════════════════════════════════

/** Square oscillators started in the given op slice — one confirm figure is exactly two. */
function squareBlips(ctx, from) {
  const ids = new Set(
    ctx
      .opsSince(from)
      .filter((o) => o.node.kind === 'osc')
      .map((o) => o.node.id),
  );
  return ctx.nodes.filter((n) => ids.has(n.id) && n.type === 'square').length;
}

test('unpausing from the menu plays the confirm blip exactly once', () => {
  // The real path: menus.js -> main.js -> playUi('confirm'), and the same key press dispatches
  // `resume`, whose phase event arrives here a moment later.
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  const mark = ctx.ops.length;
  audio.playUi('confirm');
  audio.handle([{ type: 'phase', from: 'paused', to: 'playing' }], state);
  assert.equal(squareBlips(ctx, mark), 2, 'one confirm figure is two square oscillators, not four');
});

test('a uiConfirm event in the same batch as the phase change also blips once', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();

  const mark = ctx.ops.length;
  audio.handle([{ type: 'uiConfirm' }, { type: 'phase', from: 'paused', to: 'playing' }], state);
  assert.equal(squareBlips(ctx, mark), 2, 'uiConfirm before the phase event');

  // …and in the other order, because nothing guarantees the reducer's emission order.
  ctx.advance(AUDIO.UI_ECHO + 0.1);
  const mark2 = ctx.ops.length;
  audio.handle([{ type: 'phase', from: 'paused', to: 'playing' }, { type: 'uiConfirm' }], state);
  assert.equal(squareBlips(ctx, mark2), 2, 'phase event before uiConfirm');
});

test('a programmatic resume with no menu blip still gets its confirm', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const mark = ctx.ops.length;
  audio.handle([{ type: 'phase', from: 'paused', to: 'playing' }], makeState());
  assert.equal(squareBlips(ctx, mark), 2, 'a bare resume is still audible');
});

test('pausing from a menu does not double the back blip either', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  const mark = ctx.ops.length;
  audio.playUi('back');
  audio.handle([{ type: 'phase', from: 'playing', to: 'paused' }], state);
  assert.equal(squareBlips(ctx, mark), 1, 'the back blip is one square oscillator');

  // A pause the player did not press a menu key for (pointer-lock loss, lost focus) still speaks.
  ctx.advance(AUDIO.UI_ECHO + 0.1);
  const mark2 = ctx.ops.length;
  audio.handle([{ type: 'phase', from: 'playing', to: 'paused' }], state);
  assert.equal(squareBlips(ctx, mark2), 1);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Event coverage
// ══════════════════════════════════════════════════════════════════════════════════════════════

/**
 * The `GameEvent` type literals in the binding contract (`src/core/types.js`, mirrored in
 * ARCHITECTURE.md §3), read out of the file rather than copied into this one.
 *
 * WHY parsed and not listed: the assertion this replaces built a ten-element array and then pinned
 * it with `assert.equal(union.length, 10, 'the union has ten members')`. The union had grown to
 * seventeen. The one gate whose entire job was to stop a GameEvent going silently inaudible was
 * asserting its own staleness, and eight event types — the whole New Descent combat vocabulary
 * plus chalk, ember and unlock — shipped with no coverage at all. A list that has to be edited by
 * hand to keep working will not be.
 * @returns {string[]}
 */
function contractEventTypes() {
  const src = readFileSync(new URL('../core/types.js', import.meta.url), 'utf8');
  const end = src.indexOf('} GameEvent');
  assert.ok(end > 0, 'src/core/types.js declares a GameEvent typedef');
  const start = src.lastIndexOf('@typedef {', end);
  assert.ok(start > 0 && start < end, 'the GameEvent typedef has a beginning');
  const block = src.slice(start, end);
  const types = [...new Set([...block.matchAll(/type:'([A-Za-z]+)'/g)].map((m) => m[1]))];
  // A regex that silently matched nothing would make every assertion below vacuous — a green gate
  // that has never been red. This is a floor, not a pin: it does not need editing when a type is
  // added, and it fails loudly if the typedef is ever reformatted out from under it.
  assert.ok(types.length >= 10, `parsed the GameEvent union (${types.length} members)`);
  return types;
}

/**
 * The event types `src/ui/audio/events.js` actually has a `case` for, read out of the router.
 * @returns {string[]}
 */
function routedEventTypes() {
  const src = readFileSync(new URL('./audio/events.js', import.meta.url), 'utf8');
  const types = [...new Set([...src.matchAll(/^\s+case '([A-Za-z]+)':/gm)].map((m) => m[1]))];
  assert.ok(types.length >= 10, `parsed the router's switch (${types.length} cases)`);
  return types;
}

/**
 * One representative event per type. Asserted below to cover the contract and the router exactly,
 * so adding a type to either without adding a sample here fails rather than skipping silently.
 */
const EVENT_SAMPLES = {
  footstep: { type: 'footstep', foot: 0 },
  bump: { type: 'bump', strength: 0.7 },
  pickup: { type: 'pickup', kind: 'gem', x: 1, y: 1, value: 100 },
  levelStart: { type: 'levelStart', level: 3 },
  levelComplete: { type: 'levelComplete', level: 3, bonus: 900 },
  lowFuel: { type: 'lowFuel' },
  gameOver: { type: 'gameOver', score: 1200, newBest: false, cause: 'torch' },
  phase: { type: 'phase', from: 'playing', to: 'paused' },
  uiMove: { type: 'uiMove' },
  uiConfirm: { type: 'uiConfirm' },
  chalk: { type: 'chalk', ok: true, x: 1, y: 1 },
  ember: { type: 'ember', seconds: 8 },
  unlock: { type: 'unlock', id: 'chalk', rank: 1, boon: false },
  swing: { type: 'swing', hit: false },
  enemyHit: { type: 'enemyHit', kind: 'crawler', x: 2, y: 1, damage: 1, killed: false },
  playerHit: { type: 'playerHit', kind: 'wraith', damage: 1, x: 2, y: 1 },
  enemyWake: { type: 'enemyWake', kind: 'crawler', x: 3, y: 1 },
  enemyWind: { type: 'enemyWind', kind: 'wraith', x: 3, y: 1 },
  // The Deep wave (§4.13). `dig` is sampled as a REFUSAL on purpose: a dig that works is voiced by
  // the `wallBreak` that follows it, so `ok:true` is silent by design (pinned in audio-deep.test.mjs).
  wallHit: { type: 'wallHit', x: 2, y: 1 },
  wallBreak: { type: 'wallBreak', x: 2, y: 1, tx: 2, ty: 1, by: 'sword', secret: false },
  dig: { type: 'dig', ok: false, x: 2, y: 1 },
  torchStolen: { type: 'torchStolen', x: 2, y: 1 },
  torchBack: { type: 'torchBack', x: 2, y: 1 },
  predation: { type: 'predation', kind: 'crawler', x: 9, y: 1 },
};

/**
 * Cases the router voices that the contract does not declare — **empty, and it should stay that
 * way**. It held `enemyWind` while that event was emitted by `src/state/combat.js`, counted by
 * `tools/verify.mjs` and handled here but declared nowhere; the integrator added it to the
 * `GameEvent` union in `src/core/types.js` and to ARCHITECTURE.md §3, so the allowance is gone and
 * the real gate below now covers it. The mechanism stays because it is the escape hatch a builder
 * needs when they are not allowed to edit `src/core` — but an entry here is a debt, not a fix.
 */
const KNOWN_UNDECLARED = new Set();

test('every GameEvent type in the contract has a case in the router', () => {
  const contract = contractEventTypes();
  const routed = new Set(routedEventTypes());
  const silentTypes = contract.filter((t) => !routed.has(t));
  assert.deepEqual(
    silentTypes,
    [],
    `declared in src/core/types.js but not voiced by src/ui/audio/events.js: ${silentTypes.join(', ')}`,
  );

  const undeclared = [...routed].filter((t) => !contract.includes(t) && !KNOWN_UNDECLARED.has(t));
  assert.deepEqual(
    undeclared,
    [],
    `voiced by audio but not declared in the GameEvent contract: ${undeclared.join(', ')}`,
  );
});

test('every GameEvent type in the contract is audible', () => {
  const contract = contractEventTypes();
  const routed = routedEventTypes();
  const everyType = [...new Set([...contract, ...routed])].sort();
  // The sample table has to cover BOTH sides exactly: a type added to the contract or to the
  // router with no sample here would otherwise be counted as covered while never being played.
  assert.deepEqual(
    Object.keys(EVENT_SAMPLES).sort(),
    everyType,
    'EVENT_SAMPLES must name exactly the union of the contract and the router',
  );

  for (const type of everyType) {
    const { ctx, audio } = makeAudio();
    audio.unlock();
    const before = ctx.nodes.length;
    audio.handle([EVENT_SAMPLES[type]], makeState());
    assert.ok(
      ctx.nodes.length > before,
      `'${type}' scheduled nothing at all — it is inaudible in the shipped game`,
    );
    assert.equal(audio.stats().failures, 0, `'${type}' threw on its way to the speakers`);
    assert.equal(audio.stats().dropped, 0, `'${type}' could not get a voice on an empty pool`);
  }
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// The same gate, one level down: PAYLOAD FIELDS
// ══════════════════════════════════════════════════════════════════════════════════════════════
//
// The two gates above enumerate event *types*, and that is exactly how `gameOver.cause` stayed
// dropped for two review rounds: the router had a `case 'gameOver':`, the cue was audible, every
// type was covered — and a player eaten by a Gorger was told their torch had gone out, because the
// arm read `e.newBest` and never read `e.cause`. A type-level gate cannot see a missing field.
//
// So this one reads the FIELD list of every member of the `GameEvent` union out of
// `src/core/types.js` and requires each field to be either referenced in that event's `case` arm in
// `src/ui/audio/events.js` or named below in `FIELD_WAIVERS` with a reason. The waivers are the
// point: a field audio legitimately ignores is a decision worth writing down once, and writing the
// honest ones down is what makes the next dishonest one visible.

/**
 * Every member of the `GameEvent` union, as `{ type -> field names (excluding `type`) }`, parsed
 * out of the contract itself.
 * @returns {Record<string, string[]>}
 */
function contractEventFields() {
  const src = readFileSync(new URL('../core/types.js', import.meta.url), 'utf8');
  const end = src.indexOf('} GameEvent');
  assert.ok(end > 0, 'src/core/types.js declares a GameEvent typedef');
  const start = src.lastIndexOf('@typedef {', end);
  // Strip the JSDoc comment furniture so a member can wrap across lines.
  const block = src.slice(start, end).replace(/^\s*\*\s?/gm, ' ');
  /** @type {Record<string, string[]>} */
  const out = {};
  // No member of this union contains a nested object type, so `{…}` is unambiguous here; the
  // floors below fail loudly if that ever stops being true.
  for (const m of block.matchAll(/\{type:'([A-Za-z]+)'([^}]*)\}/g)) {
    const fields = m[2]
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => p.slice(0, p.indexOf(':')).trim())
      .filter(Boolean);
    out[m[1]] = fields;
  }
  // Floors, not pins: they do not need editing when a type or a field is added, and they fail
  // loudly if the typedef is reformatted out from under the regex (which would otherwise make
  // every assertion below vacuously true — a gate that has never been red).
  const total = Object.values(out).reduce((n, f) => n + f.length, 0);
  assert.ok(Object.keys(out).length >= 10, `parsed the GameEvent union (${Object.keys(out).length} members)`);
  assert.ok(total >= 30, `parsed the union's payload fields (${total} fields)`);
  return out;
}

/**
 * The body of each `case '<type>':` arm in the router, from the `case` label to the next one.
 * @returns {Record<string, string>}
 */
function routerCaseArms() {
  const src = readFileSync(new URL('./audio/events.js', import.meta.url), 'utf8');
  const marks = [...src.matchAll(/^\s+(?:case '([A-Za-z]+)'|default):/gm)];
  assert.ok(marks.length >= 10, `parsed the router's switch (${marks.length} labels)`);
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < marks.length; i++) {
    const name = marks[i][1];
    if (!name) continue; // `default:`
    const from = /** @type {number} */ (marks[i].index);
    const to = i + 1 < marks.length ? /** @type {number} */ (marks[i + 1].index) : src.length;
    out[name] = src.slice(from, to);
  }
  return out;
}

/**
 * Payload fields `src/ui/audio/events.js` deliberately does not read, and why. Every entry is a
 * design decision, not an oversight — and an entry that stops being true is a bug this gate cannot
 * catch, so they are kept short and specific.
 *
 * `gameOver.cause` was the eleventh, and is NOT here: it decides whether the cue is a torch going
 * out or a death (`cues.js` `playGameOver`).
 */
const FIELD_WAIVERS = {
  // Score and bonus are the menus' business: the end-of-run screens tally them, and a cue that
  // scaled with a number the player is about to read would be saying it twice. `newBest` is the
  // one score-derived fact that IS audible, and it is a boolean.
  'gameOver.score': 'the tally belongs to the game-over screen, not to a sting',
  'levelComplete.bonus': 'the fanfare is the same cadence whatever the bonus totals to',
  'levelComplete.level': 'the ambience is re-keyed by the levelStart that follows, not by this',
  'pickup.value': 'the gem ladder climbs with the COMBO, not with the gem, by design (§4.6)',
  // Durations and magnitudes whose cue is deliberately fixed-length.
  'ember.seconds': 'the rekindle is one gesture; its length is the flame catching, not the refill',
  'enemyHit.damage': 'the hit cue is keyed to kind and kill, and a 1-damage game has nothing to scale',
  'playerHit.damage': 'same: hurt is hurt — the HUD shows how much',
  // Bookkeeping the ear has no use for.
  'unlock.id': 'one Shrine chime for every purchase; the card on screen names which',
  'unlock.rank': 'rank II of a boon is the same transaction as rank I',
  'wallBreak.by': 'sword or pick, the wall comes down the same way; the swing/dig already sounded',
  'wallBreak.tx': 'the tile index; the cue is positioned from the world x/y in the same event',
  'wallBreak.ty': 'the tile index; the cue is positioned from the world x/y in the same event',
  // A refused dig, per ARCHITECTURE.md §4.13: `why` is assigned to the ON-SCREEN NOTICE ("so the
  // notice can say which"), and a four-way audio split on a refusal was never promised. The deny
  // is deliberately un-positioned too: it is the player's own tool failing in their own hands.
  'dig.why': 'ARCHITECTURE.md assigns `why` to the notice; audio plays one refusal (§4.13)',
  'dig.x': 'the refusal happens at the player, not out in the world',
  'dig.y': 'the refusal happens at the player, not out in the world',
  // The one event meant to be heard from far away is positioned and attenuated, but not voiced by
  // species: the whole point is that you cannot see what is eating what.
  'predation.kind': 'you are not supposed to know what it caught — distance and bearing only',
};

test('every payload field of every GameEvent is either voiced or explicitly waived', () => {
  const fields = contractEventFields();
  const arms = routerCaseArms();
  /** @type {string[]} */
  const unread = [];
  for (const [type, names] of Object.entries(fields)) {
    const arm = arms[type];
    assert.ok(arm, `'${type}' is declared in the contract but has no case arm (see the gate above)`);
    for (const name of names) {
      // `e.<field>` is how the router reads a payload; a destructuring arm would read `{ <field> }`.
      const read = new RegExp(`\\be\\.${name}\\b|\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*e\\b`).test(arm);
      if (!read && !Object.prototype.hasOwnProperty.call(FIELD_WAIVERS, `${type}.${name}`)) {
        unread.push(`${type}.${name}`);
      }
    }
  }
  assert.deepEqual(
    unread,
    [],
    `carried by the event and silently dropped by the router — voice it, or add it to ` +
      `FIELD_WAIVERS with a reason: ${unread.join(', ')}`,
  );
});

test('no waiver outlives the field it waives', () => {
  // The other half of the same gate. A waiver for a field that no longer exists (renamed, removed,
  // or now actually read) is a suppression armed for a field nobody transcribed — exactly the
  // "allow-list that matches nothing" failure. It must be deleted in the change that made it moot.
  const fields = contractEventFields();
  const arms = routerCaseArms();
  /** @type {string[]} */
  const stale = [];
  for (const key of Object.keys(FIELD_WAIVERS)) {
    const dot = key.indexOf('.');
    const type = key.slice(0, dot);
    const name = key.slice(dot + 1);
    if (!fields[type] || !fields[type].includes(name)) stale.push(`${key} (no such field)`);
    else if (arms[type] && new RegExp(`\\be\\.${name}\\b`).test(arms[type])) stale.push(`${key} (now read)`);
  }
  assert.deepEqual(stale, [], `stale FIELD_WAIVERS entries: ${stale.join(', ')}`);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Voice stealing policy
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('a short sound never evicts a longer one at the same priority', () => {
  const { audio } = makeAudio({ maxVoices: 4 });
  audio.unlock();
  const state = makeState();
  // Three long CUE voices (the oil whoosh) plus the bump's own first voice fill the pool.
  audio.handle([{ type: 'pickup', kind: 'oil', x: 1, y: 1, value: 12 }], state);
  const before = { stolen: audio.stats().stolen, dropped: audio.stats().dropped };
  // A bump is the same priority but much shorter: its second voice must be dropped, not granted
  // by chopping half a second off something still ringing.
  audio.handle([{ type: 'bump', strength: 1 }], state);
  const after = audio.stats();
  assert.equal(after.stolen, before.stolen, 'nothing was stolen for a shorter sound');
  assert.ok(after.dropped > before.dropped, 'the shorter sound was dropped instead');
});

test('torch crackles never steal a voice, they are dropped', () => {
  const { ctx, audio } = makeAudio({ maxVoices: 4 });
  audio.unlock();
  // Four bell voices (PRI.STING, 1.5 s+) fill the pool.
  audio.handle([{ type: 'levelStart', level: 1 }], makeState());
  assert.equal(audio.stats().voices, 4, 'the pool is full of stings');
  const state = makeState({ run: { ...makeState().run, fuel: 100 } });
  const before = audio.stats().dropped;
  for (let i = 0; i < 10; i++) {
    audio.update(state); // asks for crackles (PRI.AMBIENT) and plucks (PRI.MUSIC)
    ctx.advance(0.05);
  }
  const s = audio.stats();
  assert.equal(s.stolen, 0, 'ambience must never truncate a sting');
  assert.ok(s.dropped > before, 'the ambient requests were dropped instead');
});

test('a stolen voice is faded out over a few milliseconds, not cut dead', () => {
  const { ctx, audio } = makeAudio({ maxVoices: 4 });
  audio.unlock();
  const state = makeState();
  // Fill the pool with CUE voices, then let a STING (higher priority) take one.
  audio.handle([{ type: 'pickup', kind: 'oil', x: 1, y: 1, value: 12 }], state);
  audio.handle([{ type: 'bump', strength: 1 }], state);
  const mark = ctx.ops.length;
  const t0 = ctx.currentTime;
  audio.handle([{ type: 'levelStart', level: 1 }], state);
  assert.ok(audio.stats().stolen > 0, 'the sting actually stole');

  const fades = ctx.opsSince(mark).filter((o) => o.method === 'exp' && o.value === 1e-4);
  assert.ok(fades.length > 0, 'the stolen voice was ramped to silence');
  assert.ok(fades[0].time > t0 && fades[0].time <= t0 + 0.05, 'and the ramp is short');

  // Nothing was stopped at the current instant, which is what the hard cut used to do.
  const cut = ctx.nodes.filter((n) => n.stopped === t0 && n.started >= 0);
  assert.equal(cut.length, 0, 'no source was stopped with no fade at all');
});

test('the tails of stolen voices are disconnected by the reap, never left connected', () => {
  const { ctx, audio } = makeAudio({ maxVoices: 4 });
  audio.unlock();
  const state = makeState({ phase: 'title' });
  for (let i = 0; i < 12; i++) {
    audio.handle([{ type: 'bump', strength: 1 }], state);
  }
  assert.ok(audio.stats().stolen > 0);
  ctx.currentTime += 5;
  for (const n of ctx.nodes) n.onended = null; // the suspended-context case: no ended callbacks
  audio.update(state);
  assert.equal(audio.stats().voices, 0);
  // Every source that was given a stop time belonged to a voice (the always-on portal/torch/drone
  // generators never get one) and must have been disconnected with it.
  const live = ctx.nodes.filter(
    (n) => n instanceof FakeSource && n.started >= 0 && n.stopped < Infinity && n.disconnects === 0,
  );
  assert.equal(live.length, 0, `${live.length} stolen sources stayed connected`);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Tuning: the sustained lows, and depth
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('the portal fundamental is locked to the drone and the drone fifth is exactly 3:2', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const freqs = ctx.ops
    .filter((o) => o.param === 'frequency' && o.node.kind === 'osc')
    .map((o) => o.value);
  const root = AUDIO.MUSIC.droneHz;
  const has = (hz) => freqs.some((f) => Math.abs(f - hz) < 1e-6);
  assert.ok(has(root), 'the drone root');
  assert.ok(has(root * 1.5), 'a pure 3:2 fifth, not the equal-tempered 1.498307');
  assert.ok(!has(root * 1.4983), 'the equal-tempered fifth is gone');
  assert.ok(has(root * 2), 'the portal fundamental is an octave above the drone');
  // Nothing sustained sits a few Hz from the drone, which is what produced the low-end mud. The
  // one exception is the drone's own 0.4 % detuned twin, which is the slow shimmer it is made of.
  for (const f of freqs) {
    const gap = Math.abs(f - root);
    assert.ok(
      gap < root * 0.01 || gap > 12,
      `a sustained ${f} Hz throbs against the ${root} Hz drone`,
    );
  }
});

test('the ambience is keyed to the depth: different levels, different notes', () => {
  /** @returns {number[]} pluck fundamentals over `seconds` on the title screen */
  function plucks(level, seconds) {
    const { ctx, audio } = makeAudio({ seed: 99 });
    audio.unlock();
    const state = makeState({ phase: 'title', level });
    const mark = ctx.ops.length;
    const frames = Math.round(seconds / 0.05);
    for (let i = 0; i < frames; i++) {
      audio.update(state);
      ctx.advance(0.05);
    }
    return ctx
      .opsSince(mark)
      .filter((o) => o.param === 'frequency' && o.node.kind === 'osc' && o.method === 'set')
      .map((o) => o.value);
  }

  const l1 = plucks(1, 120);
  const l2 = plucks(2, 120);
  assert.ok(l1.length > 4 && l2.length > 4, 'both levels made music');
  assert.notDeepEqual(l1, l2, 'level 2 must not replay level 1 note for note');
  const ratio = Math.pow(2, -2 / 12); // MUSIC_KEYS[1]
  for (let i = 0; i < Math.min(l1.length, l2.length); i++) {
    assert.ok(
      Math.abs(l2[i] / l1[i] - ratio) < 1e-6,
      `pluck ${i} is not transposed by the level key (${l1[i]} -> ${l2[i]})`,
    );
  }

  // …and the deepest levels are denser, because they take three times as long to walk.
  const deep = plucks(AUDIO.MUSIC.depthSpan, 300);
  const shallow = plucks(1, 300);
  assert.ok(
    deep.length > shallow.length,
    `depth should thicken the line (${shallow.length} -> ${deep.length} notes in 300 s)`,
  );
});

test('the descent bell states the level key, so level 1 and level 15 differ', () => {
  /** @returns {number[]} bell fundamentals for one levelStart */
  function bell(level) {
    const { ctx, audio } = makeAudio();
    audio.unlock();
    const mark = ctx.ops.length;
    audio.handle([{ type: 'levelStart', level }], makeState({ level }));
    return ctx
      .opsSince(mark)
      .filter((o) => o.param === 'frequency' && o.node.kind === 'osc' && o.method === 'set')
      .map((o) => o.value);
  }
  const first = bell(1);
  const deep = bell(15);
  assert.ok(first.length >= 4 && deep.length >= 4);
  assert.notDeepEqual(first, deep, 'the same bell on the first and the deepest level');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Positional pickups and the record run
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('a pickup is panned toward where the item actually was', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  state.player.x = 5;
  state.player.y = 5;
  state.player.angle = 0; // facing +x (east)

  /** @returns {number} the pan written for a gem at (x, y) */
  function panFor(x, y) {
    const mark = ctx.ops.length;
    audio.handle([{ type: 'pickup', kind: 'gem', x, y, value: 100 }], state);
    ctx.advance(AUDIO.COMBO_WINDOW + 0.5); // let the combo lapse between measurements
    const ops = ctx.opsSince(mark).filter((o) => o.param === 'pan');
    assert.ok(ops.length > 0, 'a panner was inserted for an off-centre pickup');
    return ops[0].value;
  }

  assert.ok(panFor(5, 4) < -0.4, 'a gem to the north is on your left when facing east');
  assert.ok(panFor(5, 6) > 0.4, 'a gem to the south is on your right');

  // Dead ahead needs no panner at all — the cheap path stays cheap.
  const mark = ctx.ops.length;
  audio.handle([{ type: 'pickup', kind: 'gem', x: 9, y: 5, value: 100 }], state);
  assert.equal(
    ctx.opsSince(mark).filter((o) => o.param === 'pan').length,
    0,
    'a centred pickup allocates no panner',
  );
});

/**
 * Every frequency the given game-over event sets, split by what set it: oscillators (`tones`) and
 * biquad filters (`bands`). Enough to tell the snuff from the death without a speaker.
 * @param {{newBest?:boolean, cause?:string}} over
 */
function gameOverSpectrum(over) {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const mark = ctx.ops.length;
  audio.handle([{ type: 'gameOver', score: 5000, newBest: false, ...over }], makeState());
  const ops = ctx.opsSince(mark).filter((o) => o.param === 'frequency' && o.method === 'set');
  return {
    tones: ops.filter((o) => o.node.kind === 'osc').map((o) => o.value),
    bands: ops.filter((o) => o.node.kind === 'filter').map((o) => o.value),
    nodes: ctx.nodes.length,
  };
}

test('being eaten does not sound like your torch going out', () => {
  // The bug this pins: the router dropped `cause`, so the two endings were byte-identical — and the
  // shared cue LED with the snuff, a flame being pinched out. A slain player was told the wrong
  // thing about their own death. (menus.js already branched its heading on this field; audio was
  // the last consumer that did not.)
  const torch = gameOverSpectrum({ cause: 'torch' });
  const slain = gameOverSpectrum({ cause: 'slain' });

  // Both endings keep the same sagging body — this is still the same game ending.
  for (const [name, s] of [['torch', torch], ['slain', slain]]) {
    assert.ok(s.tones.some((f) => Math.abs(f - 330) < 1e-6), `${name}: the first sagging tone`);
    assert.ok(s.tones.some((f) => Math.abs(f - 392) < 1e-6), `${name}: the second sagging tone`);
    assert.ok(s.tones.some((f) => Math.abs(f - 165) < 1e-6), `${name}: the sinking sine`);
  }

  // It fires where it must: the torch ending, and only it, snuffs a flame out.
  assert.ok(torch.bands.some((f) => f >= 5000), `the torch snuff opens broadband (${torch.bands})`);
  assert.ok(
    !slain.bands.some((f) => f >= 5000),
    `a slain player must not hear their torch pinched out (${slain.bands})`,
  );
  // And it stays silent where it must: the body only lands when there was a body.
  assert.ok(slain.tones.some((f) => Math.abs(f - 62) < 1e-6), `the death carries the growl register (${slain.tones})`);
  assert.ok(!torch.tones.some((f) => Math.abs(f - 62) < 1e-6), 'a dry tank does not drop a body');
  assert.ok(slain.bands.some((f) => f > 500 && f < 1500), `the wet thud (${slain.bands})`);

  // Small speakers (the invariant in cues.js): 62 Hz is inaudible on a phone, so the death has to
  // carry an upper partial. 186 Hz is the 3rd of 62 — the same missing-fundamental trick the
  // heartbeat and the dread beat use.
  assert.ok(
    slain.tones.some((f) => Math.abs(f - 186) < 1e-6),
    `the death's low needs a 3rd harmonic a phone can play (${slain.tones})`,
  );
});

test('an unknown end cause falls back to the ending the game shipped with', () => {
  // Forward compatibility, the same shape as the router's `default:` arm: a cause this build has
  // never heard of must still sound like the game ending, not like nothing.
  const missing = gameOverSpectrum({});
  const future = gameOverSpectrum({ cause: 'devoured-by-the-floor' });
  for (const [name, s] of [['missing', missing], ['future', future]]) {
    assert.ok(s.bands.some((f) => f >= 5000), `${name}: falls back to the torch snuff`);
    assert.ok(s.tones.some((f) => Math.abs(f - 330) < 1e-6), `${name}: still an ending`);
  }
});

test('beating your own record sounds different from a bad run', () => {
  function gameOver(newBest) {
    const { ctx, audio } = makeAudio();
    audio.unlock();
    const mark = ctx.ops.length;
    audio.handle([{ type: 'gameOver', score: 5000, newBest }], makeState());
    return ctx
      .opsSince(mark)
      .filter((o) => o.param === 'frequency' && o.node.kind === 'osc' && o.method === 'set')
      .map((o) => o.value);
  }
  const plain = gameOver(false);
  const record = gameOver(true);
  assert.ok(record.length > plain.length, 'a record run adds the payoff chord');
  assert.ok(
    record.some((f) => Math.abs(f - 523.25) < 1e-6),
    'the rising triad is there',
  );
  assert.ok(
    !plain.some((f) => Math.abs(f - 523.25) < 1e-6),
    'a losing run must not get it',
  );
});

test('the mirrored balance constants are asserted against balance.js, not hand-copied', () => {
  // A mirror nothing compares is a comment. BOTH of these had drifted in the shipped tree:
  // FUEL.LOW_FRACTION was retuned 0.25 -> 0.35 while audio.js kept 0.25, so `derived.lowFuel` armed
  // the beat at 35 % of the tank while the urgency curve still measured against 25 % and sat pinned
  // at its slowest for the first third of the warning. The assertion this replaces
  // (`assert.equal(AUDIO.HEART.lowFraction, 0.25)`) pinned audio's own copy and could not see it —
  // it is the exact shape of gate CLAUDE.md warns about, green against a bug that was already there.
  assert.equal(
    AUDIO.HEART.lowFraction,
    FUEL.LOW_FRACTION,
    'the heartbeat urgency curve must be measured against the fraction the sim arms it at',
  );
  assert.equal(
    AUDIO.STEP_SPEED.max,
    PLAYER.WALK_SPEED,
    'a full stride is the loudest step: the top of the footstep gain ramp is the walk speed',
  );
});

test('the heartbeat urgency curve is measured against the mirrored low-fuel fraction', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  state.derived.lowFuel = true;
  // Exactly at the threshold the beat must be at its slowest; half the threshold is measurably
  // faster, which is the escalation the cue exists for.
  state.run.fuel = state.run.fuelMax * AUDIO.HEART.lowFraction;
  const atThreshold = countBeats(ctx, audio, state, 8);
  state.run.fuel = state.run.fuelMax * AUDIO.HEART.lowFraction * 0.5;
  const halfway = countBeats(ctx, audio, state, 8);
  assert.ok(atThreshold > 0, 'the beat starts at the threshold');
  assert.ok(halfway > atThreshold, `the curve escalates (${atThreshold} -> ${halfway})`);
});

test('the widest cues fit a voice: no node is ever dropped past MAX_NODES', async () => {
  // `own()` logs instead of silently leaking when a cue needs more nodes than a voice can hold.
  // Drive every cue with every optional node switched on (pan + send + partial) and assert the
  // guard never fired, so adding a node to a cue fails here rather than leaking in the browser.
  const { errors, clearErrors } = await import('../core/log.js');
  clearErrors();
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState({ derived: { exitDist: 2, nearExit: 1, lowFuel: true } });
  state.run.fuel = 5;
  const all = [
    { type: 'footstep', foot: 1 },
    { type: 'bump', strength: 1 },
    { type: 'pickup', kind: 'gem', x: 1.5, y: 0.5, value: 100 },
    { type: 'pickup', kind: 'oil', x: 1.5, y: 2.5, value: 12 },
    { type: 'lowFuel' },
    { type: 'levelStart', level: 7 },
    { type: 'levelComplete', level: 7, bonus: 900 },
    { type: 'gameOver', score: 9000, newBest: true },
    { type: 'phase', from: 'playing', to: 'paused' },
    { type: 'uiMove' },
    { type: 'uiConfirm' },
  ];
  for (let i = 0; i < 20; i++) {
    audio.handle(all, state);
    audio.update(state);
    ctx.advance(0.1);
  }
  const overflow = errors.filter((e) => JSON.stringify(e).includes('overflow'));
  assert.equal(overflow.length, 0, 'a cue asked for more nodes than MAX_NODES');
  assert.equal(audio.stats().failures, 0);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Round 3: key discipline, small speakers, the room, the phrase engine, lifecycle hardening
// ══════════════════════════════════════════════════════════════════════════════════════════════

/** Level key offsets in semitones, mirrored from audio.js MUSIC_KEYS (A, G, C, E). */
const KEY_SEMIS = [0, -2, 3, -5];
/** Minor pentatonic pitch classes over the tonic. */
const SCALE_PCS = new Set([0, 3, 5, 7, 10]);

/**
 * Pitch class of `f` relative to the level's tonic, or NaN when `f` is not on an equal-tempered
 * semitone of that key at all.
 * @param {number} f Hz
 * @param {number} level 1-based
 * @returns {number}
 */
function pitchClass(f, level) {
  const tonic = AUDIO.MUSIC.root * Math.pow(2, KEY_SEMIS[(level - 1) % 4] / 12);
  const semis = 12 * Math.log2(f / tonic);
  const r = Math.round(semis);
  if (Math.abs(semis - r) > 0.02) return NaN;
  return ((r % 12) + 12) % 12;
}

/** Oscillator frequencies set in an op slice. */
function oscFreqs(ctx, from) {
  return ctx
    .opsSince(from)
    .filter((o) => o.param === 'frequency' && o.node.kind === 'osc' && o.method === 'set')
    .map((o) => o.value);
}

test('the gem chime and its whole combo ladder stay inside the level key', () => {
  for (const level of [1, 2, 3, 4]) {
    const { ctx, audio } = makeAudio();
    audio.unlock();
    const state = makeState({ level, phase: 'title' });
    audio.update(state); // keys the engine to the level
    const mark = ctx.ops.length;
    // A nine-gem sweep: climbs the ladder to COMBO_MAX and holds there. Handled back to back (no
    // update() in between) so no music pluck lands in the measured slice.
    for (let i = 0; i < 9; i++) {
      audio.handle([{ type: 'pickup', kind: 'gem', x: 2.5, y: 1.5, value: 100 }], state);
      ctx.advance(0.15);
    }
    const freqs = oscFreqs(ctx, mark);
    assert.ok(freqs.length >= 27, `level ${level}: the sweep produced ${freqs.length} tones`);
    for (const f of freqs) {
      const pc = pitchClass(f, level);
      assert.ok(
        SCALE_PCS.has(pc),
        `level ${level}: gem tone ${f.toFixed(2)} Hz (pc ${pc}) is out of key`,
      );
    }
  }
});

test('the gem ladder climbs one scale step per combo, never a whole-tone ladder', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState({ level: 2, phase: 'title' });
  audio.update(state);
  const roots = [];
  for (let i = 0; i <= AUDIO.COMBO_MAX; i++) {
    const mark = ctx.ops.length;
    audio.handle([{ type: 'pickup', kind: 'gem', x: 2.5, y: 1.5, value: 100 }], state);
    roots.push(oscFreqs(ctx, mark)[0]);
    ctx.advance(0.2);
  }
  for (let i = 1; i < roots.length; i++) {
    const step = 12 * Math.log2(roots[i] / roots[i - 1]);
    assert.ok(step > 1.9 && step < 3.1, `rung ${i} moved ${step.toFixed(2)} semitones`);
  }
});

test('the record chord is transposed into the key the run ended in', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState({ level: 4, phase: 'gameOver' });
  audio.update(state);
  const mark = ctx.ops.length;
  audio.handle([{ type: 'gameOver', score: 5000, newBest: true }], state);
  const key = Math.pow(2, KEY_SEMIS[3] / 12);
  const freqs = oscFreqs(ctx, mark);
  for (const hz of [523.25, 659.25, 783.99]) {
    assert.ok(
      freqs.some((f) => Math.abs(f - hz * key) < 1e-6),
      `record triad note ${hz} is not transposed to the level-4 key`,
    );
  }
  assert.ok(!freqs.some((f) => Math.abs(f - 523.25) < 1e-6), 'the untransposed C major is gone');
});

/**
 * What a small speaker can reproduce: tones at or above `floorHz`, and band/high-passed noise
 * centred at or above it.
 * @returns {{tones:number[], bands:number[]}}
 */
function audibleOnSmallSpeakers(ctx, from, floorHz) {
  const ops = ctx.opsSince(from);
  const tones = ops
    .filter(
      (o) =>
        o.param === 'frequency' && o.node.kind === 'osc' && o.method === 'set' && o.value >= floorHz,
    )
    .map((o) => o.value);
  const bands = ops
    .filter(
      (o) =>
        o.param === 'frequency' &&
        o.node.kind === 'filter' &&
        o.method === 'set' &&
        o.value >= floorHz &&
        (o.node.type === 'bandpass' || o.node.type === 'highpass'),
    )
    .map((o) => o.value);
  return { tones, bands };
}

test('the heartbeat, bump and footstep all carry content a phone speaker can play', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();

  // Heartbeat, measured on the first update that arms it (no music/crackle in the way: we only
  // look at filters and tones the beat itself creates, but keep the phase honest).
  const state = makeState();
  state.derived.lowFuel = true;
  state.run.fuel = 20;
  audio.update(makeState({ phase: 'title', level: 1 }));
  ctx.advance(0.05);
  let mark = ctx.ops.length;
  audio.update(state);
  const beat = audibleOnSmallSpeakers(ctx, mark, 150);
  assert.ok(
    beat.tones.filter((f) => f >= 180 && f <= 210).length >= 2,
    `the lub and the dub each need a harmonic above 150 Hz (${beat.tones})`,
  );
  assert.ok(
    beat.bands.some((f) => f >= 600 && f <= 1300),
    'the lub needs a band-passed transient in the 0.6–1.3 kHz range',
  );

  ctx.advance(2);
  mark = ctx.ops.length;
  audio.handle([{ type: 'bump', strength: 0.6 }], makeState());
  const bump = audibleOnSmallSpeakers(ctx, mark, 150);
  assert.ok(bump.tones.length >= 1, 'the bump thud has an upper partial');
  assert.ok(bump.bands.some((f) => f >= 500), 'the bump has a stone slap above 500 Hz');

  ctx.advance(2);
  mark = ctx.ops.length;
  audio.handle([{ type: 'footstep', foot: 0 }], makeState());
  const step = audibleOnSmallSpeakers(ctx, mark, 150);
  assert.ok(step.tones.length >= 1 && step.bands.length >= 1, 'the step keeps grit and a harmonic');
});

test('each bus reverb is a convolver on a synthetic, decaying, decorrelated stereo IR', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const convs = ctx.of('convolver');
  assert.equal(convs.length, 2, 'one room per bus');
  assert.equal(ctx.of('delay').length, 0, 'the single-echo delay line is gone');
  const { sfxBus, musicBus } = graphOf(ctx);
  assert.ok(
    ctx.connections.some(([a, b]) => a === convs[0] && b === sfxBus),
    'the sfx room returns into the sfx bus',
  );
  assert.ok(
    ctx.connections.some(([a, b]) => a === convs[1] && b === musicBus),
    'the music room returns into the music bus',
  );

  for (const [i, conv] of convs.entries()) {
    const spec = i === 0 ? AUDIO.REVERB.sfx : AUDIO.REVERB.music;
    assert.equal(conv.normalize, false, 'the IR carries its own calibrated level');
    const buf = conv.buffer;
    assert.ok(buf && buf.numberOfChannels === 2, 'stereo IR');
    assert.ok(Math.abs(buf.duration - spec.seconds) < 0.01, 'a real tail, not a single echo');
    assert.ok(buf.duration >= 1);
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);
    const q = Math.floor(L.length / 4);
    let head = 0;
    let tail = 0;
    let energy = 0;
    let cross = 0;
    let nonFinite = 0;
    for (let n = 0; n < L.length; n++) {
      if (!Number.isFinite(L[n]) || !Number.isFinite(R[n])) nonFinite++;
      if (n < q) head += L[n] * L[n];
      if (n >= 3 * q) tail += L[n] * L[n];
      energy += L[n] * L[n];
      cross += L[n] * R[n];
    }
    assert.equal(nonFinite, 0);
    assert.ok(tail < head * 0.01, `the tail decays (${tail} vs ${head})`);
    assert.ok(
      Math.abs(energy - spec.energy) < 1e-3,
      `IR energy is calibrated to ${spec.energy} (${energy})`,
    );
    assert.ok(Math.abs(cross) < energy * 0.3, 'left and right are decorrelated, so the room is wide');
    const preSamples = Math.floor(buf.sampleRate * spec.pre);
    for (let n = 0; n < preSamples; n++) assert.equal(L[n], 0, 'silence before the pre-delay');
  }
});

test('the reverb IR is deterministic per seed', () => {
  const irOf = (seed) => {
    const { ctx, audio } = makeAudio({ seed });
    audio.unlock();
    return Array.from(ctx.of('convolver')[0].buffer.getChannelData(0).slice(0, 4000));
  };
  assert.deepEqual(irOf(42), irOf(42));
  assert.notDeepEqual(irOf(42), irOf(43));
});

test('a context without createConvolver still gets a (delay) tail and makes sound', () => {
  const ctx = new FakeCtx();
  // @ts-ignore — deliberately removing an optional factory method
  ctx.createConvolver = undefined;
  const audio = createAudio({ contextFactory: () => ctx, doc: null, seed: 5 });
  assert.equal(audio.unlock(), true);
  assert.equal(ctx.of('delay').length, 2, 'a fallback tail per bus');
  audio.handle([{ type: 'levelStart', level: 1 }], makeState());
  assert.ok(audio.stats().voices > 0);
});

/**
 * Play the title-screen ambience for `seconds` and return the *melody* in order: triangle plucks,
 * skipping cadence dyads (which start 90 ms after their note).
 * @returns {{t:number, f:number}[]}
 */
function melody(seconds, level = 1, seed = 1234) {
  const { ctx, audio } = makeAudio({ seed });
  audio.unlock();
  const state = makeState({ phase: 'title', level });
  const mark = ctx.nodes.length;
  const frames = Math.round(seconds / 0.05);
  for (let i = 0; i < frames; i++) {
    audio.update(state);
    ctx.advance(0.05);
  }
  const notes = ctx.nodes
    .slice(mark)
    .filter((n) => n.kind === 'osc' && n.type === 'triangle' && n.started >= 0)
    .map((n) => ({ t: n.started, f: n.frequency.value }))
    .sort((a, b) => a.t - b.t);
  /** @type {{t:number, f:number}[]} */
  const out = [];
  for (const n of notes) {
    if (out.length && n.t - out[out.length - 1].t < 0.3) continue; // the dyad under a cadence
    out.push(n);
  }
  return out;
}

/** Split a melody into phrases at the long rests. @returns {{t:number, f:number}[][]} */
function phrasesOf(notes) {
  const restGap = AUDIO.PHRASE.pulse * AUDIO.PHRASE.restMin;
  const out = [];
  let cur = [];
  for (let i = 0; i < notes.length; i++) {
    cur.push(notes[i]);
    if (i + 1 === notes.length || notes[i + 1].t - notes[i].t >= restGap - 1e-6) {
      out.push(cur);
      cur = [];
    }
  }
  return out;
}

test('the generative line moves mostly by step, on a pulse grid, in key', () => {
  const notes = melody(600);
  assert.ok(notes.length > 80, `ten minutes should hold plenty of notes (${notes.length})`);
  let steps = 0;
  for (let i = 1; i < notes.length; i++) {
    const semis = Math.abs(12 * Math.log2(notes[i].f / notes[i - 1].f));
    if (semis <= 5.01) steps++;
  }
  const moves = notes.length - 1;
  // A uniform draw from the old two-octave bag landed within a fourth well under half the time.
  assert.ok(steps / moves >= 0.7, `only ${steps}/${moves} intervals are steps`);
  for (const n of notes) assert.ok(SCALE_PCS.has(pitchClass(n.f, 1)), `${n.f} Hz is out of key`);
  const t0 = notes[0].t;
  for (const n of notes) {
    const beats = (n.t - t0) / AUDIO.PHRASE.pulse;
    assert.ok(Math.abs(beats - Math.round(beats)) < 1e-6, `onset ${n.t} is off the pulse grid`);
  }
});

test('phrases breathe and resolve: every phrase ends on the root or the fifth', () => {
  const phrases = phrasesOf(melody(600));
  assert.ok(phrases.length >= 10, `ten minutes should contain many phrases (${phrases.length})`);
  // The last phrase may be cut off by the end of the window.
  for (const p of phrases.slice(0, -1)) {
    const pc = pitchClass(p[p.length - 1].f, 1);
    assert.ok(pc === 0 || pc === 7, `a phrase ended on pitch class ${pc}, not the root or fifth`);
    assert.ok(p.length >= 2, 'a phrase is a motif, not a lone pluck');
  }
});

test('the motif recurs, varied, rather than every phrase being new or identical', () => {
  const phrases = phrasesOf(melody(600)).slice(0, -1);
  const keys = phrases.map((p) => p.map((n) => Math.round(12 * Math.log2(n.f / 110))).join(','));
  const distinct = new Set(keys).size;
  assert.ok(distinct < keys.length, `no phrase ever came back (${distinct}/${keys.length})`);
  assert.ok(distinct > 2, 'but the line is not one loop either');
});

test('an OS interruption re-arms the gesture listeners and a tap brings sound back', () => {
  const doc = fakeDoc();
  const ctx = new FakeCtx();
  const audio = createAudio({ contextFactory: () => ctx, doc, seed: 7 });
  doc.fire('pointerdown');
  assert.equal(audio.unlocked, true);
  assert.equal(doc.count('pointerdown'), 0);

  // iOS Safari after a phone call: 'interrupted', page still visible, and resume() refused.
  ctx.resume = () => {
    ctx.resumes++;
    return Promise.reject(new Error('not allowed without a gesture'));
  };
  const before = ctx.resumes;
  ctx.state = 'interrupted';
  assert.equal(typeof ctx.onstatechange, 'function', 'the engine listens for state changes');
  ctx.onstatechange();
  assert.equal(audio.unlocked, false);
  assert.ok(ctx.resumes > before, 'a resume was attempted straight away');
  assert.ok(doc.count('pointerdown') > 0, 'the next tap is listened for again');

  // The tap: now the platform allows it.
  ctx.resume = FakeCtx.prototype.resume;
  doc.fire('touchend');
  assert.equal(ctx.state, 'running');
  assert.equal(audio.unlocked, true);
  assert.equal(doc.count('touchend'), 0, 'and the listeners detach again once running');

  audio.dispose();
  assert.equal(ctx.onstatechange, null, 'teardown clears the state hook');
});

test('an explicit suspend() is not undone by the interruption recovery', () => {
  const doc = fakeDoc();
  const ctx = new FakeCtx();
  const audio = createAudio({ contextFactory: () => ctx, doc, seed: 7 });
  doc.fire('pointerdown');
  audio.suspend();
  ctx.onstatechange();
  assert.equal(ctx.state, 'suspended');
  assert.equal(doc.count('pointerdown'), 0, 'no listener re-armed for a deliberate suspend');
  audio.resume();
  assert.equal(ctx.state, 'running');
  audio.dispose();
});

test('isolated failures decay; only a burst switches audio off', () => {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const realGain = ctx.createGain;
  const state = makeState({ phase: 'title' });
  const failOnce = () => {
    ctx.createGain = () => {
      throw new Error('transient');
    };
    audio.handle([{ type: 'bump', strength: 1 }], state);
    ctx.createGain = realGain;
  };
  // Forty rare failures, one every three seconds: a long run with a flaky edge case.
  for (let i = 0; i < 40; i++) {
    failOnce();
    ctx.advance(3);
    audio.update(state);
  }
  assert.equal(audio.available, true, 'sporadic failures must not add up to silence');
  assert.equal(audio.stats().failures, 40, 'but every one is still counted');

  // A genuine burst still trips the breaker.
  for (let i = 0; i < AUDIO.FAIL.burst; i++) failOnce();
  assert.equal(audio.available, false, 'a failure storm switches audio off');
  assert.equal(audio.stats().state, 'failed');
});

test('rejected suspend/resume/close promises are always handled', async () => {
  const rejections = [];
  const onRejection = (r) => rejections.push(r);
  process.on('unhandledRejection', onRejection);
  try {
    const doc = fakeDoc();
    const ctx = new FakeCtx();
    const audio = createAudio({ contextFactory: () => ctx, doc, seed: 3 });
    doc.fire('pointerdown');
    ctx.suspend = () => Promise.reject(new Error('closed'));
    ctx.close = () => Promise.reject(new Error('closed'));
    ctx.resume = () => Promise.reject(new Error('no gesture'));
    audio.suspend();
    doc.hidden = true;
    doc.fire('visibilitychange');
    doc.hidden = false;
    ctx.state = 'suspended';
    doc.fire('visibilitychange');
    audio.resume();
    audio.dispose();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  assert.equal(rejections.length, 0, `unhandled rejections: ${rejections.join('; ')}`);
});

test('a steal storm keeps the retire ring bounded and reaps it completely', () => {
  const { ctx, audio } = makeAudio({ maxVoices: 4 });
  audio.unlock();
  const state = makeState({ phase: 'title', settings: { ...makeState().settings, music: 0 } });
  const stillConnected = () =>
    ctx.nodes.filter(
      (n) =>
        n instanceof FakeSource && n.started >= 0 && n.stopped < Infinity && n.disconnects === 0,
    ).length;
  for (let round = 0; round < 5; round++) {
    for (let i = 0; i < 50; i++) audio.handle([{ type: 'levelStart', level: 1 }], state);
    // Live voices plus one pool's worth of fading tails, two sources each at most.
    const connected = stillConnected();
    assert.ok(connected <= (4 + 4) * 2, `round ${round}: ${connected} sources still connected`);
    ctx.currentTime += 5;
    for (const n of ctx.nodes) n.onended = null;
    audio.update(state);
  }
  assert.equal(stillConnected(), 0);
  assert.ok(audio.stats().stolen > 100, 'the storm really did steal');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Round 4: the New Descent cue vocabulary (§4.11) and the §4.9 cues
//
// These eight cues shipped with no unit coverage at all, in a module nobody can check by ear. The
// gate that was supposed to catch that — "every GameEvent type in the contract is audible" — was
// frozen at a ten-member union and asserted its own staleness, so eight of eighteen event types
// went to production unheard and untested. Below: the distinctions the design actually promises,
// each one asserted against what the engine schedules.
// ══════════════════════════════════════════════════════════════════════════════════════════════

/**
 * One entry per node of `kind` whose frequency was set in an op slice, as `{type, f}` with `f` the
 * FIRST value written. Deduplicated by node: a swept filter or a gliding oscillator anchors its
 * frequency twice (once at construction, once at the start of the ramp), and counting ops instead
 * of nodes would report every sweeping cue at double length.
 */
function freqSpecs(ctx, from, kind) {
  /** @type {Map<any, {type:string, f:number}>} */
  const seen = new Map();
  for (const o of ctx.opsSince(from)) {
    if (o.param !== 'frequency' || o.node.kind !== kind || o.method !== 'set') continue;
    if (!seen.has(o.node)) seen.set(o.node, { type: o.node.type, f: o.value });
  }
  return [...seen.values()];
}

/** Every biquad built in an op slice, as `{type, f}` (its creation-time cutoff). */
function filterSpecs(ctx, from) {
  return freqSpecs(ctx, from, 'filter');
}

/** Oscillators built in an op slice, as `{type, f}`. */
function oscSpecs(ctx, from) {
  return freqSpecs(ctx, from, 'osc');
}

/** Play one event on a fresh engine and return what it scheduled. */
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
    filters: filterSpecs(ctx, mark),
    oscs: oscSpecs(ctx, mark),
  };
}

test('a crawler and a wraith are hit with audibly different materials', () => {
  // The mode's whole read is telling the two creatures apart, and the hit is the moment the player
  // learns which one they are fighting. A crawler is a dry shell that CRACKS (a hard, short,
  // high-Q band above 2.5 kHz); a wraith is cloth and cold air that gives with a low sigh (no
  // crack at all, and a pitched body the crawler does not have).
  const crawler = cueOf({ type: 'enemyHit', kind: 'crawler', x: 2, y: 1, damage: 1, killed: false });
  const wraith = cueOf({ type: 'enemyHit', kind: 'wraith', x: 2, y: 1, damage: 1, killed: false });

  const crack = crawler.filters.filter((f) => f.type === 'bandpass' && f.f > 2500);
  assert.equal(crack.length, 1, 'the crawler cracks: one hard high band');
  assert.equal(
    wraith.filters.filter((f) => f.type === 'bandpass').length,
    0,
    'a wraith has no crack in it at all',
  );
  assert.ok(
    wraith.filters.some((f) => f.type === 'lowpass' && f.f < 1200),
    'the wraith is a low, dull give',
  );
  assert.equal(crawler.oscs.length, 0, 'the crawler hit is pure noise — a shell, not a note');
  assert.ok(
    wraith.oscs.some((o) => o.f < 300),
    'the wraith hit carries a low pitched sigh',
  );
  // Whatever else changes, the two must never converge into one sound.
  assert.notDeepEqual(crawler.filters, wraith.filters, 'the two impacts must stay distinguishable');
});

test('a kill is audibly a death and not a fourth hit', () => {
  const hit = cueOf({ type: 'enemyHit', kind: 'crawler', x: 2, y: 1, damage: 1, killed: false });
  const kill = cueOf({ type: 'enemyHit', kind: 'crawler', x: 2, y: 1, damage: 1, killed: true });
  assert.ok(kill.nodes > hit.nodes, 'the kill adds a tail underneath the impact');
  assert.ok(
    kill.oscs.length > hit.oscs.length,
    'the kill adds the falling minor third the hit does not have',
  );
});

test('a pack of creatures waking is one sound, not six clicks', () => {
  // AUDIO.WAKE_GAP is the pack rate limit: six creatures noticing the player in the same frame
  // played six identical cues on top of each other, which is a click rather than six things.
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  const wake = (x) => ({ type: 'enemyWake', kind: 'crawler', x, y: 1 });

  const mark = ctx.ops.length;
  audio.handle([wake(3), wake(4), wake(5)], state);
  const inside = filterSpecs(ctx, mark).length;

  // Clear of the gap: the next one speaks for itself.
  ctx.advance(AUDIO.WAKE_GAP + 0.01);
  const mark2 = ctx.ops.length;
  audio.handle([wake(6)], state);
  const outside = filterSpecs(ctx, mark2).length;

  assert.ok(inside > 0, 'the first creature in a pack is heard');
  assert.equal(inside, outside, 'three wakes inside the gap cost exactly one cue');

  // And inside the gap a further one adds nothing at all.
  const mark3 = ctx.ops.length;
  audio.handle([wake(7)], state);
  assert.equal(filterSpecs(ctx, mark3).length, 0, 'a wake inside the gap is swallowed');
});

test('a crawler and a wraith telegraph differently', () => {
  // The telegraph is answerable by stepping back only if the player can tell what is winding up.
  const crawler = cueOf({ type: 'enemyWind', kind: 'crawler', x: 3, y: 1 });
  const wraith = cueOf({ type: 'enemyWind', kind: 'wraith', x: 3, y: 1 });
  assert.equal(crawler.oscs.length, 0, 'the crawler wind-up is dry ticks, no tone');
  assert.equal(
    crawler.filters.filter((f) => f.type === 'bandpass').length,
    4,
    'four accelerating ticks',
  );
  assert.ok(wraith.oscs.length > 0, 'the wraith wind-up is a single cold tone bending upward');
});

test('a chalk press that marked nothing is one dull tap, not the four-stroke scrape', () => {
  const ok = cueOf({ type: 'chalk', ok: true, x: 1, y: 1 });
  const deny = cueOf({ type: 'chalk', ok: false, x: 1, y: 1 });
  assert.equal(
    ok.filters.filter((f) => f.type === 'bandpass').length,
    4,
    'a mark is four strokes of the lettering',
  );
  assert.ok(
    ok.filters.some((f) => f.type === 'highpass'),
    'over a dry grit bed',
  );
  assert.deepEqual(
    deny.filters.map((f) => f.type),
    ['lowpass'],
    'a deny is a single dull tap on stone',
  );
  assert.equal(deny.oscs.length, 0, 'and it must never be mistaken for a pickup');
  assert.ok(deny.nodes < ok.nodes, 'the deny is the smaller of the two');
});

test('a boon rings a step higher and one note longer than a Shrine purchase', () => {
  const bought = cueOf({ type: 'unlock', id: 'chalk', rank: 1, boon: false });
  const boon = cueOf({ type: 'unlock', id: 'chalk', rank: 1, boon: true });
  const notes = (c) => c.oscs.filter((o) => o.type === 'sine').length;
  assert.ok(notes(bought) > 0, 'a purchase rings');
  assert.equal(
    notes(boon),
    notes(bought) + 2,
    'a boon is one note longer (each note carries a bell partial, so two oscillators)',
  );
  const topBought = Math.max(...bought.oscs.map((o) => o.f));
  const topBoon = Math.max(...boon.oscs.map((o) => o.f));
  assert.ok(topBoon > topBought, `a gift rings higher (${topBought} -> ${topBoon})`);
});

test('the swing, the player hit and the ember each schedule a cue of their own', () => {
  // Smoke coverage for the three remaining §4.9/§4.11 cues that had none: the shapes they promise
  // are asserted here so a refactor cannot quietly empty one of them.
  const swing = cueOf({ type: 'swing', hit: false });
  assert.equal(swing.oscs.length, 0, 'a swing is air, not a note — it fires several times a second');
  assert.equal(swing.filters.length, 1, 'one falling band');

  const hurt = cueOf({ type: 'playerHit', kind: 'wraith', damage: 1, x: 2, y: 1 });
  assert.equal(hurt.oscs.filter((o) => o.type === 'sawtooth').length, 2, 'a detuned minor second');
  assert.ok(
    hurt.filters.some((f) => f.type === 'lowpass' && f.f < 400),
    'over a hard low thud',
  );

  const ember = cueOf({ type: 'ember', seconds: 8 });
  assert.ok(ember.filters.length >= 6, 'a breath in, then the wick catching');
  assert.ok(ember.oscs.length > 0, 'and a warm rising fifth underneath');
});

test('one throwing cue costs exactly that cue, not the rest of the batch', () => {
  // handle() is a loop over INDEPENDENT items. With one try/catch around the whole loop, a single
  // bad event abandoned every later one: on the step where the last gem is taken and the level
  // completes, one fault cost the fanfare, the chime and the phase blip together.
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState();
  // A panned pickup is the first event; the panner it needs now throws.
  ctx.createStereoPanner = () => {
    throw new Error('no panner today');
  };
  const mark = ctx.ops.length;
  audio.handle(
    [
      { type: 'pickup', kind: 'gem', x: 9, y: 9, value: 100 },
      { type: 'uiConfirm' },
      { type: 'levelComplete', level: 3, bonus: 900 },
    ],
    state,
  );
  const oscs = oscSpecs(ctx, mark);
  assert.ok(
    oscs.some((o) => o.type === 'square'),
    'the UI blip after the faulty event still sounded',
  );
  assert.ok(
    oscs.some((o) => o.type === 'triangle'),
    'and so did the fanfare behind it',
  );
  assert.equal(audio.stats().failures, 1, 'exactly one failure was recorded, not one per event');
  assert.equal(audio.available, true, 'a single bad cue does not switch audio off');
});

test('stats().state says WHY audio stopped', () => {
  // 'absent', 'disposed' and 'failed' are three different situations that all used to print
  // 'failed', so no log that scrapes the field could tell a browser without WebAudio from a bug.
  const { audio } = makeAudio();
  assert.equal(audio.stats().state, 'absent', 'no context yet');
  audio.unlock();
  assert.equal(audio.stats().state, 'running');
  audio.dispose();
  assert.equal(audio.stats().state, 'disposed');

  const gone = createAudio({ contextFactory: () => null, doc: null });
  gone.unlock();
  assert.equal(gone.stats().state, 'absent', 'a platform with no WebAudio is absent, not failed');
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// No dead state in the composition root
// ══════════════════════════════════════════════════════════════════════════════════════════════

test('no dead locals survive in audio.js or its submodules', async (t) => {
  // WHY: the 2 760-line split left six closure variables behind in `audio.js` — `comboCount`,
  // `comboUntil`, `lastStepAt`, `lastWakeAt`, `lastMapAt`, `lastUiSoundAt` — each with a comment
  // describing behaviour the file no longer implements ("rate limit so a stuck footstep event
  // storm cannot machine-gun"), while the live copies sat in `cues.js` and `cues-combat.js`. A
  // reader auditing the footstep rate limit in the composition root found state that is never
  // read. Nothing could see them, because `src/ui/tsconfig.json` does not set `noUnusedLocals`.
  //
  // WHY not simply set the flag in that tsconfig: it is the whole module's config and
  // `src/ui/font.js` has an unused local of its own (`FACES`). Turning the flag on there would
  // make `npm run typecheck` go red for a file this builder does not own — a gate that goes red
  // for someone else's edit is a gate that gets ignored. So the flag is applied here, over the
  // same config, and only diagnostics in AUDIO files fail; the rest are printed as context.
  //
  // The owned list is read off the DISK (`audio.js` plus everything under `src/ui/audio/`), not
  // transcribed, so a new submodule is covered the day it lands.
  const ts = loadTypeScriptOrSkip(t);
  if (ts === null) return;

  const here = path.dirname(fileURLToPath(import.meta.url));
  const configPath = path.join(here, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(read.error, undefined, 'src/ui/tsconfig.json is readable');
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, here, undefined, configPath);
  const program = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    noUnusedLocals: true,
    noUnusedParameters: true,
  });

  /** `audio.js` and every shipped file under `audio/`, by absolute path, off the disk. */
  const owned = new Set([path.resolve(here, 'audio.js')]);
  for (const entry of readdirSync(path.join(here, 'audio'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) owned.add(path.resolve(here, 'audio', entry.name));
  }
  // A floor, never a pin: it does not need editing when a submodule is added, and it fails loudly
  // if the walk ever finds nothing — which would make every assertion below vacuously true.
  assert.ok(owned.size >= 8, `walked the audio module (${owned.size} files)`);
  // And the files actually have to be IN the program, or the compiler looked at none of them.
  const inProgram = [...owned].filter((f) => program.getSourceFile(f) !== undefined);
  assert.equal(inProgram.length, owned.size, 'every audio file is in the type-check program');

  /** @type {string[]} */
  const mine = [];
  /** @type {string[]} */
  const others = [];
  for (const d of ts.getPreEmitDiagnostics(program)) {
    // TS6133 "declared but its value is never read" / TS6196 "declared but never used" are the
    // only codes this gate is about; everything else is already covered by typecheck.test.mjs.
    if (d.code !== 6133 && d.code !== 6196 && d.code !== 6138) continue;
    const message = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if (d.file === undefined) continue;
    const at = d.start === undefined ? { line: 0, character: 0 } : d.file.getLineAndCharacterOfPosition(d.start);
    const line = `${d.file.fileName.split(/[\\/]src[\\/]/).pop()}(${at.line + 1}): TS${d.code}: ${message}`;
    if (owned.has(path.resolve(d.file.fileName))) mine.push(line);
    else others.push(line);
  }
  if (others.length > 0) t.diagnostic(`unused locals outside the audio module (not this builder's to fix):\n  ${others.join('\n  ')}`);
  assert.deepEqual(mine, [], `dead locals in the audio module:\n  ${mine.join('\n  ')}`);
});
