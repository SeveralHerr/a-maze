// @ts-check
/**
 * @file Allocation regression test for the overlay's per-frame path.
 *
 * The HUD and every menu screen re-render every frame. A critic measured 1.4–2.2 kB of garbage per
 * frame here — a `{font, size, color}` literal handed to every text call, and a colour memo that built
 * its key string on every lookup — and no test noticed. This one renders thousands of frames of every
 * HUD mode and every menu screen through the real code, with a fake `document` so the glyph atlases
 * and the map raster exist and every glyph blit runs, and measures **bytes allocated per frame** with
 * V8's sampling heap profiler, counting objects the young-generation collector has already freed.
 * (Heap growth alone cannot see garbage: it is gone by the time the heap is measured.)
 *
 * Measured after the fix (Node 24, this file): 0–113 B per frame across every HUD mode and menu
 * screen at 1280×720 and 390×844 — the odd boxed number where a fractional value crosses a call V8
 * does not inline. The budget below is comfortably above that and far below the option-literal
 * pattern it guards against; the last test proves the measurement can see that pattern (~970 B).
 * Run: `node src/ui/alloc.test.mjs`
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { drawableCanvas, installFakeDocument, playingState, UNLOCK_FIXTURE } from './layout-audit.test-util.mjs';

installFakeDocument();

const { createHud } = await import('./hud.js');
const { createMenus } = await import('./menus.js');
const { resetMapMode, setMapMode } = await import('./map.js');

/** Bytes a frame may allocate. The regression this guards against allocated 1 400–2 200. */
const BUDGET_BYTES_PER_FRAME = 256;

/** Frames sampled per case. */
const FRAMES = 3000;

/** Frames run first, so the profile measures optimised code rather than the interpreter. */
const WARM_FRAMES = 6000;

/**
 * Which shipped files the last `bytesPerFrame()` actually charged, relative to `src/`. A budget
 * assertion says how much was attributed; this says WHERE FROM, which is the other half of
 * trusting it: the attribution regex used to descend exactly one directory, so a measurement of
 * `src/ui/audio/` code would have reported a blameless 0 B while the frame allocated freely.
 * @type {Set<string>}
 */
const lastAttributed = new Set();

/** @type {any} */
let session = null;
try {
  const inspector = await import('node:inspector/promises');
  session = new inspector.Session();
  session.connect();
  await session.post('HeapProfiler.enable');
} catch {
  session = null;
}

/**
 * Bytes allocated per frame by `frame`, from a sampling heap profile that includes objects already
 * collected by the minor and major GCs.
 * @param {() => void} frame
 * @param {number} [frames] samples to take (default `FRAMES`)
 * @param {number} [warm] frames to run first (default `WARM_FRAMES`)
 * @returns {Promise<number>}
 */
async function bytesPerFrame(frame, frames = FRAMES, warm = WARM_FRAMES) {
  for (let i = 0; i < warm; i++) frame();
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 32,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  for (let i = 0; i < frames; i++) frame();
  const { profile } = await session.post('HeapProfiler.stopSampling');
  let total = 0;
  lastAttributed.clear();
  /**
   * Only allocations made **by the frame** count: samples in a `src/ui` or `src/core` frame (this
   * file's frame closures included — V8 may inline overlay code into them), and in a builtin (no
   * URL — `Math.max`, a boxed number) called directly from one. That leaves out the profiler's
   * plumbing: stopping the sampler serialises the profile while sampling is still on, a per-case
   * constant that would otherwise be charged to the frames.
   * @param {any} node
   * @param {boolean} parentIsUi
   */
  const walk = (node, parentIsUi) => {
    const url = String(node.callFrame.url);
    // `.+` rather than `[^/]+`: the old pattern descended exactly one directory, so every file in
    // `src/ui/audio/` — eleven of the audio module's twelve — was invisible to it. Adding audio to
    // this harness with that regex in place would have produced a green result that measured
    // nothing at all, which is worse than no gate. A `.test-util.mjs` file is excluded on purpose:
    // the fakes' own bookkeeping (a FakeCtx recording every AudioParam op, a fake canvas) is test
    // scaffolding, not shipped code, and charging it to the frame measures the harness.
    const isUi =
      /\/src\/(ui|core)\/.+\.m?js$/.test(url) &&
      !/\.test-util\.m?js$/.test(url) &&
      node.callFrame.functionName !== 'bytesPerFrame';
    const inUi = isUi || (parentIsUi && url === '');
    if (inUi) {
      if (isUi) lastAttributed.add(url.replace(/^.*\/src\//, 'src/'));
      total += node.selfSize;
      if (process.env.ALLOC_TRACE && node.selfSize > 0) {
        const where = `${node.callFrame.functionName} ${url.split('/').pop()}:${node.callFrame.lineNumber + 1}`;
        console.log(`    ${(node.selfSize / frames).toFixed(1)} B/frame  ${where}`);
      }
    }
    for (const child of node.children) walk(child, isUi);
  };
  walk(profile.head, false);
  return total / frames;
}

const skip = session === null ? 'node:inspector is unavailable' : false;

test('the HUD stays inside the per-frame allocation budget in every map mode, locked or not', { skip }, async () => {
  for (const [w, h, dpr] of [[1280, 720, 1], [390, 844, 3]]) {
    // One HUD per page, as in the game: the mode changes through the settings, not by building a
    // new HUD (a dozen instances sharing one module is a different optimisation profile from the
    // one the shipped page runs).
    resetMapMode();
    const hud = createHud(drawableCanvas(w, h));
    hud.resize(w, h, dpr);
    const state = playingState();
    // A low tank, so the alarm pulse, the flicker and the LOW chip animate every frame too.
    state.run.fuel = 20;
    for (const mode of /** @type {const} */ (['off', 'corner', 'full'])) {
      setMapMode(mode);
      state.settings.mapMode = mode;
      state.settings.minimap = mode !== 'off';
      const bytes = await bytesPerFrame(() => {
        state.time += 1 / 60;
        hud.render(state, null, 0);
      });
      assert.equal(hud.mapMode(state.settings), mode);
      assert.ok(
        bytes <= BUDGET_BYTES_PER_FRAME,
        `hud ${mode} ${w}x${h}: ${bytes.toFixed(1)} B allocated per frame (budget ${BUDGET_BYTES_PER_FRAME})`,
      );
    }

    // The hidden map scroll (§4.8), on the same HUD — see the note above about one instance.
    for (const mode of /** @type {const} */ (['corner', 'full'])) {
      setMapMode(mode);
      state.settings.mapMode = mode;
      state.settings.minimap = true;

      // Locked, with the "no map" notice kept up by pressing the map key about once a second —
      // far more often than a player would, so fade-ins are a fifth of the measured frames.
      state.run.mapFound = false;
      let frame = 0;
      const locked = await bytesPerFrame(() => {
        state.time += 1 / 60;
        if ((frame++ & 63) === 0) hud.notice('NO MAP - FIND THE SCROLL');
        hud.render(state, null, 0);
      });
      assert.ok(hud.mapLocked(state));
      assert.ok(
        locked <= BUDGET_BYTES_PER_FRAME,
        `hud locked ${mode} ${w}x${h}: ${locked.toFixed(1)} B allocated per frame (budget ${BUDGET_BYTES_PER_FRAME})`,
      );

      // A pathological case: the scroll "found" again every ~1 s — the gothic banner raised and
      // fading in, the map's one-off catch-up scan and the lock/unlock layout switch, over and
      // over. (It happens once per level in the real game.)
      frame = 0;
      const found = await bytesPerFrame(() => {
        state.time += 1 / 60;
        state.run.mapFound = (frame++ & 63) >= 32;
        hud.render(state, null, 0);
      });
      assert.ok(
        found <= BUDGET_BYTES_PER_FRAME,
        `hud map-found ${mode} ${w}x${h}: ${found.toFixed(1)} B allocated per frame (budget ${BUDGET_BYTES_PER_FRAME})`,
      );
    }
    state.run.mapFound = true;
  }
});

test('every menu screen stays inside the per-frame allocation budget', { skip }, async () => {
  const cases = [
    ['title', 'title', []],
    ['title', 'options', ['down', 'down', 'confirm']],
    ['title', 'controls', ['back', 'down', 'confirm']],
    ['title', 'credits', ['back', 'down', 'confirm']],
    ['paused', 'pause', []],
    ['paused', 'confirm', ['up', 'confirm']],
    ['loading', 'loading', []],
    ['levelComplete', 'complete', ['confirm']],
    ['gameOver', 'gameover', []],
  ];
  for (const [w, h, dpr] of [[1280, 720, 1], [390, 844, 3]]) {
    const menus = createMenus(drawableCanvas(w, h), {});
    menus.resize(w, h, dpr);
    const state = playingState('title');
    for (const [phase, screen, keys] of cases) {
      state.phase = phase;
      state.time += 1;
      menus.render(state);
      for (const key of /** @type {string[]} */ (keys)) {
        menus.handleInput(/** @type {any} */ ({ pressed: new Set([key]) }), state);
        menus.render(state);
      }
      // Past the entry fade and, on level complete, the finished tally's last roll.
      for (let i = 0; i < 240; i++) {
        state.time += 1 / 60;
        menus.render(state);
      }
      assert.equal(menus.screen(), screen);
      const bytes = await bytesPerFrame(() => {
        state.time += 1 / 60;
        menus.render(state);
      });
      assert.ok(
        bytes <= BUDGET_BYTES_PER_FRAME,
        `menus ${screen} ${w}x${h}: ${bytes.toFixed(1)} B allocated per frame (budget ${BUDGET_BYTES_PER_FRAME})`,
      );
    }
  }
});

test('the Shrine and the Boon stay inside the budget too (the busiest screens there are)', { skip }, async () => {
  // Both lay out a catalogue every frame — wrapped prose, fitted columns, pips — which is exactly
  // the kind of screen a per-frame `wrapText` or a fresh options literal hides in.
  for (const [w, h, dpr] of [[1280, 720, 1], [390, 844, 3]]) {
    for (const screen of ['shrine', 'boon']) {
      const menus = createMenus(drawableCanvas(w, h), { unlocks: UNLOCK_FIXTURE });
      menus.resize(w, h, dpr);
      // The Shrine is reached from game over now, not the title (§4.11): `down, confirm` lands on
      // it there just as it used to on the title (Try Again, Shrine, Title).
      const state = /** @type {any} */ (playingState(screen === 'boon' ? 'levelComplete' : 'gameOver'));
      state.progress = { purse: 140, ranks: { reservoir: 2, chalk: 1 }, boonLevel: 0 };
      state.offer =
        screen === 'boon'
          ? { open: true, level: 15, ids: ['whisper', 'appraiser', 'ember'] }
          : { open: false, level: 0, ids: [] };
      menus.render(state);
      if (screen === 'shrine') {
        menus.handleInput(/** @type {any} */ ({ pressed: new Set(['down']) }), state);
        menus.handleInput(/** @type {any} */ ({ pressed: new Set(['confirm']) }), state);
      } else {
        menus.handleInput(/** @type {any} */ ({ pressed: new Set(['confirm']) }), state); // skip the tally
      }
      // Past the entry fade, the tally and (for the boon) the hold before the cards open themselves.
      for (let i = 0; i < 60 * 6; i++) {
        state.time += 1 / 60;
        menus.render(state);
      }
      assert.equal(menus.screen(), screen, `${w}x${h}: reached ${screen}`);
      const bytes = await bytesPerFrame(() => {
        state.time += 1 / 60;
        menus.render(state);
      });
      assert.ok(
        bytes <= BUDGET_BYTES_PER_FRAME,
        `menus ${screen} ${w}x${h}: ${bytes.toFixed(1)} B allocated per frame (budget ${BUDGET_BYTES_PER_FRAME})`,
      );
    }
  }
});

test('the budget is meaningful: a frame that builds an options literal per text call exceeds it', { skip }, async () => {
  // The negative control. Twenty `{font, size, color, align}` objects a frame — the pattern the
  // overlay used to have — must fail the same measurement the real frames pass.
  // The objects have to be made *inside* overlay code to be measured the way the old pattern was:
  // `measureText` returns a fresh `{width, height, lines}` per call, so twenty kept results a frame
  // stand in for twenty options literals.
  const { measureText } = await import('./font.js');
  /** @type {any[]} */
  const kept = [null, null, null, null];
  const bytes = await bytesPerFrame(() => {
    for (let i = 0; i < 20; i++) kept[i & 3] = measureText('4,820', { font: 'hud', size: 1 + (i % 3) });
  });
  assert.ok(kept[0] !== null);
  assert.ok(bytes > BUDGET_BYTES_PER_FRAME, `the control allocated ${bytes.toFixed(1)} B per frame`);
});

// ══════════════════════════════════════════════════════════════════════════════════════════════
// Audio (§4.6): the per-frame `update()`
// ══════════════════════════════════════════════════════════════════════════════════════════════
//
// `src/ui/audio.js` advertises, in its own invariant list, that `update()` "allocates nothing
// unless it actually schedules a new sound". Nothing read that claim, and it is not true: a silent
// playing frame allocates ~36–38 B and an idle `update(null)` ~34–36 B, essentially all of it
// HeapNumbers boxed when a double is written into a closure-context slot (`lastUpdateT`, `duck`,
// `phaseMusic`, `pluckNext`, `crackleNext`). That is small — 2.2 kB/s, well inside the overlay's
// own 256 B budget — so the defect was never the number. It was an absolute claim with no gate,
// sitting on the one file in the module whose cost is paid sixty times a second.
//
// Measured here across ten runs (Node 24): silent playing 36.2–38.8 B/frame, idle 33.8–37.1, and
// the negative control — the same frame plus ONE small record — 134.4–136.7. The budget below is
// ~1.7x the worst real frame and ~0.47x the control, so it fires where it must (a per-frame object
// added to `update()`) and stays silent where it must (the profiler's own run-to-run jitter, which
// is under 2 B).
//
// A frame that DOES schedule a sound is a different promise and is deliberately not gated here: it
// measures 152–168 B/frame, and "a pluck costs a few objects" is what the invariant already says.

/** Bytes an audio frame that schedules nothing may allocate. Worst measured: 38.8. */
const AUDIO_BUDGET_BYTES_PER_FRAME = 64;

/**
 * Samples / warm-up for the audio cases, both much larger than the overlay's.
 *
 * WHY: at the overlay's 3 000/6 000 an audio frame measured 115–120 B, and at 40 000/25 000 the
 * SAME frame measures 36–38. The difference is not the code — it is that a per-case constant (the
 * profiler's own start-up, and the frames V8 runs before it settles on an optimised `update`)
 * divides by 3 000 instead of by 40 000. An audio frame is ~40 B where an overlay frame is ~100;
 * amortising a fixed cost over a cheap frame is exactly where a small sample lies to you. These
 * counts are where the number stops moving: ten runs gave 36.2–38.8 silent and 33.8–37.1 idle.
 * (The overlay's own cases keep their counts: their numbers are stable there and they are not
 * this builder's to re-tune.)
 */
const AUDIO_FRAMES = 40000;
const AUDIO_WARM_FRAMES = 25000;

const { makeAudio, makeState } = await import('./audio-fake.test-util.mjs');

/**
 * An unlocked engine on a fake context, plus a playing state.
 * The clock is advanced by writing `currentTime` rather than through the fake's `advance()`: what
 * is being measured is the module's own per-frame arithmetic, and `advance()` would add the
 * fake's `onended` bookkeeping to every frame.
 * @param {number} volume
 */
function audioFrameFixture(volume) {
  const { ctx, audio } = makeAudio();
  audio.unlock();
  const state = makeState({ phase: 'playing' });
  state.settings.volume = volume;
  return { ctx, audio, state };
}

test('the audio measurement can actually see src/ui/audio/* (the regex used to stop one level up)', { skip }, async () => {
  // Before any budget is believed, prove the attribution reaches the files the budget is about.
  // `bytesPerFrame`'s old pattern was `/\/src\/(ui|core)\/[^/]+\.m?js$/` — exactly one directory
  // deep — so all eleven `src/ui/audio/*.js` files were invisible to it and an audio case bolted
  // on as it stood would have measured nothing and reported a blameless 0 B.
  //
  // A frame that schedules a real cue allocates unmistakably inside the submodules (`synth.js`
  // builds the voice, `webaudio.js` makes the nodes, `voices.js` books them), so this control is
  // not sampling-dependent the way a 0.05 B/frame trickle would be.
  const { ctx, audio, state } = audioFrameFixture(1);
  const bytes = await bytesPerFrame(() => {
    ctx.currentTime += 1 / 60;
    audio.update(state);
    audio.handle([{ type: 'bump', strength: 0.6 }], state);
  });
  const submodules = [...lastAttributed].filter((f) => f.startsWith('src/ui/audio/'));
  assert.ok(bytes > 0, 'a frame that schedules a cue allocates something');
  assert.ok(
    submodules.length >= 3,
    `the profile must charge src/ui/audio/* files, not just audio.js (saw: ${[...lastAttributed].join(', ')})`,
  );
});

test('the audio engine stays inside its per-frame allocation budget', { skip }, async (t) => {
  // A silent playing frame: the mixer smoothing, the portal bearing, the torch bed, the heartbeat
  // window, the dread layer and the music scheduler all run — they just do not schedule anything.
  // This is the frame the "allocates nothing" claim is about, and the one that runs in a muted
  // tab for a whole descent.
  {
    const { ctx, audio, state } = audioFrameFixture(0);
    const bytes = await bytesPerFrame(() => {
      ctx.currentTime += 1 / 60;
      audio.update(state);
    }, AUDIO_FRAMES, AUDIO_WARM_FRAMES);
    // Even a silent frame runs through the submodules (the music scheduler, the voice reap), so
    // the budget above is not a measurement of `audio.js` alone. The control test above is what
    // proves the attribution reaches them at all.
    assert.ok(
      lastAttributed.has('src/ui/audio.js'),
      `the frame's own allocations must be charged to audio.js (saw: ${[...lastAttributed].join(', ')})`,
    );
    assert.ok(
      bytes <= AUDIO_BUDGET_BYTES_PER_FRAME,
      `audio silent frame: ${bytes.toFixed(1)} B allocated per frame (budget ${AUDIO_BUDGET_BYTES_PER_FRAME})`,
    );
    assert.equal(audio.stats().failures, 0, 'the measured frames did not throw');
    t.diagnostic(`audio silent frame: ${bytes.toFixed(1)} B/frame (budget ${AUDIO_BUDGET_BYTES_PER_FRAME})`);
  }

  // `update(null)` — the title screen before a run exists, and the defensive path main.js takes
  // when there is no state yet. It must be at least as cheap as a playing frame.
  {
    const { audio } = audioFrameFixture(0);
    const bytes = await bytesPerFrame(() => audio.update(null), AUDIO_FRAMES, AUDIO_WARM_FRAMES);
    assert.ok(
      bytes <= AUDIO_BUDGET_BYTES_PER_FRAME,
      `audio idle frame: ${bytes.toFixed(1)} B allocated per frame (budget ${AUDIO_BUDGET_BYTES_PER_FRAME})`,
    );
    t.diagnostic(`audio idle frame:   ${bytes.toFixed(1)} B/frame (budget ${AUDIO_BUDGET_BYTES_PER_FRAME})`);
  }
});

test('the audio budget is meaningful: one small record per frame exceeds it', { skip }, async (t) => {
  // The negative control, the same shape as the overlay's above: a frame that is otherwise inside
  // the budget, plus ONE object literal, must fail the same measurement the real frames pass.
  //
  // It has to be retained to be measured. A literal assigned to a variable nothing ever reads is
  // scalar-replaced by V8's escape analysis and costs zero — the first two attempts at this
  // control read 33.5 B/frame, i.e. LESS than the bare frame, which would have shipped a control
  // that proves nothing. The ring is read back below, so the objects genuinely exist.
  const { ctx, audio, state } = audioFrameFixture(0);
  /** @type {any[]} */
  const ring = [null, null, null, null];
  let i = 0;
  const bytes = await bytesPerFrame(
    () => {
      ctx.currentTime += 1 / 60;
      audio.update(state);
      ring[i++ & 3] = { x: state.player.x, y: state.player.y, angle: state.player.angle };
    },
    AUDIO_FRAMES,
    AUDIO_WARM_FRAMES,
  );
  assert.ok(ring[0] !== null && typeof ring[0].angle === 'number', 'the control really built the records');
  assert.ok(
    bytes > AUDIO_BUDGET_BYTES_PER_FRAME,
    `the control allocated ${bytes.toFixed(1)} B per frame — the budget no longer catches one object`,
  );
  t.diagnostic(`audio control:      ${bytes.toFixed(1)} B/frame (budget ${AUDIO_BUDGET_BYTES_PER_FRAME})`);
});
