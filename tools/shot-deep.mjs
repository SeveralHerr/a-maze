// Deep-wave feature shots (ARCHITECTURE.md §4.13): drives the real game in headless Chrome, stages
// each of the seven features with EVERY precondition it is behind, asserts from the game's own state
// that the subject is actually in front of the camera, and only then writes the PNG.
//
//   node tools/shot-deep.mjs --tag deep              # all shots → logs/deep-<tag>/<shot>.png
//   node tools/shot-deep.mjs --tag x --only thief-stolen,spikes
//
// CLAUDE.md "a shot named for a thing is not a shot of it": every shot carries a `subject` check —
// distance, bearing inside the view cone and an unobstructed sight line for a creature or an item, the
// tile value under the view ray for a wall — and a shot whose check fails is reported as FAILED and
// fails the run. The report lands in logs/deep-<tag>/report.json.
//
// Needs `npm run serve` running and a Chrome/Edge binary (CHROME_PATH overrides).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
// A shot tag becomes a directory name under logs/, so it is restricted to characters that cannot
// leave it. `--tag ../../..` would otherwise write PNGs wherever the argument pointed — a local
// tool run by the repo's owner, but a path built from an argument is a path built from an argument.
const TAG = arg('tag', 'deep').replace(/[^A-Za-z0-9._-]/g, '');
const URL_BASE = arg('url', 'http://localhost:5173');
const SEED = Number(arg('seed', '1337'));
const ONLY = arg('only', '');
const WANT = ONLY ? new Set(ONLY.split(',').map((s) => s.trim())) : null;
const OUT = path.join(ROOT, 'logs', 'deep-' + TAG);
fs.mkdirSync(OUT, { recursive: true });
const VIEWPORT = { width: 1280, height: 720, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  throw new Error('Chrome not found; set CHROME_PATH');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(page, fn, timeout, label) {
  const t0 = Date.now();
  for (;;) {
    if (await page.evaluate(fn)) return;
    if (Date.now() - t0 > timeout) throw new Error('timeout waiting for ' + label);
    await sleep(60);
  }
}

// ─── In-page staging helpers (serialised into the page once) ─────────────────────────────────

function installStage() {
  const G = window.__game;
  const DX = [1, 0, -1, 0];
  const DY = [0, 1, 0, -1];
  const S = {
    st: () => G.state(),
    /** Longest straight run of floor: {x, y, d, n}. Optionally one that ENDS in a tile of `endKind`. */
    corridor(min, endKind) {
      const { tiles, width, height } = S.st().levelData.maze;
      let best = null;
      for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
          if (tiles[y * width + x] !== 0) continue;
          for (let d = 0; d < 4; d++) {
            // Start only at a run's beginning, so a run is measured once.
            if (tiles[(y - DY[d]) * width + x - DX[d]] === 0) continue;
            let n = 0;
            while (tiles[(y + DY[d] * (n + 1)) * width + x + DX[d] * (n + 1)] === 0) n++;
            const end = tiles[(y + DY[d] * (n + 1)) * width + x + DX[d] * (n + 1)];
            if (n < min) continue;
            if (endKind !== undefined && end !== endKind) continue;
            if (best === null || n > best.n) best = { x, y, d, n };
          }
        }
      }
      return best;
    },
    /**
     * Stand at (x, y) looking along `angle` — backing off down the sight line if that spot would
     * COLLECT something.
     *
     * A camera position is a place in the world, and the world does things to whoever stands there.
     * `WORLD.PICKUP_RADIUS` is 0.75, and a camera parked inside it picks the item up: the HUD then
     * pops a cyan "+300" (or a "+0:05") across the middle of the world band, which is exactly where
     * the subject of every one of these shots is. It happened to the pickaxe shot and then, in the
     * same afternoon, to the dig shot — two shots each solving it for themselves is how it comes
     * back a third time, so the rule lives here. Backing off along the sight line keeps the subject
     * where it was, only further away.
     */
    place(x, y, angle) {
      const p = S.st().player;
      const items = S.st().levelData.items;
      const dirtyAt = (/** @type {number} */ cx, /** @type {number} */ cy) =>
        items.some((i) => !i.taken && Math.hypot(i.x - cx, i.y - cy) < 0.85);
      let px = x;
      let py = y;
      const { tiles, width } = S.st().levelData.maze;
      for (let back = 0.25; back <= 1.5 && dirtyAt(px, py); back += 0.25) {
        const nx = x - Math.cos(angle) * back;
        const ny = y - Math.sin(angle) * back;
        if (tiles[Math.floor(ny) * width + Math.floor(nx)] !== 0) break; // no room: take the hit
        px = nx;
        py = ny;
      }
      p.x = p.px = px;
      p.y = p.py = py;
      p.angle = p.pangle = angle;
      p.vx = p.vy = 0;
      p.shake = 0;
    },
    /** Make the run safe to photograph: full tank, full health, no wounds pending. */
    steady() {
      const s = S.st();
      // Topped up only when it matters: the HUD pops a "+0:01" over the middle of the view for any
      // rise in fuel, and the first set of shots all had one across the subject.
      if (s.run.fuel < s.run.fuelMax * 0.5) s.run.fuel = s.run.fuelMax;
      s.run.hp = s.run.hpMax;
      s.run.iframes = 0;
      s.run.torchStolen = false;
      if (s.settings) s.settings.mapMode = 'off';
    },
    /** Park every creature outside the map's playable area, asleep, so a shot owns its floor. */
    clear() {
      for (const e of S.st().enemies) {
        e.st = 6;
        e.hp = 0;
        e.t = 99;
        e.awake = false;
        e.carry = false;
        e.x = e.px = 0.5;
        e.y = e.py = 0.5;
      }
    },
    /** Revive pool slot i as `kind` at (x, y). `stats` = [hp, damage]. */
    summon(i, kind, x, y, hp, extra) {
      const e = S.st().enemies[i];
      Object.assign(e, { kind, x, y, px: x, py: y, hp, hpMax: hp, st: 0, t: 0, cool: 0, awake: false, hurt: 0, hunt: 0, poise: 0, kx: 0, ky: 0, kt: 0, prey: -1, carry: false, back: -1, damage: 1, lkx: x, lky: y, angle: 0 }, extra || {});
      return e;
    },
    /** Is world point (x, y) in front of the camera, close, and not behind a wall? */
    inView(x, y, maxDist) {
      const s = S.st();
      const p = s.player;
      const dx = x - p.x;
      const dy = y - p.y;
      const d = Math.hypot(dx, dy);
      let a = Math.atan2(dy, dx) - p.angle;
      a = Math.atan2(Math.sin(a), Math.cos(a));
      const { tiles, width } = s.levelData.maze;
      let clear = true;
      for (let k = 1; k < 40; k++) {
        const t = k / 40;
        if (tiles[Math.floor(p.y + dy * t) * width + Math.floor(p.x + dx * t)] !== 0) clear = false;
      }
      return { ok: d <= maxDist && Math.abs(a) < 0.45 && clear, d: +d.toFixed(2), bearing: +a.toFixed(2), clear };
    },
    /** The tile value the centre of the view is looking at, within `reach`. */
    lookingAt(reach) {
      const s = S.st();
      const p = s.player;
      const { tiles, width } = s.levelData.maze;
      for (let k = 1; k <= reach * 20; k++) {
        const t = tiles[Math.floor(p.y + Math.sin(p.angle) * (k / 20)) * width + Math.floor(p.x + Math.cos(p.angle) * (k / 20))];
        if (t !== 0) return { tile: t, d: k / 20 };
      }
      return { tile: 0, d: reach };
    },
    /**
     * Hold the sword at one point of its swing for as long as the shutter needs.
     *
     * A swing is 0.44 s end to end and the STRIKE is 0.08 s of that — four frames. Setting
     * `state.attack` and then screenshotting photographs whatever pose the sim had moved on to by
     * the time the capture landed, which is the recovery every time. This re-pins the phase on
     * every animation frame instead, so the pose on screen is the pose the shot is named for.
     * The strike window never resolves while pinned, which is correct for a pose photograph: the
     * subject is the animation, and `renderStats().weapon` says which pose actually reached the
     * framebuffer.
     */
    pin(st, t) {
      S.unpin();
      const tick = () => {
        const a2 = S.st().attack;
        if (a2) {
          a2.st = st;
          a2.t = t;
          a2.buffer = 0;
        }
        S._pin = requestAnimationFrame(tick);
      };
      S._pin = requestAnimationFrame(tick);
    },
    unpin() {
      if (S._pin) cancelAnimationFrame(S._pin);
      S._pin = 0;
    },
    _pin: 0,
    DX,
    DY,
  };
  window.__stage = S;
  return true;
}

// ─── Run ─────────────────────────────────────────────────────────────────────────────────────

// A tag NAME is not a timestamp: `deep-final` sorted last and was 31 minutes older than
// `deep-r1`, so a before/after built from the names would have published the pre-pass art as
// the post-pass art. Stamp what produced this set, so a pair can assert which commits it
// spans instead of trusting a folder name. Never fail a run over it.
function provenance() {
  const git = (args) => {
    try {
      return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  };
  return { commit: git(['rev-parse', '--short', 'HEAD']), dirty: git(['status', '--porcelain']) !== '' };
}

const { commit, dirty } = provenance();
const report = { tag: TAG, seed: SEED, commit, dirty, capturedAt: new Date().toISOString(), shots: [], errors: [] };
const want = (name) => !WANT || WANT.has(name);

/**
 * Stage (in page), let the frame settle, check the subject, shoot.
 * @param {import('puppeteer-core').Page} page
 * @param {string} name
 * @param {string} feature which of the seven this is evidence for
 * @param {() => any} stage runs in the page; returns the subject check `{ok, ...detail}`
 * @param {number} [settleMs]
 * @param {() => any} [after] runs in the page once the frame has settled; merged into the check
 *   (an `ok:false` from it fails the shot) — for values the sim only computes on its next step
 */
async function shot(page, name, feature, stage, settleMs = 450, after) {
  if (!want(name)) return;
  let staged = await page.evaluate(stage);
  await sleep(settleMs);
  if (after) {
    const late = await page.evaluate(after);
    staged = { ...staged, ...late, ok: !!(staged && staged.ok) && late.ok !== false };
  }
  const file = path.join(OUT, name + '.png');
  await page.screenshot({ path: file });
  const ok = !!(staged && staged.ok);
  report.shots.push({ name, feature, ok, subject: staged });
  console.log(`[${ok ? 'shot' : 'FAILED'}] ${name.padEnd(18)} ${feature.padEnd(16)} ${JSON.stringify(staged)}`);
}

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu-vsync', '--autoplay-policy=no-user-gesture-required'],
});

let page;
try {
  page = await browser.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') report.errors.push(m.text());
  });
  page.on('pageerror', (e) => report.errors.push(String((e && e.stack) || e)));
  await page.setViewport(VIEWPORT);
  await page.goto(`${URL_BASE}/?headless=1&seed=${SEED}`, { waitUntil: 'load', timeout: 30000 });
  await waitFor(page, () => window.__game && window.__game.ready === true, 20000, 'ready');
  await page.evaluate((seed) => window.__game.dispatch({ type: 'newGame', seed, mode: 'combat' }), SEED);
  await waitFor(page, () => window.__game.state().phase === 'playing', 30000, 'playing (floor 1)');
  // Floor 3 is the first floor with everything on it: spikes and a Pilferer from 2, a Gorger and
  // carrion from 3. Descend through the real path, so the floors are built by the real request.
  for (const floor of [2, 3]) {
    await page.evaluate(() => {
      window.__game.dispatch({ type: 'debugWin' });
      window.__game.dispatch({ type: 'nextLevel' });
    });
    await waitFor(page, () => window.__game.state().phase === 'playing', 30000, `playing (floor ${floor})`);
  }
  await page.evaluate(installStage);
  const floorInfo = await page.evaluate(() => {
    const s = window.__game.state();
    const d = s.levelData.deep || { seals: [], rooms: [], spikes: [] };
    const kinds = {};
    for (const e of s.enemies) kinds[e.st === 6 ? 'carrion' : e.kind] = (kinds[e.st === 6 ? 'carrion' : e.kind] || 0) + 1;
    return { level: s.level, mode: s.mode, seals: d.seals.length, spikes: d.spikes.length, picks: s.levelData.items.filter((i) => i.kind === 'pick').length, spawned: kinds };
  });
  report.floor = floorInfo;
  console.log('[floor]', JSON.stringify(floorInfo));
  // Fill the tank ONCE, here, and then let the HUD's "+0:0N" pop expire before any shutter opens.
  // `steady()` tops up per shot, and a top-up is a fuel DELTA, which the HUD pops across the middle
  // of the world band — directly over the subject. Doing it once, early, keeps every later
  // `steady()` under its own threshold and the pops out of the pictures.
  await page.evaluate(() => {
    const s = window.__game.state();
    // Only when it would actually matter: ANY rise in fuel is a delta, and the HUD pops every delta
    // across the middle of the world band — a needless "+0:02" sat squarely over the subject of the
    // first shot. A descent of three floors barely drains the tank, so this almost always skips.
    if (s.run.fuel < s.run.fuelMax * 0.5) s.run.fuel = s.run.fuelMax;
  });
  await sleep(5200); // the level-start banner, and any pop the line above did raise

  // 1 ── FIRST, and deliberately: the tableau AS THE LEVEL BUILT IT — no summoning, no posing.
  //      This is the shot that says the feature reaches a player, because everything in it was
  //      placed by `spawnEnemies`. It has to run before any other shot, because the staging helper
  //      every later shot uses (`S.clear()`) kills the floor's own creatures — the first version
  //      of this ran third and photographed an empty corridor while its subject check passed,
  //      because by then the only feeding Gorger left was the one the PREVIOUS shot had summoned.
  await shot(page, 'gorger-staged', '2 carrion / 3 gorger (as built)', () => {
    const S = window.__stage;
    // No `steady()` here, deliberately: the floor is pristine — full tank, full health, nothing to
    // reset — and a top-up is a fuel DELTA, which the HUD pops across the middle of the world band,
    // directly over the subject. The one shot that needs no staging must do none.
    const s = window.__game.state();
    if (s.settings) s.settings.mapMode = 'off';
    const g = s.enemies.find((e) => e.kind === 'gorger' && e.st === 8);
    if (!g) return { ok: false, why: 'this floor did not open with a feeding gorger' };
    const body = s.enemies.find((e) => e.st === 6 && Math.hypot(e.x - g.x, e.y - g.y) < 1.6);
    if (!body) return { ok: false, why: 'the feeder has no body under it' };
    // Stand back down whichever direction has the longest clear run at it, just outside the five
    // tiles at which a busy Gorger looks up — so the scene survives being photographed.
    const { tiles, width } = s.levelData.maze;
    const gx = Math.floor(g.x);
    const gy = Math.floor(g.y);
    let best = null;
    for (let d = 0; d < 4; d++) {
      let n = 0;
      while (n < 7 && tiles[(gy + S.DY[d] * (n + 1)) * width + gx + S.DX[d] * (n + 1)] === 0) n++;
      if (best === null || n > best.n) best = { d, n };
    }
    if (best === null || best.n < 2) return { ok: false, why: 'no approach to the scene' };
    // Stand clear of any pickup: parking on an oil flask meant the tank refilled the moment it had
    // room, and the HUD popped "+0:05" over the subject every few seconds. A camera position is a
    // place in the world, and the world does things to whoever stands there.
    const clearOfItems = (x, y) => !s.levelData.items.some((i) => !i.taken && Math.hypot(i.x - x, i.y - y) < 1);
    let back = Math.min(best.n, 5.4);
    let px = 0;
    let py = 0;
    for (let k = 0; k < 8; k++) {
      px = gx + 0.5 + S.DX[best.d] * back;
      py = gy + 0.5 + S.DY[best.d] * back;
      if (clearOfItems(px, py)) break;
      back -= 0.35;
      if (back < 2) break;
    }
    S.place(px, py, Math.atan2(-S.DY[best.d], -S.DX[best.d]));
    return { ...S.inView(g.x, g.y, 7), staged: true, bodyDist: +Math.hypot(body.x - g.x, body.y - g.y).toFixed(2) };
  }, 110, () => {
    const s = window.__game.state();
    const g = s.enemies.find((e) => e.kind === 'gorger');
    return { ok: !!g && g.st === 8 && g.awake === false, stillFeeding: !!g && g.st === 8, dread: +s.derived.dread.toFixed(2) };
  });


  // 1 ── Remains: two bodies down a corridor, one near and one further on.
  await shot(page, 'remains', '1 remains', () => {
    const S = window.__stage;
    S.steady();
    S.clear();
    const c = S.corridor(6);
    const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
    S.place(c.x + 0.5, c.y + 0.5, a);
    const near = S.summon(0, 'crawler', c.x + 0.5 + S.DX[c.d] * 1.7, c.y + 0.5 + S.DY[c.d] * 1.7, 1, { st: 6, hp: 0, t: 99 });
    S.summon(1, 'wraith', c.x + 0.5 + S.DX[c.d] * 3.4, c.y + 0.5 + S.DY[c.d] * 3.4, 1, { st: 6, hp: 0, t: 99 });
    return { ...S.inView(near.x, near.y, 3), dead: near.st === 6 };
  });

  // 2 ── Carrion + the Gorger feeding: a body the player did not make, and the thing that made it.
  await shot(page, 'gorger-feeding', '2 carrion / 3 gorger', () => {
    const S = window.__stage;
    S.steady();
    S.clear();
    const c = S.corridor(6);
    const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
    S.place(c.x + 0.5, c.y + 0.5, a);
    // Just outside `DEEP.BUSY_WAKE_TILES` (5): a feeding Gorger lets itself be watched from there.
    const g = S.summon(0, 'gorger', c.x + 0.5 + S.DX[c.d] * 5.4, c.y + 0.5 + S.DY[c.d] * 5.4, 9999, { st: 8, angle: a + Math.PI });
    S.summon(1, 'crawler', c.x + 0.5 + S.DX[c.d] * 4.6, c.y + 0.5 + S.DY[c.d] * 4.6, 1, { st: 6, hp: 0, t: 99 });
    // …and a body much nearer, the one that first makes the player think they have been here.
    S.summon(2, 'crawler', c.x + 0.5 + S.DX[c.d] * 1.8, c.y + 0.5 + S.DY[c.d] * 1.8, 1, { st: 6, hp: 0, t: 99 });
    return { ...S.inView(g.x, g.y, 6) };
  }, 250, () => {
    const s = window.__game.state();
    const g = s.enemies[0];
    // Still feeding and still unaware a quarter of a second later, and the dread is up.
    return { ok: g.st === 8 && g.awake === false && s.derived.dread > 0.5, feeding: g.st === 8, dread: +s.derived.dread.toFixed(2) };
  });

  // 3 ── The Gorger awake, rearing to strike, with the dread vignette pulled in.
  //
  // The vignette is the half of this shot that had never been checked. "gorger-strike + dread" is a
  // name that promises a screen effect, and the only thing the subject check asked about was the
  // creature — so a frame with no dread in it at all would have passed, which is the failure mode
  // CLAUDE.md calls photographing the gate instead of the feature. The baseline below is the same
  // camera with NOTHING near it; the shot then asserts the edges actually closed in.
  const vigBase = want('gorger-strike')
    ? await page.evaluate(() => {
        const S = window.__stage;
        S.steady();
        S.clear();
        const c = S.corridor(6);
        S.place(c.x + 0.5, c.y + 0.5, Math.atan2(S.DY[c.d], S.DX[c.d]));
        return { dread: window.__game.state().derived.dread };
      })
    : null;
  if (vigBase) {
    await sleep(320);
    // Through a page global: the subject check is serialised into the page, so a Node-side variable
    // is simply not defined by the time it runs.
    vigBase.vignette = await page.evaluate(() => {
      const el = document.querySelector('.amaze-post-vig');
      window.__vigBase = el ? Number(getComputedStyle(el).opacity) : -1;
      return window.__vigBase;
    });
  }
  if (want('gorger-strike')) {
    await page.evaluate(() => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const c = S.corridor(6);
      const a2 = Math.atan2(S.DY[c.d], S.DX[c.d]);
      S.place(c.x + 0.5, c.y + 0.5, a2);
      const g = S.summon(0, 'gorger', c.x + 0.5 + S.DX[c.d] * 2.1, c.y + 0.5 + S.DY[c.d] * 2.1, 9999, { st: 2, t: 0, awake: true, angle: a2 + Math.PI, cool: 9 });
      window.__game.state().run.iframes = 5;
      // HELD, on every frame, for as long as the camera is waiting for the heartbeat. An awake
      // Gorger closes, and the first version of this shot spent 1.6 s sampling the beat while the
      // creature charged — the picture that came back was the inside of its mouth, and it PASSED,
      // because the subject check had been computed at staging time and cached. A check that ran
      // before the wait is a check of a scene that no longer exists.
      const gx = g.x;
      const gy = g.y;
      const tick = () => {
        Object.assign(g, { x: gx, y: gy, px: gx, py: gy, st: 2, t: 0, cool: 9, kt: 0, kx: 0, ky: 0 });
        window.__hold = requestAnimationFrame(tick);
      };
      window.__hold = requestAnimationFrame(tick);
    });
    // The dread vignette is a HEARTBEAT, so a still of it is a still of whichever moment of the beat
    // the shutter happened to land on. The first version of this shot landed on a trough and the
    // picture showed a rise of 0.086 over a base of 0.53 — which reads, correctly, as "no dread",
    // and would have been filed as a defect in the effect rather than in the photograph of it.
    // Sample a beat and a half, then wait for the next thump and shoot on it.
    const vig = () =>
      page.evaluate(() => {
        const el = document.querySelector('.amaze-post-vig');
        return el ? Number(getComputedStyle(el).opacity) : -1;
      });
    let lo = 1;
    let hi = 0;
    for (let k = 0; k < 40; k++) {
      const v = await vig();
      if (v < lo) lo = v;
      if (v > hi) hi = v;
      await sleep(40);
    }
    const wantAt = lo + (hi - lo) * 0.75;
    for (let k = 0; k < 60 && (await vig()) < wantAt; k++) await sleep(20);
    // Both halves of the claim are checked AT THE SHUTTER: the creature is still where the shot is
    // named for, and the edges have actually closed in past where they sit with nothing near.
    await shot(page, 'gorger-strike', '3 gorger + dread', () => ({ ok: true }), 0, () => {
      const el = document.querySelector('.amaze-post-vig');
      const vignette = el ? Number(getComputedStyle(el).opacity) : -1;
      const s2 = window.__game.state();
      const g = s2.enemies[0];
      const view = window.__stage.inView(g.x, g.y, 3);
      return {
        ...view,
        ok: view.ok && g.st === 2 && s2.derived.dread > 0.5 && vignette > window.__vigBase,
        winding: g.st === 2,
        dread: +s2.derived.dread.toFixed(2),
        vignette: +vignette.toFixed(3),
      };
    });
    await page.evaluate(() => {
      if (window.__hold) cancelAnimationFrame(window.__hold);
      window.__hold = 0;
    });
    const last = report.shots[report.shots.length - 1];
    if (last && last.name === 'gorger-strike') {
      last.subject.vignetteBase = +vigBase.vignette.toFixed(3);
      last.subject.vignetteBeat = [+lo.toFixed(3), +hi.toFixed(3)];
    }
  }

  // 4a ── The Pilferer closing in, torch still in hand.
  await shot(page, 'thief-approach', '4 pilferer', () => {
    const S = window.__stage;
    S.steady();
    S.clear();
    const c = S.corridor(6);
    const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
    S.place(c.x + 0.5, c.y + 0.5, a);
    const t = S.summon(0, 'thief', c.x + 0.5 + S.DX[c.d] * 2.2, c.y + 0.5 + S.DY[c.d] * 2.2, 9999, { st: 0, angle: a + Math.PI });
    // Held still for the camera: asleep with a long cooldown, facing us.
    t.cool = 99;
    window.__game.state().run.iframes = 5;
    return { ...S.inView(t.x, t.y, 3) };
  }, 200);

  // 4b ── …and gone: the torch is stolen, the screen is dark, the flame is running away.
  await shot(page, 'thief-stolen', '4 pilferer', () => {
    const S = window.__stage;
    S.steady();
    S.clear();
    const c = S.corridor(7);
    const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
    S.place(c.x + 0.5, c.y + 0.5, a);
    const t = S.summon(0, 'thief', c.x + 0.5 + S.DX[c.d] * 3.0, c.y + 0.5 + S.DY[c.d] * 3.0, 9999, { st: 0, carry: true, angle: a, cool: 99 });
    const s = window.__game.state();
    s.run.torchStolen = true;
    return { ...S.inView(t.x, t.y, 4), stolen: s.run.torchStolen, carrying: t.carry };
  }, 900);

  // 5a ── A pickaxe on the floor, and the HUD chip once it is carried.
  //
  // The PLAYER walks to the item, rather than the item being dragged in front of the player: the
  // renderer's item spatial index is built when the level is installed and is NOT rebuilt when an
  // item's coordinates change, so a moved item is queried at the bucket it used to be in and simply
  // is not drawn. The first version of this shot did move it — and photographed a nearby oil flask
  // instead, while the subject check (which only asked where the item *was*) passed.
  //
  // And the player BREAKS IN first, because a pickaxe is only ever found inside a secret chamber.
  // On this floor the pick sits at (42.5, 51.5) in a three-tile alcove sealed at one end, with a
  // flask and a gem on the tiles either side of it. Every earlier version of this shot stood the
  // camera INSIDE that sealed chamber — a place no player can be — and, standing a tile from each
  // of them, collected one: the HUD popped a cyan "+300" across the middle of the world band,
  // directly over the subject, in every picture the shot ever produced. Searching harder for a
  // clean camera position found none, in any of the four directions, at any distance, because there
  // is none: the room is three tiles long and all three have loot on them. The camera has to be
  // outside, and the way outside is through the seal.
  if (want('pickaxe-item')) {
    await page.evaluate(() => {
      window.__gemsBefore = window.__game.state().run.gems;
      window.__brokeIn = false;
    });
    const opened = await page.evaluate(() => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const s = window.__game.state();
      const { tiles, width } = s.levelData.maze;
      const pick = s.levelData.items.find((i) => i.kind === 'pick' && !i.taken);
      if (!pick) return { ok: false, why: 'this floor has no pickaxe item' };
      const px = Math.floor(pick.x);
      const py = Math.floor(pick.y);
      // Walk out along each axis until the chamber's seal turns up (TILE.CRACKED === 2).
      for (let d = 0; d < 4; d++) {
        for (let n = 1; n <= 4; n++) {
          const tx = px + S.DX[d] * n;
          const ty = py + S.DY[d] * n;
          const t = tiles[ty * width + tx];
          if (t === 0) continue;
          if (t !== 2) break; // solid rock this way
          // Stand in the corridor on the FAR side of the seal, facing it, inside the sword's reach.
          if (tiles[(ty + S.DY[d]) * width + tx + S.DX[d]] !== 0) break;
          S.place(tx + 0.5 + S.DX[d] * 1.1, ty + 0.5 + S.DY[d] * 1.1, Math.atan2(-S.DY[d], -S.DX[d]));
          window.__brokeIn = true;
          return { ok: true, seal: [tx, ty], d, pickAt: [pick.x, pick.y] };
        }
      }
      return { ok: false, why: "no seal on the pickaxe's chamber" };
    });
    if (opened.ok) {
      // Two real sword blows: cracked -> crumbling -> through, the way a player opens one.
      for (let k = 0; k < 2; k++) {
        await page.evaluate(() => window.__game.input.inject({ pressed: ['attack'] }));
        await sleep(120);
        await page.evaluate(() => window.__game.input.clear());
        await sleep(700);
      }
    }
    await shot(page, 'pickaxe-item', '5 pickaxe', () => {
      const S = window.__stage;
      const s = window.__game.state();
      const pick = s.levelData.items.find((i) => i.kind === 'pick' && !i.taken);
      if (!pick) return { ok: false, why: 'the pickaxe was collected before the shutter' };
      // Stand back off the opening, clear of every OTHER pickup by more than `WORLD.PICKUP_RADIUS`
      // (0.75) — the camera is stationary, so its swept segment is a point and 0.85 is the margin.
      const p = s.player;
      const ax = Math.cos(p.angle);
      const ay = Math.sin(p.angle);
      let best = null;
      for (let back = 0; back <= 2.5; back += 0.2) {
        const cx = p.x - ax * back;
        const cy = p.y - ay * back;
        if (s.levelData.maze.tiles[Math.floor(cy) * s.levelData.maze.width + Math.floor(cx)] !== 0) break;
        if (s.levelData.items.some((i) => !i.taken && i !== pick && Math.hypot(i.x - cx, i.y - cy) < 0.85)) continue;
        if (Math.hypot(pick.x - cx, pick.y - cy) < 0.85) continue;
        // The CLOSEST legal position, not the farthest: stepping back until nothing could be
        // collected also stepped the subject to 3.5 tiles, past the range the check calls in view.
        // Clear of the hoard is a constraint; being able to see the thing is the point.
        best = { cx, cy };
        break;
      }
      if (best === null) return { ok: false, why: 'no camera position outside the chamber is clear of its hoard' };
      S.place(best.cx, best.cy, p.angle);
      s.run.picks = 2;
      return { ...S.inView(pick.x, pick.y, 3.4), picks: s.run.picks, taken: pick.taken, brokeIn: window.__brokeIn };
    }, 700, () => {
      const s = window.__game.state();
      const pick = s.levelData.items.find((i) => i.kind === 'pick');
      // It must still be ON THE FLOOR in the frame that was shot, not already collected — and no
      // OTHER pickup may have been collected either, or the score pop is across the subject.
      const gems = s.run.gems;
      return { ok: pick !== undefined && pick.taken === false && gems === window.__gemsBefore, stillOnFloor: pick ? !pick.taken : false, gems };
    });
  }

  // 5b ── Dig: the wall at the end of a corridor, through the real action, mid-dust.
  if (want('pickaxe-dig')) {
    const before = await page.evaluate(() => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const s = window.__game.state();
      const c = S.corridor(3, 1);
      const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
      S.place(c.x + 0.5 + S.DX[c.d] * (c.n - 0.15), c.y + 0.5 + S.DY[c.d] * (c.n - 0.15), a);
      s.run.picks = 1;
      return { breaks: s.breaks.length, looking: S.lookingAt(1.6) };
    });
    await sleep(250);
    await page.evaluate(() => window.__game.input.inject({ pressed: ['dig'] }));
    await sleep(140);
    await page.evaluate(() => window.__game.input.clear());
    await shot(page, 'pickaxe-dig', '5 pickaxe', () => {
      const s = window.__game.state();
      // The TOOL has to be in the shot, not just the hole. A dig that showed the sword while a wall
      // vanished was a hole opening by magic, and the old version of this check — breaks and picks
      // — passed for every one of those frames. `attack.dig` is the stroke's own clock, and the
      // renderer's `weapon` stat says which pose actually reached the framebuffer.
      return {
        ok: s.breaks.length > 0 && s.run.picks === 0 && s.attack.dig > 0,
        breaks: s.breaks.length,
        picksLeft: s.run.picks,
        digLeft: +s.attack.dig.toFixed(2),
        nowLookingAt: window.__stage.lookingAt(1.6),
      };
    }, 120, () => ({ ok: window.__game.renderStats().weapon >= 0, poseDrawn: window.__game.renderStats().weapon }));
    report.shots[report.shots.length - 1].before = before;
  }

  // 6 ── A spiked wall, square on, by torchlight.
  await shot(page, 'spikes', '6 spiked walls', () => {
    const S = window.__stage;
    S.steady();
    S.clear();
    const c = S.corridor(2, 3);
    if (!c) return { ok: false, why: 'no corridor on this floor ends in a spiked wall' };
    const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
    const back = Math.min(c.n, 1.4);
    S.place(c.x + 0.5 + S.DX[c.d] * (c.n - back), c.y + 0.5 + S.DY[c.d] * (c.n - back), a);
    const look = S.lookingAt(4);
    return { ok: look.tile === 3, ...look };
  });

  // 8 ── The player's own swing (§4.11), one shot per phase of the attack state machine.
  //
  // `S.pin` holds each phase across the shutter; the subject check is `renderStats().weapon` — the
  // pose the raycaster actually BLITTED on the last frame, not the pose the state machine asked
  // for. A sword shot that only reads `state.attack` is a photograph of an intention.
  for (const [name, st, t, why] of [
    ['attack-windup', 1, 0.075, 'wind-up: the telegraph, blade drawn back'],
    ['attack-strike', 2, 0.045, 'strike: the fast frames, carrying the smear'],
    ['attack-recover', 3, 0.09, 'recover: settling back to rest'],
  ]) {
    // The stage function is serialised into the page, so the phase travels through a global.
    await page.evaluate((v) => {
      window.__stg = v;
    }, { st, t, why });
    await shot(page, name, '8 attack animation', () => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const c = S.corridor(6);
      const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
      S.place(c.x + 0.5, c.y + 0.5, a);
      // Something to cut: a crawler just inside the sword's 1.55-tile reach, held still.
      const e = S.summon(0, 'crawler', c.x + 0.5 + S.DX[c.d] * 1.35, c.y + 0.5 + S.DY[c.d] * 1.35, 9999, { st: 1, awake: true, cool: 99, angle: a + Math.PI });
      window.__game.state().run.iframes = 5;
      S.pin(window.__stg.st, window.__stg.t);
      return { ...S.inView(e.x, e.y, 3), phase: window.__stg.why };
    }, 320, () => {
      const g = window.__game;
      const stats = g.renderStats();
      const drawn = stats.weapon;
      const atk = g.state().attack;
      window.__stage.unpin();
      // The pose has to be on the screen, and the machine has to still be in the phase the shot is
      // named for — a -1 means the sword never reached the framebuffer at all.
      //
      // …and the STRIKE shot is named "carrying the smear", so it has to contain one. It never
      // asked: two rounds of work went into that streak — the arc it follows, its thickness, its
      // value against the blade — while the only shot of it could not have told a trail from no
      // trail at all. A shot named for a thing is not a shot of it.
      const wantSmear = window.__stg.st === 2;
      return {
        ok: drawn >= 0 && atk.st === window.__stg.st && (!wantSmear || stats.smear > 0),
        poseDrawn: drawn,
        st: atk.st,
        smear: stats.smear,
      };
    });
    // Reset the sword between phases so the next pin starts from a known state.
    await page.evaluate(() => {
      window.__stage.unpin();
      const a2 = window.__game.state().attack;
      if (a2) {
        a2.st = 0;
        a2.t = 0;
        a2.buffer = 0;
      }
    });
  }

  // 6b ── …and the moment it bites. A spiked wall is the only feature here whose whole point is
  //      something that HAPPENS to the player, and the shot set had only ever photographed the wall
  //      standing there. The wall is the telegraph; this is the lesson. Driven at the wall through
  //      the real input path at the real speed, because the damage is speed-gated
  //      (`DEEP.SPIKE_MIN_SPEED`) — a staged `hurtPlayer` would photograph a red screen that no
  //      wall had caused.
  if (want('spikes-hit')) {
    const setup = await page.evaluate(() => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const c = S.corridor(3, 3);
      if (!c) return { ok: false, why: 'no corridor on this floor ends in a spiked wall' };
      const a2 = Math.atan2(S.DY[c.d], S.DX[c.d]);
      // Far enough back to be at full walking speed by the time the spikes arrive.
      S.place(c.x + 0.5, c.y + 0.5, a2);
      const s = window.__game.state();
      return { ok: true, hp: s.run.hp, run: c.n };
    });
    if (setup.ok) {
      await page.evaluate(() => window.__game.input.inject({ moveY: 1 }));
      // Walk until it bites, then stop — the wound's i-frames and the HUD's hurt wedge are both
      // short, so the shutter has to follow the blow rather than a fixed wait.
      for (let k = 0; k < 60; k++) {
        const hp = await page.evaluate(() => window.__game.state().run.hp);
        if (hp < setup.hp) break;
        await sleep(40);
      }
      await page.evaluate(() => window.__game.input.clear());
      // Step back off the wall, keeping the wound. The blow can only land with the body against the
      // spikes, and from there a 64-texel wall covers the whole frame — the first version of this
      // shot was a picture of brown mud with a health bar over it, which shows the consequence and
      // hides the cause. The hurt flash, the i-frames and the HUD's wedge all outlast the step, so
      // the frame still says "this just happened to you" AND shows what did it.
      await page.evaluate(() => {
        const p = window.__game.state().player;
        p.x = p.px = p.x - Math.cos(p.angle) * 1.25;
        p.y = p.py = p.y - Math.sin(p.angle) * 1.25;
      });
    }
    await shot(page, 'spikes-hit', '6 spiked walls', () => {
      const s = window.__game.state();
      const look = window.__stage.lookingAt(2);
      // The wound, the wall that made it, AND the blood it drew, all in the frame that was shot.
      // The third was added after the effect had been written, shipped and photographed without
      // ever reaching a frame: `sim.js` reports the contact half a tile along the direction of
      // travel, which with the body against the stone is half a tile INSIDE it, and a particle
      // inside a wall is depth-tested away. The picture looked exactly like the picture before it.
      const drawn = window.__game.renderStats().particles;
      return {
        ok: s.run.hp < s.run.hpMax && look.tile === 3 && look.d > 1 && drawn > 0,
        hp: s.run.hp,
        hpMax: s.run.hpMax,
        lost: s.run.hpMax - s.run.hp,
        iframes: +s.run.iframes.toFixed(2),
        particles: drawn,
        ...look,
      };
    }, 90);
  }

  // 7a ── A secret chamber's seal: the cracked wall, as the floor generated it.
  let sealIdx = -1;
  if (want('secret-cracked') || want('secret-crumbling') || want('secret-open')) {
    sealIdx = await page.evaluate(() => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const s = window.__game.state();
      const { tiles, width } = s.levelData.maze;
      const rooms = new Set(s.levelData.deep.rooms);
      // The seal with the longest straight approach: from half a tile away a wall is a third of
      // its texture, and the cracks are what the shot is of.
      let best = null;
      for (const seal of s.levelData.deep.seals) {
        if (tiles[seal] !== 2) continue;
        const sx = seal % width;
        const sy = (seal - sx) / width;
        for (let d = 0; d < 4; d++) {
          if (tiles[(sy + S.DY[d]) * width + sx + S.DX[d]] !== 0 || rooms.has((sy + S.DY[d]) * width + sx + S.DX[d])) continue;
          let n = 0;
          while (n < 4 && tiles[(sy + S.DY[d] * (n + 1)) * width + sx + S.DX[d] * (n + 1)] === 0) n++;
          if (best === null || n > best.n) best = { seal, sx, sy, d, n };
        }
      }
      if (best === null) return -1;
      const back = Math.min(best.n - 0.5, 1.35) + 0.5; // distance from the seal's centre
      S.place(best.sx + 0.5 + S.DX[best.d] * back, best.sy + 0.5 + S.DY[best.d] * back, Math.atan2(-S.DY[best.d], -S.DX[best.d]));
      return best.seal;
    });
  }
  await shot(page, 'secret-cracked', '7 secret chamber', () => {
    const look = window.__stage.lookingAt(3);
    return { ok: look.tile === 2, ...look };
  });
  // 7b ── one real sword blow later.
  if (sealIdx >= 0 && (want('secret-crumbling') || want('secret-open'))) {
    await page.evaluate(() => {
      const S = window.__stage;
      const s = window.__game.state();
      const p = s.player;
      // Step up to the wall: the sword reaches 1.55 tiles.
      const look = S.lookingAt(3);
      p.x = p.px = p.x + Math.cos(p.angle) * Math.max(0, look.d - 0.9);
      p.y = p.py = p.y + Math.sin(p.angle) * Math.max(0, look.d - 0.9);
    });
    await page.evaluate(() => window.__game.input.inject({ pressed: ['attack'] }));
    await sleep(120);
    await page.evaluate(() => window.__game.input.clear());
    await sleep(700);
    // Step BACK off the wall before the shutter. The blow has to be struck from inside the sword's
    // 1.55-tile reach, but at 0.9 tiles one 64-texel wall covers the whole frame and its fracture
    // reads as mud — the shot was a picture of a texture magnified past the scale its detail was
    // drawn for, which is the same mistake as reviewing sprite art at sheet scale, upside down.
    await page.evaluate(() => {
      const p = window.__game.state().player;
      p.x = p.px = p.x - Math.cos(p.angle) * 0.75;
      p.y = p.py = p.y - Math.sin(p.angle) * 0.75;
    });
    await shot(page, 'secret-crumbling', '7 secret chamber', () => {
      const look = window.__stage.lookingAt(3);
      return { ok: look.tile === 4 && look.d > 1.1, ...look };
    }, 160);
    // 7c ── and the second: through, with the hoard in view. Back inside the sword's reach first.
    await page.evaluate(() => {
      const S = window.__stage;
      const p = window.__game.state().player;
      const look = S.lookingAt(3);
      p.x = p.px = p.x + Math.cos(p.angle) * Math.max(0, look.d - 0.9);
      p.y = p.py = p.y + Math.sin(p.angle) * Math.max(0, look.d - 0.9);
    });
    await page.evaluate(() => window.__game.input.inject({ pressed: ['attack'] }));
    await sleep(120);
    await page.evaluate(() => window.__game.input.clear());
    await sleep(900);
    await shot(page, 'secret-open', '7 secret chamber', () => {
      const s = window.__game.state();
      const w = s.levelData.maze.width;
      const rooms = new Set(s.levelData.deep.rooms);
      const p = s.player;
      const loot = s.levelData.items.filter((i) => !i.taken && rooms.has(Math.floor(i.y) * w + Math.floor(i.x)) && Math.hypot(i.x - p.x, i.y - p.y) < 8);
      const look = window.__stage.lookingAt(6);
      return { ok: s.breaks.length > 0 && look.d > 1.2 && loot.length > 0, broken: s.breaks.length, lootOnFloor: loot.map((i) => i.kind), openAhead: look.d };
    }, 1200);
  }
} catch (err) {
  report.errors.push(String((err && err.stack) || err));
  console.error(err);
} finally {
  await browser.close();
}

// A partial run (`--only`) must not erase the full run's evidence: merge by shot name, keeping the
// newest entry for each. The first version overwrote the file, so one re-shot subject left a report
// claiming a single verified shot — and an adversarial reader rightly called the other ten unproven.
const reportPath = path.join(OUT, 'report.json');
if (WANT && fs.existsSync(reportPath)) {
  try {
    const prev = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const byName = new Map((prev.shots || []).map((s) => [s.name, s]));
    for (const s of report.shots) byName.set(s.name, s);
    report.shots = [...byName.values()];
    report.partial = [...WANT];
  } catch {
    // A corrupt previous report is not a reason to lose this run's.
  }
}
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
const failed = report.shots.filter((s) => !s.ok);
console.log(`\n${report.shots.length - failed.length}/${report.shots.length} shots contain their subject; ${report.errors.length} page error(s) → ${path.relative(ROOT, OUT)}`);
for (const e of report.errors.slice(0, 5)) console.log('  error:', e.split('\n')[0]);
process.exit(failed.length > 0 || report.errors.length > 0 ? 1 : 0);
