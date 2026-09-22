// @ts-check
/**
 * A-MAZE — the event router (ARCHITECTURE.md §3, §4.6).
 *
 * One switch: every `GameEvent` the reducer emits, mapped to the cue that voices it. This is the
 * file the "is every event type audible?" gate in `audio.test.mjs` parses, and the only place that
 * decides what a given thing that happened *sounds like*.
 *
 * Two rules that are not obvious from the code:
 *
 * - **One try per EVENT, not one per batch.** The events of a step are independent items. With a
 *   single try/catch around the loop, one throwing cue abandoned every later event of that
 *   dispatch — on the step where the last gem is taken, the exit is reached and the level
 *   completes, one fault cost the fanfare, the chime and the phase blip together — and, because
 *   the failure also feeds the engine's burst budget, a cue that threw every frame switched audio
 *   off after 12 occurrences having produced no partial audio at all.
 * - **One sound per action.** Several paths can answer the same input (the menus blip *and* the
 *   resulting phase change), so the phase handler defers to a menu blip it can see — see
 *   `uiAnswered`.
 *
 * Allowed imports per §2: `src/core` only (plus this module's own siblings).
 */

import { clamp, clamp01 } from '../../core/math.js';

import { AUDIO } from './constants.js';
import { numberOr } from './webaudio.js';

/** @typedef {import('../../core/types.js').GameEvent} GameEvent */
/** @typedef {import('../../core/types.js').GameState} GameState */
/** @typedef {import('../../core/types.js').Phase} Phase */

/**
 * Every event shape this router voices.
 *
 * This used to widen `GameEvent` with a local `enemyWind` literal, because `src/state/combat.js`
 * emitted it and nothing declared it. The integrator closed that gap: `enemyWind` is now in the
 * `GameEvent` union in `src/core/types.js` and in the mirrored union in ARCHITECTURE.md §3, so the
 * alias is a plain re-export and the `case 'enemyWind'` arm narrows on the real contract. Kept as a
 * name rather than inlined so the router's parameter type stays one word to change.
 * @typedef {GameEvent} AudibleEvent
 */

/**
 * Build the router.
 *
 * @param {Object} deps
 * @param {() => number} deps.now
 * @param {import('./cues.js').Cues} deps.cues
 * @param {(level:number) => void} deps.setDepth
 * @param {() => number} deps.depthLevel  the level the ambience is keyed to (0 = never set)
 * @param {(t:number) => void} deps.armHeartbeat
 * @param {() => void} deps.disarmHeartbeat
 * @param {(err:unknown) => void} deps.fail
 */
export function createEventRouter({
  now,
  cues,
  setDepth,
  depthLevel,
  armHeartbeat,
  disarmHeartbeat,
  fail,
}) {
  /**
   * Route one step's worth of game events to cues.
   * @param {ReadonlyArray<GameEvent>|null|undefined} events
   * @param {GameState|null|undefined} state
   * @param {boolean} muted  the master is at zero, so a cue would allocate nodes for silence
   * @returns {void}
   */
  function handle(events, state, muted) {
    if (!events || typeof events.length !== 'number') return;
    try {
      // WHY this pre-scan: *unpausing from the menu answers one action twice*. menus.js plays a
      // confirm blip through main.js -> playUi('confirm'), and the same key press dispatches
      // `resume`, whose phase event reaches `onPhase` below. Two identical square figures one
      // frame apart sum phase-coherently — about +6 dB with a comb notch — which is an audible
      // flam on the most common interaction in the game. `uiAnswered` says "a menu already spoke
      // for this input", either just now (any blip within AUDIO.UI_ECHO, which covers the direct
      // `playUi` path main.js uses) or somewhere in *this* batch (the event path), and `onPhase`
      // then stays quiet. A programmatic resume with no UI sound anywhere still gets its blip.
      let uiAnswered = now() - cues.lastUiAt() < AUDIO.UI_ECHO;
      for (let i = 0; i < events.length && !uiAnswered; i++) {
        const e = events[i];
        if (e && (e.type === 'uiConfirm' || e.type === 'uiMove')) uiAnswered = true;
      }
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (!e || typeof e.type !== 'string') continue;
        // One try per EVENT, not one per batch. The events of a step are INDEPENDENT items: on the
        // step where the last gem is taken, the exit is reached and the level completes, a single
        // throwing cue used to cost the fanfare, the chime and the phase blip together — and,
        // because `fail()` also feeds the burst counter, a cue that threw every frame silenced the
        // whole engine after 12 occurrences having produced no partial audio at all. A faulty cue
        // now costs exactly that cue; the burst budget still fires if the fault is systemic.
        try {
          routeEvent(e, muted, uiAnswered, state);
        } catch (err) {
          fail(err);
        }
      }
    } catch (err) {
      fail(err);
    }
  }

  /**
   * Voice one event. Split out of `handle` so every event can carry its own try/catch without
   * nesting a ninety-line switch inside one.
   * @param {AudibleEvent} e
   * @param {boolean} muted
   * @param {boolean} uiAnswered a menu already blipped for this input (see `handle`)
   * @param {GameState|null|undefined} state
   */
  function routeEvent(e, muted, uiAnswered, state) {
    switch (e.type) {
      case 'footstep':
        if (!muted) cues.playFootstep(e.foot === 1 ? 1 : 0, footIntensity(state));
        break;
      case 'bump':
        if (!muted) cues.playBump(numberOr(e.strength, 0.5));
        break;
      case 'pickup': {
        if (!muted) {
          // The event carries the item's world position, so a gem on your left can sound as
          // if it were on your left. Same bearing maths as the portal hum.
          const pan = pickupPan(e.x, e.y, state);
          // Every kind is routed explicitly: the map scroll has its own cue (and must not
          // advance the gem combo ladder), and an unknown future kind stays silent rather than
          // passing itself off as a gem (a kind-less pickup keeps the old gem default).
          if (e.kind === 'oil') cues.playOil(pan);
          else if (e.kind === 'map') cues.playMap(pan);
          else if (e.kind === 'pick') cues.playPick(pan);
          else if (e.kind === 'gem' || e.kind === undefined) cues.playGem(pan);
        }
        break;
      }
      case 'lowFuel':
        if (!muted) cues.playLowFuel();
        else armHeartbeat(now() + 0.35);
        break;
      case 'levelStart':
        cues.resetCombo();
        disarmHeartbeat();
        // Key the ambience to the new depth BEFORE the bell, so the bell states the new key.
        setDepth(numberOr(e.level, depthLevel() || 1));
        if (!muted) cues.playLevelStart();
        break;
      case 'levelComplete':
        disarmHeartbeat();
        if (!muted) cues.playFanfare();
        break;
      case 'gameOver':
        disarmHeartbeat();
        // `cause` decides which half of the cue plays: the torch going out, or a death. Dropping
        // it told a slain player their light had failed (see `playGameOver`). An unknown future
        // cause falls back to the torch snuff, which is the ending the game had first.
        if (!muted) cues.playGameOver(e.newBest === true, e.cause === 'slain');
        break;
      case 'phase':
        onPhase(e.from, e.to, muted, uiAnswered);
        break;
      case 'uiMove':
        if (!muted) cues.playUiSound('move');
        break;
      case 'uiConfirm':
        if (!muted) cues.playUiSound('confirm');
        break;
      case 'chalk':
        if (!muted) {
          if (e.ok === true) cues.playChalk(pickupPan(e.x, e.y, state));
          else cues.playChalkDeny();
        }
        break;
      case 'ember':
        if (!muted) cues.playEmber();
        break;
      // New Descent (§4.11). Positioned like every other world event, off the bearing helper the
      // pickups and the portal already share, so a creature on your left dies on your left.
      case 'swing':
        if (!muted) cues.playSwing(e.hit === true);
        break;
      case 'enemyHit':
        if (!muted) {
          // The kind goes through as it arrived: the cue owns a kind-keyed table and voices one it
          // has never heard of as a crawler (§4.13 added two; the next wave will add another).
          cues.playEnemyHit(String(e.kind), e.killed === true, pickupPan(e.x, e.y, state));
        }
        break;
      case 'playerHit':
        // `kind` may be `'spikes'` (§4.13): a wall, not a creature — same hurt, plus the steel.
        if (!muted) cues.playPlayerHit(pickupPan(e.x, e.y, state), e.kind === 'spikes');
        break;
      case 'enemyWake':
        if (!muted) cues.playWake(String(e.kind), pickupPan(e.x, e.y, state));
        break;
      case 'enemyWind':
        if (!muted) cues.playWind(String(e.kind), pickupPan(e.x, e.y, state));
        break;
      // The Deep wave (§4.13).
      case 'wallHit':
        if (!muted) cues.playWallHit(pickupPan(e.x, e.y, state));
        break;
      case 'wallBreak':
        if (!muted) cues.playWallBreak(e.secret === true, pickupPan(e.x, e.y, state));
        break;
      case 'dig':
        // A dig that worked is voiced by the `wallBreak` that follows it in the same step.
        if (!muted && e.ok !== true) cues.playDigDeny();
        break;
      case 'torchStolen':
        if (!muted) cues.playTorchStolen(pickupPan(e.x, e.y, state));
        break;
      case 'torchBack':
        if (!muted) cues.playTorchBack(pickupPan(e.x, e.y, state));
        break;
      case 'predation':
        // The one event meant to be heard from far away, so it is the one that is also attenuated
        // by distance rather than only panned.
        if (!muted) {
          cues.playPredation(pickupPan(e.x, e.y, state), nearness(e.x, e.y, state, AUDIO.PREDATION.range));
        }
        break;
      case 'unlock':
        if (!muted) cues.playUnlock(e.boon === true);
        break;
      default:
        break; // forward-compatible: unknown event types are simply not audible
    }
  }

  /**
   * Phase-change side effects that are not covered by a dedicated event.
   * Uses the event's own `from` rather than a cached phase so it does not depend on whether
   * `update()` ran before or after `handle()` this frame.
   * @param {Phase} from
   * @param {Phase} to
   * @param {boolean} muted
   * @param {boolean} uiAnswered a menu already blipped for this input (see `handle`) — the phase
   *   blips exist for *programmatic* transitions (a pointer-lock loss, a lost window focus, a
   *   headless `dispatch`), never to double up on one the player heard already.
   */
  function onPhase(from, to, muted, uiAnswered) {
    if (to === 'paused') {
      disarmHeartbeat();
      if (!muted && !uiAnswered) cues.playUiSound('back');
    } else if (to === 'playing' && from === 'paused') {
      if (!muted && !uiAnswered) cues.playUiSound('confirm');
    } else if (to === 'title' || to === 'loading') {
      disarmHeartbeat();
      cues.resetCombo();
    }
  }

  /**
   * Where a picked-up item was, as a stereo position. `sin(bearing)` is 0 dead ahead and behind and
   * ±1 abeam — the same cue as the portal hum, at 0.6 so a pickup never jumps fully into one ear.
   * @param {number} x item world x @param {number} y item world y
   * @param {GameState|null|undefined} state
   * @returns {number} -1..1, 0 when the position or the player is unusable
   */
  function pickupPan(x, y, state) {
    const p = state && typeof state === 'object' ? state.player : null;
    if (!p || !Number.isFinite(x) || !Number.isFinite(y)) return 0;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.angle)) return 0;
    const dx = x - p.x;
    const dy = y - p.y;
    if (dx === 0 && dy === 0) return 0; // standing exactly on it: no bearing to speak of
    return clamp(Math.sin(Math.atan2(dy, dx) - p.angle) * 0.6, -1, 1);
  }

  /**
   * How close a world position is to the player, as 1 (on top of them) → 0 (at or beyond `range`
   * tiles). Straight-line, through walls, like the pan: a sound's loudness says "how far", never
   * "which corridor". An unusable position or player reads as 0.5 — audible, and claiming nothing.
   * @param {number} x @param {number} y
   * @param {GameState|null|undefined} state
   * @param {number} range tiles at which the sound has fallen to its floor
   * @returns {number} 0..1
   */
  function nearness(x, y, state, range) {
    const p = state && typeof state === 'object' ? state.player : null;
    if (!p || !Number.isFinite(x) || !Number.isFinite(y)) return 0.5;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return 0.5;
    const dx = x - p.x;
    const dy = y - p.y;
    return 1 - clamp01(Math.sqrt(dx * dx + dy * dy) / range);
  }

  /**
   * How hard the current footstep should land, from the player's ground speed.
   * WHY speed and not the input: walking into a wall should not sound like a full stride.
   * @param {GameState|null|undefined} state
   * @returns {number} 0..1
   */
  function footIntensity(state) {
    const p = state && typeof state === 'object' ? state.player : null;
    if (!p) return 0.5;
    const vx = typeof p.vx === 'number' ? p.vx : 0;
    const vy = typeof p.vy === 'number' ? p.vy : 0;
    const speed = Math.sqrt(vx * vx + vy * vy);
    if (!Number.isFinite(speed)) return 0.5;
    return clamp01(
      (speed - AUDIO.STEP_SPEED.min) / (AUDIO.STEP_SPEED.max - AUDIO.STEP_SPEED.min),
    );
  }

  return { handle };
}
