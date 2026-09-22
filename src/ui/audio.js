// @ts-check
/**
 * A-MAZE — audio (ARCHITECTURE.md §4.6).
 *
 * Every sound in the game is **synthesised at runtime** with WebAudio; there is not a single audio
 * file in the repository.
 *
 * ## Where things live
 *
 * This file is the **composition root**: it owns the `AudioContext` lifecycle, the mixer levels and
 * the per-frame `update()` that drives the continuous layers, and it wires the pieces below
 * together. It used to be all of them at once — 2 760 lines against the project's own 500-line
 * gate — which is why a cue's node budget could only be defended by a runtime log line instead of
 * by the shape of the code.
 *
 * | file | what it owns |
 * |------|--------------|
 * | `audio/constants.js` | every tuning number and note table (`AUDIO`, `PRI`, the note material) |
 * | `audio/webaudio.js`  | the platform adapter: param scheduling, the node kit, listener helpers |
 * | `audio/voices.js`    | the fixed voice pool: acquire, steal-by-fade, retire, reap |
 * | `audio/synth.js`     | the two primitives every cue is built from (`tone`, `noiseBurst`) |
 * | `audio/rooms.js`     | the generated impulse responses, the tanh limiter curve, the noise buffer |
 * | `audio/graph.js`     | the fixed mixer graph and the three always-on generators |
 * | `audio/music.js`     | the level key, the depth ramp and the generative phrase engine |
 * | `audio/cues.js`      | the cue vocabulary (§4.6, §4.8, §4.9) |
 * | `audio/cues-combat.js` | the New Descent cue vocabulary (§4.11) |
 * | `audio/cues-deep.js`   | the Deep wave cue vocabulary (§4.13), incl. the dread heartbeat |
 * | `audio/dread.js`       | the dread: the continuous layer riding `derived.dread` (§4.13) |
 * | `audio/events.js`    | the `GameEvent` → cue switch |
 *
 * `AUDIO` is re-exported from here, so the published surface of §4.6 (`import { createAudio, AUDIO }
 * from './audio.js'`) is unchanged by the split.
 *
 * ## The graph
 *
 * The module owns one `AudioContext` and one fixed mixer graph:
 *
 * ```
 *   one-shot voices ─┬─► sfxBus ──────────────────────► master ─► compressor ─► limiter ─► destination
 *   portal hum ──────┤     ▲
 *   torch flame ─────┘     └── [convolver: 1.3 s synthetic stone-room IR] ◄─ sfxSend ◄─ voice sends
 *   music plucks ────┬─► musicBus ────────────────────►
 *   dungeon drone ───┘     ▲
 *                          └── [convolver: 2.2 s darker hall IR] ◄─ musicSend ◄─ pluck sends
 * ```
 *
 * WHY a convolver with a *generated* impulse response: a single feedback delay line is an echo
 * (discrete repeats every 120 ms read as flutter on a bell), not a room. Real diffusion needs either
 * a bank of combs and allpasses or an IR; the IR is built once at unlock from the seeded RNG
 * (early reflections + exponentially decaying stereo noise that darkens as it decays), so there is
 * still not a single audio file in the repository.
 *
 * WHY a compressor and a limiter in front of the destination: a level-complete fanfare landing on
 * top of a portal hum, a heartbeat and four footsteps sums past 0 dBFS (measured: 1.32 on a
 * 60-event burst) and clips audibly on laptop speakers. The compressor rides the level so cues can
 * stay lively; the tanh limiter behind it makes a sample above 1.0 arithmetically impossible.
 *
 * WHY buses: `setVolume(volume, music)` must move music independently of SFX, and the phase of the
 * game ducks music (paused, game over) without touching cue levels.
 *
 * ## Invariants
 * - **Never throws.** Every public method has a guard; a missing/blocked `AudioContext` degrades
 *   the whole object to a silent no-op that still satisfies the interface.
 * - **Lazy.** No `AudioContext` is constructed until `unlock()` is called from a user gesture.
 *   Constructing one earlier makes Chrome print an autoplay warning — console noise we refuse.
 * - **Bounded.** At most `maxVoices` one-shot voices exist at once (default 24). Voices are a
 *   pre-allocated pool; a new sound that cannot find a free slot steals the voice that is closest
 *   to finishing, and only from a lower priority — or from an equal one that would have finished
 *   first. A stolen voice is faded over ~8 ms (`AUDIO.STEAL_FADE`) rather than cut, so stealing
 *   cannot click.
 * - **Leak-free.** Every voice disconnects all of its nodes on `ended`, and a per-frame reap
 *   releases any voice whose scheduled end time has passed (belt and braces: `onended` does not
 *   fire while a context is suspended) and disposes the short-lived tails of stolen voices.
 * - **One sound per action.** Several paths can answer the same input (the menus blip *and* the
 *   resulting phase change), so the phase handler defers to a menu blip it can see (`uiAnswered`).
 * - **Allocation-bounded per frame.** `update()` touches only numbers and pre-allocated objects.
 *   It builds no objects, arrays, strings or closures; what it does cost is **~36 B/frame of
 *   boxed doubles** (36.2–38.8 measured over ten runs; an idle `update(null)` 33.8–37.1), the
 *   HeapNumbers V8 allocates when a double is written into a closure-context slot — `lastUpdateT`,
 *   `duck`, `phaseMusic`, `pluckNext`, `crackleNext`. That is 2.2 kB/s, inside the overlay's own
 *   256 B/frame budget, and it is **gated** at 64 B/frame in `src/ui/alloc.test.mjs` with a
 *   negative control at ~135 B, so one object literal added to this path fails the build. (This
 *   invariant read "allocates nothing" for two waves and nothing measured it; an absolute claim
 *   with no gate is decoration, and this one was false.) Scheduling a sound costs more by design —
 *   a frame that plays a pluck or a heartbeat measures 152–168 B — which is the few-times-a-second
 *   case the budget deliberately does not cover. Voice stealing reuses a fixed ring of retiring
 *   slots, and the phrase engine plays from pre-allocated typed arrays.
 * - **Audible on small speakers.** Phone speakers roll off below ~250 Hz and laptops below ~150 Hz,
 *   so every body cue (heartbeat, bump, footstep) pairs its low thump with a transient or harmonic
 *   above 200 Hz. A gameplay warning that only exists at 40–68 Hz does not exist on a phone.
 * - **In key.** Every pitched cue that sounds over the ambience (gem ladder, bell, fanfare, record
 *   chord) is derived from the current level key, so nothing rubs against the drone.
 *
 * ## Units
 * - All times are **seconds on the `AudioContext` clock** (`ctx.currentTime`), never wall clock.
 * - Frequencies are Hz, gains are linear amplitude (pre-master), `tc` values are `setTargetAtTime`
 *   time constants in seconds (~3·tc to reach the target).
 *
 * Allowed imports per §2: `src/core` only.
 */

import { clamp, clamp01, lerp } from '../core/math.js';
import { createRng, randomSeed } from '../core/rng.js';
import { createLogger } from '../core/log.js';

import { AUDIO, PRI } from './audio/constants.js';
import {
  addListener,
  callSafe,
  createNodeKit,
  defaultContextFactory,
  numberOr,
  pTarget,
  removeListener,
  resolveDoc,
} from './audio/webaudio.js';
import { createCues } from './audio/cues.js';
import { createDreadLayer } from './audio/dread.js';
import { createEventRouter } from './audio/events.js';
import { createGraph } from './audio/graph.js';
import { createMusic } from './audio/music.js';
import { createSynth } from './audio/synth.js';
import { createVoicePool } from './audio/voices.js';

// `AUDIO` is re-exported so no consumer's import changes: `import { createAudio, AUDIO } from
// './audio.js'` is the published surface of ARCHITECTURE.md §4.6 and this split is internal.
export { AUDIO };

/** @typedef {import('../core/types.js').GameEvent} GameEvent */
/** @typedef {import('../core/types.js').GameState} GameState */
/** @typedef {import('../core/types.js').Phase} Phase */
/** @typedef {import('../core/types.js').Rng} Rng */

/** @typedef {import('./audio/webaudio.js').AnyNode} AnyNode */
/** @typedef {import('./audio/webaudio.js').AnyCtx} AnyCtx */
/** @typedef {import('./audio/webaudio.js').NodeKit} NodeKit */

/**
 * @typedef {Object} AudioOptions
 * @property {() => AnyCtx|null} [contextFactory]  builds the AudioContext; return null when
 *   unavailable. Default: `new (AudioContext||webkitAudioContext)({latencyHint:'interactive'})`.
 * @property {Document|{addEventListener:Function,removeEventListener:Function,hidden?:boolean}|null} [doc]
 *   document used for the hidden/visible + first-gesture listeners. Default: global `document`
 *   when present; pass `null` to disable both.
 * @property {number} [volume]      master volume 0..1 (default 0.8, matches Settings.volume)
 * @property {number} [music]       music volume 0..1 (default 0.55, matches Settings.music)
 * @property {number} [maxVoices]   concurrent one-shot voices, clamped 4..64 (default 24)
 * @property {number} [seed]        RNG seed for the noise buffer and generative music
 * @property {boolean} [autoUnlock] attach one-shot gesture listeners that call `unlock()`
 *   themselves (default true when a document is available)
 */

/**
 * @typedef {Object} AudioStats
 * @property {number} voices     live one-shot voices
 * @property {number} maxVoices  pool capacity
 * @property {number} stolen     voices stolen since boot (a tuning signal: steady growth = cap too low)
 * @property {number} dropped    sounds dropped because no voice could be stolen
 * @property {number} time       `ctx.currentTime` in seconds (0 before unlock)
 * @property {number} failures   internal errors swallowed since boot
 * @property {number} dread      the dread growl's gain as last written (§4.13): 0 with no Gorger
 *   near, in Classic Descent, outside `playing` and while muted; `AUDIO.DREAD.gain` at dread 1
 * @property {string} state      `'absent'` (no WebAudio on this platform, or no context yet) |
 *   `'suspended'` | `'running'` | `'closed'` | `'disposed'` (torn down by `dispose()`) |
 *   `'failed'` (the error budget burned). The last three all mean "no sound from here on", but a
 *   log that cannot tell them apart reads a browser limitation as a bug in this module.
 */

/**
 * @typedef {Object} Audio
 * @property {() => boolean} unlock                 idempotent; true once the context is running
 * @property {(events: ReadonlyArray<GameEvent>|null|undefined, state: GameState|null|undefined) => void} handle
 * @property {(state: GameState|null|undefined) => void} update
 * @property {(volume: number, music?: number) => void} setVolume
 * @property {(kind: 'move'|'confirm'|'back') => void} playUi
 * @property {() => void} suspend
 * @property {() => void} resume
 * @property {() => void} dispose
 * @property {() => AudioStats} stats                REUSED object — copy fields you keep
 * @property {boolean} unlocked                      (getter) context exists and is not suspended
 * @property {boolean} available                     (getter) audio can still make sound
 */

const log = createLogger('audio');

/**
 * Create the game's audio engine.
 *
 * The returned object is always valid: with no WebAudio (Node, locked-down browser, blocked
 * context) every method is a silent no-op and `available` is false.
 *
 * @param {AudioOptions} [options]
 * @returns {Audio}
 */
export function createAudio(options) {
  const opts = options && typeof options === 'object' ? options : {};

  const factory =
    typeof opts.contextFactory === 'function' ? opts.contextFactory : defaultContextFactory;
  const doc = resolveDoc(opts.doc);
  const maxVoices = Math.round(clamp(numberOr(opts.maxVoices, 24), 4, 64));
  const seed = Number.isFinite(opts.seed) ? /** @type {number} */ (opts.seed) >>> 0 : randomSeed();
  const autoUnlock = opts.autoUnlock !== false;

  /** @type {Rng} */
  const rng = createRng(seed);

  /**
   * The level key and the generative line. Built here, not at unlock: `setDepth` can be reached
   * from `update()` before the first gesture, and the key it picks is applied to the graph the
   * moment the graph exists (see `applyKey`).
   */
  const musicEngine = createMusic(rng);

  // ── Mixer state (mirrored in plain numbers so nothing needs to read back from WebAudio) ─────
  let volume = clamp01(numberOr(opts.volume, 0.8));
  let music = clamp01(numberOr(opts.music, 0.55));
  /** Music level factor from the game phase (0..1), smoothed into the bus. */
  let phaseMusic = 1;
  /** Extra music duck (0..1, 1 = no duck) that recovers over a second after a big sting. */
  let duck = 1;
  /** Last values actually written to the buses — lets update() skip redundant scheduling. */
  let lastMaster = -1;
  let lastMusic = -1;
  /**
   * The `Settings` values `update()` last adopted. WHY: the settings are the source of truth, but
   * only when they *change* — otherwise a direct `setVolume()` (a mute hotkey that has not been
   * written back to settings yet) would be undone by the very next frame.
   */
  let seenVolumeSetting = NaN;
  let seenMusicSetting = NaN;
  /** True once `setVolume()` was called explicitly — the very first observation then defers to it. */
  let volumeTouched = false;

  // ── Context & graph ─────────────────────────────────────────────────────────────────────────
  /** @type {AnyCtx|null} */
  let ctx = null;
  /**
   * The four node constructors, bound to `ctx` at unlock. Null until then — and every path that
   * builds a node is already behind `live()`, which is false until the graph exists.
   * @type {NodeKit|null}
   */
  let nodes = null;
  /**
   * The fixed mixer graph and the always-on generators. Null until unlock; `live()` is false until
   * `graph.build()` has returned.
   * @type {import('./audio/graph.js').Graph|null}
   */
  let graph = null;

  /** True once the graph exists. */
  let built = false;
  /** True when audio is permanently off (no WebAudio, disposed, or too many internal errors). */
  let dead = false;
  /**
   * WHY audio stopped, reported verbatim by `stats().state`. Three very different situations used
   * to come out as `'failed'` — a platform with no WebAudio at all, an engine the page disposed on
   * `pagehide`, and an engine that actually burned its error budget — so no log that scrapes the
   * field could tell a browser limitation from a bug in this module.
   * @type {''|'absent'|'disposed'|'failed'}
   */
  let deadReason = '';
  /** Suspended because the document is hidden (distinct from "not yet unlocked"). */
  let hiddenSuspended = false;
  /** Suspended by an explicit `suspend()` call — the OS-interruption recovery must not undo it. */
  let userSuspended = false;
  /** Lifetime count of swallowed errors (telemetry only). */
  let failures = 0;
  /** Errors in the current burst window, and when that window opened (see `fail`). */
  let burstFailures = 0;
  let burstStart = NaN;
  let disposed = false;

  // ── Continuous-cue state ────────────────────────────────────────────────────────────────────
  let portalTarget = -1; // last written portal amount, -1 = never written
  let portalPanAt = 0; //  last written portal pan, -1..1
  let torchTarget = -1; // last written fire-bed amount
  let droneAt = -1; //    last written drone level
  let heartNext = 0; //  next heartbeat time on the ctx clock (0 = disarmed)
  let pluckNext = 0; //  next music pluck time on the ctx clock
  let crackleNext = 0; // next torch crackle time on the ctx clock
  let lastUpdateT = -1; // ctx time of the previous update(), -1 = never
  // NOTE: the per-cue memory that used to sit here too — the gem combo ladder and the footstep,
  // map-scroll, wake and UI-blip rate limits — moved with the cues it belongs to (`cues.js`,
  // `cues-combat.js`) in the 2 760-line split, and the copies left behind were never read again.
  // They were deleted once `tsc --noUnusedLocals` could name them, and the gate in
  // `audio.test.mjs` ("no dead locals…") is what stops them growing back: a reader auditing the
  // footstep rate limit in the composition root must not find a second, stale answer here.

  /**
   * The voice pool. Built here rather than at unlock so its arrays exist before the context does:
   * the first cue after the first gesture must not allocate.
   */
  const pool = createVoicePool({ maxVoices, now });
  /**
   * The two synthesis primitives, bound to the pool and the node kit. Null until unlock, and every
   * path that reaches them is already behind `live()`.
   * @type {import('./audio/synth.js').Synth|null}
   */
  let synth = null;
  /**
   * The cue vocabulary, bound to the SFX bus. Null until unlock, for the same reason.
   * @type {ReturnType<typeof createCues>|null}
   */
  let cues = null;
  /**
   * The dread (§4.13): the continuous layer riding `derived.dread`. Built with the cues it
   * schedules its heartbeat through; its growl nodes belong to the graph.
   * @type {import('./audio/dread.js').DreadLayer|null}
   */
  let dreadLayer = null;
  /**
   * The event router. Built with the cues, for the same reason.
   * @type {ReturnType<typeof createEventRouter>|null}
   */
  let router = null;

  /** Reused stats object — §4.1 house style: never allocate for telemetry. */
  const statsOut = {
    voices: 0,
    maxVoices,
    stolen: 0,
    dropped: 0,
    time: 0,
    failures: 0,
    dread: 0,
    state: 'absent',
  };

  // ── Listeners ───────────────────────────────────────────────────────────────────────────────
  const onVisibility = () => {
    try {
      if (!ctx || dead) return;
      if (isHidden()) {
        hiddenSuspended = true;
        callSafe(ctx, 'suspend');
      } else if (hiddenSuspended) {
        hiddenSuspended = false;
        resumeContext();
      }
    } catch (err) {
      fail(err);
    }
  };
  const onGesture = () => {
    unlock();
  };
  let gestureAttached = false;

  /**
   * The context changed state on its own. WHY: iOS Safari moves a running context to
   * 'interrupted' on a phone call or Siri, and any platform can suspend it on an audio-device
   * change — while the page stays visible. The gesture listeners are long gone by then, so without
   * this the game would stay silent until a reload. Re-arm them (a resume usually needs a fresh
   * gesture) and try a resume straight away in case the platform allows it.
   */
  const onStateChange = () => {
    try {
      if (!ctx || dead) return;
      if (isRunning()) {
        detachGestures();
        return;
      }
      if (ctx.state === 'closed' || isHidden() || hiddenSuspended || userSuspended) return;
      attachGestures();
      resumeContext();
    } catch (err) {
      fail(err);
    }
  };

  if (doc) addListener(doc, 'visibilitychange', onVisibility);
  attachGestures();

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Error handling
  // ════════════════════════════════════════════════════════════════════════════════════════════

  /**
   * Swallow an internal error. Recorded once in the core ring buffer (the logger collapses
   * repeats), and after a *burst* of failures — `AUDIO.FAIL.burst` within `AUDIO.FAIL.window`
   * seconds — audio switches itself off for good rather than limping along. WHY a window and not
   * a lifetime total: a handful of rare transient failures over a 30-level run must not add up to
   * a silent game; only something failing every frame should.
   * @param {unknown} err
   */
  function fail(err) {
    failures++;
    log.error('audio error', err);
    const t = failClock();
    if (!(Math.abs(t - burstStart) <= AUDIO.FAIL.window)) {
      burstStart = t;
      burstFailures = 0;
    }
    burstFailures++;
    if (burstFailures >= AUDIO.FAIL.burst && !dead) {
      dead = true;
      deadReason = 'failed';
      teardown();
    }
  }

  /**
   * Seconds for the failure window: the audio clock when there is one (deterministic in tests),
   * wall clock otherwise.
   * @returns {number}
   */
  function failClock() {
    const t = ctx ? ctx.currentTime : NaN;
    if (typeof t === 'number' && Number.isFinite(t)) return t;
    const perf = /** @type {any} */ (globalThis).performance;
    return (perf && typeof perf.now === 'function' ? perf.now() : Date.now()) / 1000;
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // WebAudio helpers — every one tolerates a partial implementation
  // ════════════════════════════════════════════════════════════════════════════════════════════

  /** @returns {number} the earliest safe scheduling time */
  function now() {
    const t = ctx ? ctx.currentTime : 0;
    return (typeof t === 'number' && Number.isFinite(t) ? t : 0) + AUDIO.LEAD;
  }

  /**
   * Key the ambience to a depth: transpose the sustained layers, tighten the pluck gaps and darken
   * the drone's filter. Called from the `levelStart` event and from `update()` (whichever notices
   * the new level first); a repeat call for the same level does nothing.
   *
   * Everything glides over `TC.key` rather than jumping, so the key change lands under the descent
   * bell as "the dungeon shifting" instead of as an edit.
   * @param {number} level 1-based
   */
  function setDepth(level) {
    if (musicEngine.setDepth(level)) applyKey();
  }

  /**
   * Glide the graph's sustained layers into the current key.
   *
   * Also called from the tail of `graph.build()`, which is what makes the key **idempotent with
   * respect to graph construction**: `setDepth` used to commit the depth and only then check
   * whether the graph existed, so a call that landed before the first gesture built it latched
   * that level forever — the drone and portal hum would stay in the level-1 key for the rest of the
   * run while the bell, the plucks and the gem ladder transposed around them, a silent and
   * permanent breach of the module's "In key" invariant. Applying the key wherever the graph
   * appears removes the ordering dependency instead of documenting it.
   */
  function applyKey() {
    if (dead || !graph || musicEngine.depthLevel() === 0) return;
    graph.applyKey(musicEngine.key(), musicEngine.depth01(), now());
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Mixing
  // ════════════════════════════════════════════════════════════════════════════════════════════

  /**
   * Push the volume sliders, phase factor and duck into the buses.
   * Writes only when a value actually moved, so calling it every frame schedules nothing.
   * @param {number} t ctx time
   * @param {number} tc smoothing time constant, seconds
   */
  function applyMix(t, tc) {
    const m = curve(volume);
    if (Math.abs(m - lastMaster) > 0.0015) {
      pTarget(graph.master.gain, m, t, tc);
      lastMaster = m;
    }
    const mus = curve(music) * phaseMusic * duck;
    if (Math.abs(mus - lastMusic) > 0.0015) {
      pTarget(graph.musicBus.gain, mus, t, tc);
      lastMusic = mus;
    }
  }

  /**
   * Pull the music bus down under a sting (the fanfare, the game-over snuff). `update()` recovers
   * it over ~1.1 s on the audio clock, so a 144 Hz display does not bring the music back twice as
   * fast as a 60 Hz one.
   * @param {number} v 0..1, 1 = no duck
   */
  function setDuck(v) {
    duck = v;
  }

  /** Perceptual slider curve: linear gain sliders feel dead in their upper half. */
  function curve(v) {
    return Math.pow(clamp01(v), AUDIO.VOLUME_EXP);
  }

  /** True when a cue would be inaudible anyway — skip the nodes entirely. */
  function silent() {
    return volume <= 0.0005;
  }

  /** @returns {boolean} the engine can schedule sound right now */
  function live() {
    return built && !dead && ctx !== null;
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Bus binding
  //
  // The cue vocabulary in `audio/cues.js` is written against two bus-bound primitives. They live
  // here rather than there because the graph references are this file's to own, and because
  // resolving `graph.sfxBus` at CALL time (not at construction) is what lets the cues be built
  // before the graph is.
  // ════════════════════════════════════════════════════════════════════════════════════════════

  /**
   * `synth.tone()` on the SFX bus.
   * @param {string} type @param {number} f0 @param {number} f1 @param {number} t
   * @param {number} attack @param {number} dur @param {number} amp @param {number} pri
   * @param {number} [send] 0..1 reverb send @param {number} [partial] @param {number} [partialAmp]
   * @param {number} [pan] -1..1
   * @returns {boolean}
   */
  function sfx(
    type,
    f0,
    f1,
    t,
    attack,
    dur,
    amp,
    pri,
    send = 0,
    partial = 0,
    partialAmp = 0.3,
    pan = 0,
  ) {
    const to = send > 0 ? graph.sfxSend : null;
    return synth.tone(type, f0, f1, t, attack, dur, amp, graph.sfxBus, to, send, pri, partial, partialAmp, pan);
  }

  /**
   * `synth.noiseBurst()` on the SFX bus.
   * @param {string} filterType @param {number} f0 @param {number} f1 @param {number} q
   * @param {number} t @param {number} attack @param {number} dur @param {number} amp
   * @param {number} pri @param {number} [send] 0..1 reverb send @param {number} [pan] -1..1
   * @returns {boolean}
   */
  function sfxNoise(filterType, f0, f1, q, t, attack, dur, amp, pri, send = 0, pan = 0) {
    const to = send > 0 ? graph.sfxSend : null;
    return synth.noiseBurst(filterType, f0, f1, q, t, attack, dur, amp, graph.sfxBus, to, send, pri, pan);
  }

  // ── Heartbeat ───────────────────────────────────────────────────────────────────────────────

  /** @param {number} t time of the first beat; ignored when the heartbeat is already running */
  function armHeartbeat(t) {
    if (heartNext === 0) heartNext = t;
  }

  function disarmHeartbeat() {
    heartNext = 0;
  }

  /**
   * One pluck with a long reverb send. The last note of a phrase is longer and gains a consonant
   * dyad beneath it (two scale steps down: a fourth under the root, a third under the fifth), so
   * the cadence *lands*.
   * @param {number} t
   * @param {number} degree pentatonic degree (see `degreeHz`)
   * @param {boolean} cadence
   */
  function schedulePluck(t, degree, cadence) {
    const f = musicEngine.degreeHz(degree);
    const dur = cadence ? rng.range(2.4, 3) : rng.range(1.5, 2.2);
    const amp = cadence ? 0.09 : 0.08;
    synth.tone('triangle', f, f, t, 0.012, dur, amp, graph.musicBus, graph.musicSend, 0.75, PRI.MUSIC, 2, 0.14);
    if (cadence) {
      const f2 = musicEngine.degreeHz(degree - 2);
      synth.tone('triangle', f2, f2, t + 0.09, 0.02, dur * 0.8, 0.045, graph.musicBus, graph.musicSend, 0.75, PRI.MUSIC);
    }
  }

  /**
   * How loud the ambience should be in each phase. Music is atmosphere, not a soundtrack: it sits
   * back during play (the torch, steps and portal carry the tension) and comes forward on menus.
   * @param {Phase|''} phase
   * @returns {number} 0..1
   */
  function phaseMusicLevel(phase) {
    switch (phase) {
      case 'title':
        return 1;
      case 'loading':
        return 0.75;
      case 'playing':
        return 0.62;
      case 'paused':
        return 0.42;
      case 'levelComplete':
        return 0.7;
      case 'gameOver':
        return 0.3;
      default:
        return 0.6;
    }
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Public surface
  // ════════════════════════════════════════════════════════════════════════════════════════════

  /**
   * Create (first call) and resume the AudioContext. Safe to call on every gesture.
   * @returns {boolean} true when the context exists and is not suspended
   */
  function unlock() {
    if (dead || disposed) return false;
    try {
      if (ctx === null) {
        const made = factory();
        if (!made || typeof made.createGain !== 'function') {
          // No WebAudio at all: settle into the silent no-op shape once and stop trying. This is
          // a platform fact, not an error — `stats().state` says `'absent'`, never `'failed'`.
          dead = true;
          deadReason = 'absent';
          detachGestures();
          return false;
        }
        ctx = made;
        // The kit reads the shared noise buffer lazily, which is what lets the graph (which
        // needs the kit to build nodes) also own the buffer the kit hands out.
        nodes = createNodeKit(ctx, now, () => (graph ? graph.noiseBuffer() : null));
        graph = createGraph({
          nodes,
          now,
          rng,
          seed,
          key: musicEngine.key,
          depth01: musicEngine.depth01,
        });
        synth = createSynth(pool, nodes, rng);
        // `sfx`/`sfxNoise` read `sfxBus`/`sfxSend` at call time, so the cues can be built before
        // the graph is: the only ordering this engine has left is "context first".
        cues = createCues({ now, rng, music: musicEngine, sfx, sfxNoise, setDuck, armHeartbeat });
        dreadLayer = createDreadLayer({ graph, cues });
        router = createEventRouter({
          now,
          cues,
          setDepth,
          depthLevel: musicEngine.depthLevel,
          armHeartbeat,
          disarmHeartbeat,
          fail,
        });
        try {
          ctx.onstatechange = onStateChange;
        } catch {
          /* no statechange support: interruption recovery is simply unavailable */
        }
        built = graph.build();
        if (built) {
          lastMaster = -1;
          lastMusic = -1;
          applyMix(now(), 0.001); // snap to the current slider values, no fade-in ramp on boot
        }
      }
      userSuspended = false; // a gesture is the player asking for sound
      resumeContext();
      const running = live() && isRunning();
      // Keep the gesture listeners until the context is genuinely running: a programmatic unlock()
      // before any gesture leaves the context suspended, and the next real tap must still reach us.
      if (running) detachGestures();
      return running;
    } catch (err) {
      fail(err);
      // A context that blew up mid-build must not be half-wired into the destination.
      if (!built) {
        dead = true;
        deadReason = 'failed';
        teardown();
      }
      return false;
    }
  }

  /**
   * Resume the context from any resumable state. WHY not just 'suspended': iOS Safari parks a
   * context in 'interrupted' after a call or Siri, and future states may appear; everything except
   * 'running' and 'closed' is worth a resume() attempt. (A rejected resume — no user gesture — is
   * expected and swallowed inside `callSafe`.)
   */
  function resumeContext() {
    if (!ctx || dead) return;
    const st = ctx.state;
    if (st !== 'running' && st !== 'closed') callSafe(ctx, 'resume');
    // Scheduler clocks are stale after a suspension: rebase them onto the live clock so the
    // look-ahead loops do not try to fill a multi-minute gap all at once.
    const t = now();
    if (heartNext !== 0 && heartNext < t) heartNext = t + 0.1;
    if (pluckNext < t) pluckNext = t + rng.range(0.4, 1.4);
  }

  /**
   * Route one step's worth of game events to cues. The routing itself lives in
   * `src/ui/audio/events.js`; what belongs here is the liveness gate.
   * @param {ReadonlyArray<GameEvent>|null|undefined} events
   * @param {GameState|null|undefined} state
   * @returns {void}
   */
  function handle(events, state) {
    if (!live() || !router) return;
    router.handle(events, state, silent());
  }

  /**
   * Continuous, per-frame audio: mixer smoothing, portal proximity, heartbeat and the music
   * scheduler. Allocation-free unless it schedules a sound.
   * @param {GameState|null|undefined} state
   * @returns {void}
   */
  function update(state) {
    if (!live()) return;
    try {
      const t = now();
      pool.reap(t);

      const s = state && typeof state === 'object' ? state : null;
      const phase = /** @type {Phase|''} */ (s && typeof s.phase === 'string' ? s.phase : '');

      // Depth keys the ambience (§ setDepth). Read from the state as well as from the levelStart
      // event because `state.level` already holds the new depth during `loading`, so the drone
      // glides into the new key while the labyrinth is being carved — and because it is the one
      // reading that cannot be missed by an event that arrived before the first gesture unlocked
      // the context. A repeat for the same level costs one number comparison.
      if (s && typeof s.level === 'number' && s.level !== musicEngine.depthLevel()) setDepth(s.level);

      // Settings are the source of truth; reading them here means main.js cannot forget to call
      // setVolume() after an options change. Only *changes* are adopted (see seenVolumeSetting).
      const set = s ? s.settings : null;
      if (set) {
        const sv = set.volume;
        if (typeof sv === 'number' && Number.isFinite(sv) && sv !== seenVolumeSetting) {
          // The first observation is only adopted when nobody has set a level by hand yet.
          const deferToCaller = volumeTouched && Number.isNaN(seenVolumeSetting);
          seenVolumeSetting = sv;
          if (!deferToCaller) volume = clamp01(sv);
        }
        const sm = set.music;
        if (typeof sm === 'number' && Number.isFinite(sm) && sm !== seenMusicSetting) {
          const deferToCaller = volumeTouched && Number.isNaN(seenMusicSetting);
          seenMusicSetting = sm;
          if (!deferToCaller) music = clamp01(sm);
        }
      }
      phaseMusic = phaseMusicLevel(phase);
      // Frame-rate independent duck recovery (~1.1 s), measured on the audio clock rather than
      // counted in frames: a 144 Hz display must not bring the music back twice as fast.
      const dt = lastUpdateT < 0 ? 1 / 60 : clamp(t - lastUpdateT, 0, 0.25);
      lastUpdateT = t;
      if (duck < 1) duck = Math.min(1, duck + dt * 0.9);
      applyMix(t, AUDIO.TC.mix);

      const playing = phase === 'playing';
      const d = s ? s.derived : null;
      const run = s ? s.run : null;

      // ── Portal hum ───────────────────────────────────────────────────────────────────────
      const near =
        d && typeof d.nearExit === 'number' && Number.isFinite(d.nearExit) ? clamp01(d.nearExit) : 0;
      // Squared so the hum stays subliminal across the room and blooms in the last few tiles.
      const want = (playing || phase === 'levelComplete') && !silent() ? near * near : 0;
      if (Math.abs(want - portalTarget) > 0.004) {
        portalTarget = want;
        pTarget(graph.portalGain.gain, want * AUDIO.PORTAL.gain, t, AUDIO.TC.portal);
        pTarget(
          graph.portalFilter.frequency,
          lerp(AUDIO.PORTAL.cutMin, AUDIO.PORTAL.cutMax, want),
          t,
          AUDIO.TC.portal,
        );
      }
      if (graph.portalPan && want > 0.002) {
        // sin(bearing) is 0 dead ahead and behind, ±1 abeam: exactly the cue a player needs to
        // know which way to turn, with no front/back ambiguity to resolve (there is none in stereo).
        const p = s.player;
        const mz = s.levelData ? s.levelData.maze : null;
        if (p && mz && mz.exit) {
          const rel = Math.atan2(mz.exit.y + 0.5 - p.y, mz.exit.x + 0.5 - p.x) - p.angle;
          const pan = clamp(Math.sin(rel) * AUDIO.PORTAL.pan, -1, 1);
          if (Math.abs(pan - portalPanAt) > 0.01) {
            portalPanAt = pan;
            pTarget(graph.portalPan.pan, pan, t, AUDIO.TC.portal);
          }
        }
      }

      // ── Carried torch: flame bed + crackle ───────────────────────────────────────────────
      const fuelFrac =
        run && run.fuelMax > 0 ? clamp01(run.fuel / run.fuelMax) : playing ? 1 : 0;
      // A guttering torch is quieter and sparser, so the ear learns the fuel state too.
      const torchWant = playing && !silent() ? AUDIO.TORCH.bed * lerp(0.45, 1, fuelFrac) : 0;
      if (Math.abs(torchWant - torchTarget) > 0.0005) {
        torchTarget = torchWant;
        pTarget(graph.torchGain.gain, torchWant, t, 0.3);
      }
      if (torchWant > 0) {
        if (crackleNext < t) crackleNext = t + 0.05; // rebase after a pause, never catch up
        while (crackleNext < t + AUDIO.LOOKAHEAD) {
          cues.scheduleCrackle(crackleNext, fuelFrac);
          // A dying torch spits less often as well as less loudly.
          crackleNext += rng.range(AUDIO.TORCH.gapMin, AUDIO.TORCH.gapMax) * lerp(2.2, 1, fuelFrac);
        }
      } else {
        crackleNext = 0; // stale; the branch above rebases it when the torch is lit again
      }

      // ── Low-fuel heartbeat ───────────────────────────────────────────────────────────────
      const lowFuel = !!(d && d.lowFuel) && playing;
      if (!lowFuel) {
        disarmHeartbeat();
      } else {
        if (heartNext === 0) heartNext = t + 0.2;
        if (heartNext < t) heartNext = t; // catch up after a stall instead of firing a burst
        if (!silent()) {
          // urgency 0 at the low-fuel threshold, 1 at an empty tank.
          const max = run && run.fuelMax > 0 ? run.fuelMax : 0;
          const frac = max > 0 ? clamp01(run.fuel / max) : 0;
          // AUDIO.HEART.lowFraction mirrors balance.js FUEL.LOW_FRACTION — the fraction the sim
          // sets `derived.lowFuel` at. If the two drift, the beat either starts at full urgency or
          // never reaches it, which is the whole point of the cue.
          const urgency = 1 - clamp01(frac / AUDIO.HEART.lowFraction);
          const period = lerp(AUDIO.HEART.slow, AUDIO.HEART.fast, urgency);
          while (heartNext < t + AUDIO.LOOKAHEAD) {
            cues.scheduleHeartbeat(heartNext, period, urgency);
            heartNext += period;
          }
        } else {
          heartNext = t + 0.5;
        }
      }

      // ── The dread (§4.13) ────────────────────────────────────────────────────────────────
      // The fearful twin of the portal hum. A missing `derived.dread` (Classic Descent, an older
      // state) reads as 0, which is silence. `lowFuel` is passed so there is one heart at a time.
      dreadLayer.update(t, d ? d.dread : 0, playing && !silent(), lowFuel);

      // ── Generative ambience ──────────────────────────────────────────────────────────────
      const musicOn = music > 0.0005 && !silent() && phaseMusic > 0.05;
      // New Descent (§4.11): the drone swells with the nearest awake creature. It is the mode's only
      // warning that something has noticed you and is behind you — the corridor gives no other —
      // and it rides the ambience that is already there rather than adding a stinger, so it reads
      // as the room changing rather than as a sound effect. Always 0 in Classic Descent.
      const threat =
        playing && d && typeof d.threat === 'number' && Number.isFinite(d.threat) ? clamp01(d.threat) : 0;
      // Squared, like the portal hum: subliminal across a room, unmistakable in the last few tiles.
      const droneWant = musicOn ? AUDIO.DRONE_GAIN * (1 + AUDIO.THREAT_SWELL * threat * threat) : 0;
      if (Math.abs(droneWant - droneAt) > 0.002) {
        droneAt = droneWant;
        pTarget(graph.droneGain.gain, droneWant, t, AUDIO.TC.music);
      }
      if (pluckNext < t) pluckNext = t + rng.range(0.2, 0.9);
      while (pluckNext < t + AUDIO.LOOKAHEAD) {
        pluckNext += musicEngine.nextPluck(pluckNext, musicOn, schedulePluck);
      }
    } catch (err) {
      fail(err);
    }
  }

  /**
   * Set the mixer levels. Both are 0..1 (`Settings.volume` / `Settings.music`); `volume` is the
   * master, so `setVolume(0)` is a full mute including music. The value holds until the player
   * actually moves the corresponding slider in `state.settings` (see `update()`).
   * @param {number} v master 0..1
   * @param {number} [m] music 0..1 (unchanged when omitted)
   * @returns {void}
   */
  function setVolume(v, m) {
    try {
      volumeTouched = true;
      if (typeof v === 'number' && Number.isFinite(v)) volume = clamp01(v);
      if (typeof m === 'number' && Number.isFinite(m)) music = clamp01(m);
      if (live()) applyMix(now(), AUDIO.TC.mix);
    } catch (err) {
      fail(err);
    }
  }

  /**
   * Play a UI sound directly (menus that do not go through the event queue).
   * @param {'move'|'confirm'|'back'} kind
   * @returns {void}
   */
  function playUi(kind) {
    if (!live() || silent()) return;
    try {
      cues.playUiSound(kind === 'confirm' || kind === 'back' ? kind : 'move');
    } catch (err) {
      fail(err);
    }
  }

  /** Suspend the context (also done automatically while the document is hidden). */
  function suspend() {
    try {
      if (ctx && !dead) {
        userSuspended = true;
        callSafe(ctx, 'suspend');
      }
    } catch (err) {
      fail(err);
    }
  }

  /** Resume after `suspend()`. No-op before the first `unlock()`. */
  function resume() {
    try {
      hiddenSuspended = false;
      userSuspended = false;
      resumeContext();
    } catch (err) {
      fail(err);
    }
  }

  /** Release every node and listener. Idempotent; the object stays callable (and silent). */
  function dispose() {
    disposed = true;
    dead = true;
    deadReason = 'disposed';
    teardown();
  }

  function teardown() {
    try {
      pool.releaseAll();
      if (ctx) {
        try {
          ctx.onstatechange = null;
        } catch {
          /* read-only on an exotic implementation */
        }
      }
      if (doc) {
        removeListener(doc, 'visibilitychange', onVisibility);
        detachGestures();
      }
      if (graph) graph.teardown();
      const c = ctx;
      ctx = null;
      nodes = null;
      graph = null;
      router = null;
      dreadLayer = null;
      synth = null;
      cues = null;
      built = false;
      if (c) {
        callSafe(c, 'close');
      }
    } catch {
      // teardown is best-effort by definition: there is nothing left to degrade to.
    }
  }

  /** Attach the one-shot unlock listeners (at boot, and again after an OS interruption). */
  function attachGestures() {
    if (gestureAttached || !doc || !autoUnlock || disposed) return;
    addListener(doc, 'pointerdown', onGesture);
    addListener(doc, 'keydown', onGesture);
    addListener(doc, 'touchend', onGesture);
    gestureAttached = true;
  }

  /** @returns {boolean} the context is producing sound (a context with no `state` is assumed to) */
  function isRunning() {
    const st = ctx ? ctx.state : 'closed';
    return st === undefined || st === 'running';
  }

  function detachGestures() {
    if (!gestureAttached || !doc) return;
    gestureAttached = false;
    removeListener(doc, 'pointerdown', onGesture);
    removeListener(doc, 'keydown', onGesture);
    removeListener(doc, 'touchend', onGesture);
  }

  /** @returns {boolean} */
  function isHidden() {
    return !!(doc && /** @type {any} */ (doc).hidden);
  }

  /**
   * Engine telemetry. The returned object is REUSED — copy any field you intend to keep.
   * @returns {AudioStats}
   */
  function stats() {
    statsOut.voices = pool.live();
    statsOut.stolen = pool.stolen();
    statsOut.dropped = pool.dropped();
    statsOut.failures = failures;
    statsOut.dread = dreadLayer ? dreadLayer.level() : 0;
    statsOut.time = ctx && typeof ctx.currentTime === 'number' ? ctx.currentTime : 0;
    statsOut.state = dead
      ? deadReason || 'failed'
      : !ctx
        ? 'absent'
        : String(ctx.state || 'running');
    return statsOut;
  }

  return {
    unlock,
    handle,
    update,
    setVolume,
    playUi,
    suspend,
    resume,
    dispose,
    stats,
    get unlocked() {
      return live() && isRunning();
    },
    get available() {
      return !dead && !disposed;
    },
  };
}

