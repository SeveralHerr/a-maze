// @ts-check
/**
 * @file Test-only fake WebAudio for src/ui/audio.js and its submodules.
 *
 * Not a test file itself (`tools/test.mjs` runs `*.test.mjs`; this is `*.test-util.mjs`, the same
 * convention as `layout-audit.test-util.mjs`). Split out of `audio.test.mjs` when the Deep wave
 * (§4.13) added a second audio test file: a **minimal fake AudioContext** that records node
 * creation, connections and every AudioParam operation, so tests can assert routing, envelopes,
 * voice limiting and node lifetime without a browser (and without making a sound).
 */

import assert from 'node:assert/strict';

import { createAudio } from './audio.js';

export class FakeParam {
  /** @param {FakeCtx} ctx @param {FakeNode} node @param {string} name @param {number} value */
  constructor(ctx, node, name, value) {
    this.ctx = ctx;
    this.node = node;
    this.name = name;
    this.value = value;
  }
  /** @param {string} method @param {number} v @param {number} t */
  _op(method, v, t) {
    this.value = v;
    this.ctx.ops.push({ node: this.node, param: this.name, method, value: v, time: t });
  }
  setValueAtTime(v, t) {
    this._op('set', v, t);
  }
  linearRampToValueAtTime(v, t) {
    this._op('lin', v, t);
  }
  exponentialRampToValueAtTime(v, t) {
    assert.ok(v > 0, 'exponential ramps must never target 0');
    this._op('exp', v, t);
  }
  setTargetAtTime(v, t, tc) {
    assert.ok(tc > 0, 'setTargetAtTime needs a positive time constant');
    this._op('target', v, t);
  }
  cancelScheduledValues(t) {
    this._op('cancel', this.value, t);
  }
}

let nodeSeq = 0;

export class FakeNode {
  /** @param {FakeCtx} ctx @param {string} kind */
  constructor(ctx, kind) {
    this.ctx = ctx;
    this.kind = kind;
    this.id = ++nodeSeq;
    this.type = '';
    this.buffer = null;
    this.loop = false;
    this.onended = null;
    this.started = -1;
    this.stopped = Infinity;
    this.disconnects = 0;
    this.endedFired = 0;
    ctx.nodes.push(this);
  }
  /** @param {string} name @param {number} value */
  _param(name, value) {
    const p = new FakeParam(this.ctx, this, name, value);
    this[name] = p;
    return p;
  }
  connect(dst) {
    assert.ok(dst, 'connect(undefined) is a routing bug');
    this.ctx.connections.push([this, dst]);
    return dst;
  }
  disconnect() {
    this.disconnects++;
  }
}

export class FakeSource extends FakeNode {
  start(t, offset) {
    assert.equal(this.started, -1, 'a source may only be started once');
    this.started = t === undefined ? this.ctx.currentTime : t;
    this.offset = offset;
  }
  stop(t) {
    this.stopped = Math.min(this.stopped, t === undefined ? this.ctx.currentTime : t);
  }
}

export class FakeBuffer {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._data = [];
    for (let c = 0; c < channels; c++) this._data.push(new Float32Array(length));
  }
  getChannelData(c = 0) {
    return this._data[c];
  }
}

export class FakeCtx {
  constructor(opts = {}) {
    this.sampleRate = 48000;
    this.currentTime = 0;
    this.state = opts.state || 'suspended';
    /** @type {FakeNode[]} */
    this.nodes = [];
    this.destination = new FakeNode(this, 'destination');
    /** @type {Array<[FakeNode, any]>} */
    this.connections = [];
    /** @type {Array<{node:FakeNode, param:string, method:string, value:number, time:number}>} */
    this.ops = [];
    this.buffers = 0;
    this.resumes = 0;
    this.suspends = 0;
    this.closes = 0;
    // Platforms differ in which OPTIONAL constructors they implement, and every one of them is a
    // `typeof … === 'function'` guard in `audio/graph.js` / `audio/rooms.js`. A guard whose false
    // branch no test can reach is not a guard: `createDynamicsCompressor` was unguarded for two
    // review rounds precisely because this fake always implemented it. `omit` shadows the named
    // prototype methods with `undefined`, which is exactly what a context that lacks them looks
    // like. Constructor names are validated so a typo cannot quietly make the case a no-op.
    for (const name of opts.omit || []) {
      if (typeof this[name] !== 'function') throw new Error(`FakeCtx: omit('${name}') — no such method`);
      this[name] = undefined;
    }
  }
  createGain() {
    const n = new FakeNode(this, 'gain');
    n._param('gain', 1);
    return n;
  }
  createBiquadFilter() {
    const n = new FakeNode(this, 'filter');
    n._param('frequency', 350);
    n._param('Q', 1);
    n._param('detune', 0);
    return n;
  }
  createDelay() {
    const n = new FakeNode(this, 'delay');
    n._param('delayTime', 0);
    return n;
  }
  createDynamicsCompressor() {
    const n = new FakeNode(this, 'compressor');
    n._param('threshold', -24);
    n._param('knee', 30);
    n._param('ratio', 12);
    n._param('attack', 0.003);
    n._param('release', 0.25);
    return n;
  }
  createOscillator() {
    const n = new FakeSource(this, 'osc');
    n._param('frequency', 440);
    n._param('detune', 0);
    return n;
  }
  createBufferSource() {
    const n = new FakeSource(this, 'bufferSource');
    n._param('playbackRate', 1);
    return n;
  }
  createStereoPanner() {
    const n = new FakeNode(this, 'panner');
    n._param('pan', 0);
    return n;
  }
  createConvolver() {
    const n = new FakeNode(this, 'convolver');
    n.normalize = true;
    n.buffer = null;
    return n;
  }
  createWaveShaper() {
    const n = new FakeNode(this, 'waveshaper');
    n.curve = null;
    n.oversample = 'none';
    return n;
  }
  createBuffer(channels, length, sampleRate) {
    this.buffers++;
    return new FakeBuffer(channels, length, sampleRate);
  }
  resume() {
    this.resumes++;
    this.state = 'running';
    return Promise.resolve();
  }
  suspend() {
    this.suspends++;
    this.state = 'suspended';
    return Promise.resolve();
  }
  close() {
    this.closes++;
    this.state = 'closed';
    return Promise.resolve();
  }

  // ── test helpers ────────────────────────────────────────────────────────────────────────────

  /** Advance the clock and fire `onended` for every source whose stop time has passed. */
  advance(dt) {
    this.currentTime += dt;
    for (const n of this.nodes) {
      if (n instanceof FakeSource && n.started >= 0 && n.stopped <= this.currentTime) {
        if (n.onended && n.endedFired === 0) {
          n.endedFired++;
          const cb = n.onended;
          cb.call(n);
        }
      }
    }
  }

  /** @param {string} kind @returns {FakeNode[]} */
  of(kind) {
    return this.nodes.filter((n) => n.kind === kind);
  }

  /** True when `node` reaches `this.destination` through the connection graph. */
  reaches(node, target = this.destination) {
    const seen = new Set();
    const stack = [node];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === target) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const [a, b] of this.connections) {
        if (a === cur && b instanceof FakeNode) stack.push(b);
      }
    }
    return false;
  }

  /** True when `node` eventually modulates an AudioParam (an LFO rather than an audible voice). */
  modulates(node) {
    const seen = new Set();
    const stack = [node];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const [a, b] of this.connections) {
        if (a !== cur) continue;
        if (b instanceof FakeParam) return true;
        stack.push(b);
      }
    }
    return false;
  }

  /** Every op recorded after index `from`. */
  opsSince(from) {
    return this.ops.slice(from);
  }
}

/**
 * Pick the fixed mixer nodes out of the recorded graph.
 * The two buses are told apart by creation order — audio.js builds sfx before music.
 */
export function graphOf(ctx) {
  const comp = ctx.of('compressor')[0];
  const master = ctx.connections.find(([, b]) => b === comp)[0];
  const buses = ctx.connections
    .filter(([, b]) => b === master)
    .map(([a]) => a)
    .sort((x, y) => x.id - y.id);
  // The portal hum reaches the sfx bus through its stereo panner; the torch bed is then the only
  // remaining gain feeding that bus (the reverb return arrives from a filter, not a gain).
  const panner = ctx.of('panner')[0];
  const portalGain = ctx.connections.find(([, b]) => b === panner)[0];
  // The dread growl (§4.13) is built straight after the torch, so it is the SECOND plain gain on
  // that bus; one-shot voices arrive later and therefore sort after both.
  const sfxGains = ctx.connections.filter(([a, b]) => b === buses[0] && a.kind === 'gain');
  const torchGain = sfxGains[0][0];
  const dreadGain = sfxGains[1][0];
  const droneGain = ctx.connections.filter(([a, b]) => b === buses[1] && a.kind === 'gain')[0][0];
  return {
    comp,
    master,
    sfxBus: buses[0],
    musicBus: buses[1],
    panner,
    portalGain,
    torchGain,
    dreadGain,
    droneGain,
  };
}

/**
 * Build an audio engine on a fresh fake context. `omit: ['createX', …]` is a FakeCtx option, not a
 * `createAudio` one: it removes optional WebAudio constructors so the graph builder's guards can
 * be exercised. Everything else is passed straight through to `createAudio`.
 */
export function makeAudio(overrides = {}) {
  const { omit, ...audioOpts } = overrides;
  const ctx = new FakeCtx({ omit });
  const audio = createAudio({
    contextFactory: () => ctx,
    doc: null,
    seed: 1234,
    volume: 1,
    music: 0.6,
    ...audioOpts,
  });
  return { ctx, audio };
}

/** A GameState-shaped object good enough for audio. */
export function makeState(over = {}) {
  return {
    phase: 'playing',
    time: 0,
    phaseTime: 0,
    level: 1,
    seed: 1,
    levelData: null,
    player: { x: 1.5, y: 1.5, angle: 0, px: 0, py: 0, pangle: 0, vx: 0, vy: 0, bob: 0, bobAmp: 0, shake: 0 },
    explored: null,
    run: {
      score: 0,
      gems: 0,
      gemsTotal: 5,
      fuel: 60,
      fuelMax: 100,
      levelTime: 0,
      totalTime: 0,
      levelScore: 0,
      bestCombo: 0,
    },
    best: { score: 0, level: 0 },
    settings: {
      volume: 1,
      music: 0.6,
      sensitivity: 1,
      scanlines: true,
      minimap: true,
      reducedMotion: false,
      invertLook: false,
    },
    derived: { exitDist: 20, nearExit: 0, lowFuel: false },
    events: [],
    ...over,
  };
}
