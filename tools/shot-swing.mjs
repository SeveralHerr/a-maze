// Frame-by-frame harness for the player's swing (ARCHITECTURE.md §4.11).
//
// `shot-deep.mjs` photographs the swing three times — one frame per phase — and three stills cannot
// answer the questions an ANIMATION raises: does a pose hold too long, does the card teleport
// between two steps, does the trail come off the point on every frame or only the one that was
// photographed, and does a swing that CONNECTS look any different from one that hits air. This
// walks the whole 0.44 s cycle at the sim's own 60 Hz and shoots every step, twice: once whiffing,
// once landing on a crawler.
//
//   node tools/shot-swing.mjs --tag r1 [--seed 0xa11a2e] [--only hit|miss]
//
// Writes logs/swing-<tag>/{miss,hit}-NN.png plus a -crop-NN.png of the weapon quadrant, and report.json
// carrying the per-step measurements the round's gates are written against.
//
// Needs `npm run serve` running and a Chrome/Edge binary (CHROME_PATH overrides).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import puppeteer from 'puppeteer-core';

import { COMBAT } from '../src/state/balance.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const TAG = arg('tag', 'swing');
const SEED = Number(arg('seed', String(0xa11a2e)));
const URL_BASE = arg('url', 'http://localhost:5173');
const ONLY = arg('only', null);
/**
 * Runs this tool knows.
 *
 * `bite` and `whiff` are the SAME scene — a crawler in reach, the camera fixed — and differ only in
 * the pinned `attack.hits`. That is what isolates the card: the card reads `hits` and nothing else
 * about the result, so the pair holds the world still and moves only the weapon. `hit` and `miss`
 * do not form such a pair (one has a creature in the frame and the other does not), and a
 * whole-frame difference between those two is 28-37% of pixels almost none of which is the sword.
 */
const RUNS = Object.freeze([
  { name: 'miss', target: false, hits: null },
  { name: 'hit', target: true, hits: null },
  // The card-isolation pair: an EMPTY corridor, pinned to `hits` 0 and 1. Nothing else in the frame
  // can move, so every changed pixel is the weapon.
  //
  // With a creature present the pair is contaminated twice over — it stands in the crop, and pinning
  // `hits` makes the sim re-resolve the strike every frame, so it also flashes white and takes
  // knockback. Measured: 6.4% of pixels still differed at steps 17 and 20, where the recoil has
  // provably let go (`BITE_SECONDS` is 0.08 s and those steps are at 0.100 and 0.150), against a
  // 0.01% noise floor on a genuinely identical scene. That residue was entirely the crawler.
  //
  // An empty corridor is not a contrived state: `resolveSwing` sets `hits = 1` for a blade that
  // bites a WALL when it found no creature, so this pair is a swing into stone against a swing
  // through air — both of which a player does constantly.
  { name: 'solo-whiff', target: false, hits: 0 },
  { name: 'solo-bite', target: false, hits: 1 },
]);
const OUT = path.join(ROOT, 'logs', `swing-${TAG}`);
fs.mkdirSync(OUT, { recursive: true });

const VIEWPORT = { width: 1280, height: 720, deviceScaleFactor: 1 };
/** The weapon quadrant, cropped out of every step so the swing can be read at a useful scale. */
const CROP_W = 620;
const CROP_H = 380;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const env = process.env.CHROME_PATH;
  if (env && fs.existsSync(env)) return env;
  const guesses = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const g of guesses) if (fs.existsSync(g)) return g;
  throw new Error('no Chrome found; set CHROME_PATH');
}

async function waitFor(page, fn, timeout, what) {
  const t0 = Date.now();
  for (;;) {
    if (await page.evaluate(fn)) return;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(60);
  }
}

/**
 * The swing's timeline, at the sim's own step rate.
 *
 * Derived from `COMBAT.SWING` rather than transcribed: a hand-typed list of times is a copy of the
 * balance file that stops describing it the moment a phase length moves, and the drift lands in the
 * step nobody re-typed.
 * @returns {{i:number, st:number, t:number, phase:number}[]}
 */
function timeline() {
  const S = COMBAT.SWING;
  const DT = 1 / 60;
  const steps = [];
  for (const [st, len] of [[1, S.WIND_UP], [2, S.STRIKE], [3, S.RECOVER]]) {
    for (let k = 0; k * DT < len; k++) steps.push({ i: steps.length, st, t: k * DT, phase: (k * DT) / len });
  }
  return steps;
}

// ─── Stage ───────────────────────────────────────────────────────────────────────────────────

/** Installed into the page: the same corridor/pin helpers `shot-deep.mjs` uses, kept minimal. */
function installStage() {
  const DX = [1, 0, -1, 0];
  const DY = [0, 1, 0, -1];
  const S = {
    st: () => window.__game.state(),
    /** The longest straight corridor run on this floor, so the camera has something to look down. */
    corridor(minRun) {
      const s = S.st();
      const { tiles, width, height } = s.levelData.maze;
      let best = null;
      for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
          if (tiles[y * width + x] !== 0) continue;
          for (let d = 0; d < 4; d++) {
            let n = 0;
            while (n < 24 && tiles[(y + DY[d] * (n + 1)) * width + (x + DX[d] * (n + 1))] === 0) n++;
            if (n >= minRun && (!best || n > best.n)) best = { x, y, d, n };
          }
        }
      }
      return best;
    },
    place(x, y, angle) {
      const p = S.st().player;
      p.x = p.px = x;
      p.y = p.py = y;
      p.angle = p.pangle = angle;
      p.vx = p.vy = 0;
      p.shake = 0;
    },
    steady() {
      const s = S.st();
      if (s.run.fuel < s.run.fuelMax * 0.5) s.run.fuel = s.run.fuelMax;
      s.run.hp = s.run.hpMax;
      s.run.iframes = 0;
      s.run.torchStolen = false;
      if (s.settings) s.settings.mapMode = 'off';
    },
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
    summon(i, kind, x, y, hp, extra) {
      const e = S.st().enemies[i];
      Object.assign(
        e,
        { kind, x, y, px: x, py: y, hp, hpMax: hp, st: 0, t: 0, cool: 0, awake: false, hurt: 0, hunt: 0, poise: 0, kx: 0, ky: 0, kt: 0, prey: -1, carry: false, back: -1, damage: 1, lkx: x, lky: y, angle: 0 },
        extra || {},
      );
      return e;
    },
    /**
     * Hold the sword at one point of its swing across the shutter (see shot-deep.mjs `pin`).
     *
     * It pins on every animation frame, and the SIM still steps between them — so by the moment the
     * renderer reads `attack.t` it is the pinned value plus up to one 1/60 s step. That is
     * invisible in the middle of a phase and decisive at its edge: the first run of this tool
     * reported `smear = 0` for `miss-16` and `smear = 746` for `hit-16` at the *same* `(st, t)`,
     * because 0.0833 s into a 0.26 s recovery is phase 0.320 and one step later is 0.385 — the far
     * side of the trail window's 0.35. Neither number was wrong; they were readings of two
     * different frames, and the pictures beside them disagreed with the numbers accordingly.
     *
     * So every row reports the `t` that was ACTUALLY in effect, and one that drifted says so
     * instead of looking authoritative. A harness that cannot hold its subject still has to admit
     * which frame it caught.
     */
    pin(st, t, hits) {
      S.unpin();
      const tick = () => {
        const a = S.st().attack;
        if (a) {
          a.st = st;
          a.t = t;
          a.buffer = 0;
          // `hits` pinned too, when the caller asks. The card reads exactly this field and nothing
          // else about the result (§4.11), so forcing it photographs precisely the state the sim
          // produces on a landed blow — while the WORLD is held identical. That is the only way to
          // isolate the card: with a crawler standing in the frame, a whole-frame difference
          // between a connecting run and a whiffing one is 28-37% of pixels and almost all of it is
          // the creature, not the weapon.
          if (hits !== undefined && hits !== null) a.hits = hits;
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

function provenance() {
  const git = (a) => {
    try {
      return execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  };
  return { commit: git(['rev-parse', '--short', 'HEAD']), dirty: git(['status', '--porcelain']) !== '' };
}

const STEPS = timeline();
const { commit, dirty } = provenance();
const report = { tag: TAG, seed: SEED, commit, dirty, capturedAt: new Date().toISOString(), runs: {}, errors: [] };

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu-vsync', '--autoplay-policy=no-user-gesture-required'],
});

let failures = 0;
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
  await page.evaluate((s) => window.__game.dispatch({ type: 'newGame', seed: s, mode: 'combat' }), SEED);
  await waitFor(page, () => window.__game.state().phase === 'playing', 30000, 'playing (floor 1)');
  for (const floor of [2, 3]) {
    await page.evaluate(() => {
      window.__game.dispatch({ type: 'debugWin' });
      window.__game.dispatch({ type: 'nextLevel' });
    });
    await waitFor(page, () => window.__game.state().phase === 'playing', 30000, `playing (floor ${floor})`);
  }
  await page.evaluate(installStage);

  for (const spec of RUNS) {
    const run = spec.name;
    if (ONLY && !ONLY.split(',').includes(run)) continue;
    const rows = [];
    // Stage once per run: the camera and the target do not move between steps, so anything that
    // differs between two frames is the ANIMATION and nothing else.
    const setup = await page.evaluate((withTarget) => {
      const S = window.__stage;
      S.steady();
      S.clear();
      const c = S.corridor(6);
      if (!c) return { ok: false, why: 'no corridor' };
      const a = Math.atan2(S.DY[c.d], S.DX[c.d]);
      S.place(c.x + 0.5, c.y + 0.5, a);
      let e = null;
      if (withTarget) {
        e = S.summon(0, 'crawler', c.x + 0.5 + S.DX[c.d] * 1.35, c.y + 0.5 + S.DY[c.d] * 1.35, 9999, {
          st: 1,
          awake: true,
          cool: 99,
          angle: a + Math.PI,
        });
      }
      window.__game.state().run.iframes = 5;
      return { ok: true, run: c.n, target: e ? { x: +e.x.toFixed(2), y: +e.y.toFixed(2) } : null };
    }, spec.target);
    if (!setup.ok) throw new Error(`could not stage the ${run} run: ${setup.why}`);

    for (const s of STEPS) {
      await page.evaluate((v) => {
        window.__stage.pin(v.st, v.t, v.hits);
      }, { ...s, hits: spec.hits });
      await sleep(140);
      const m = await page.evaluate(() => {
        const g = window.__game;
        const st = g.renderStats();
        const s2 = g.state();
        return {
          poseDrawn: st.weapon,
          smear: st.smear,
          particles: st.particles,
          shake: +(s2.player.shake || 0).toFixed(3),
          hitStop: +((s2.sim && s2.sim.hitStop) || 0).toFixed(3),
          atkSt: s2.attack ? s2.attack.st : -1,
          // What the renderer actually saw, not what the pin asked for (see `pin`).
          atkT: s2.attack ? +s2.attack.t.toFixed(4) : -1,
          hits: s2.attack ? s2.attack.hits | 0 : -1,
        };
      });
      const nn = String(s.i).padStart(2, '0');
      const file = path.join(OUT, `${run}-${nn}.png`);
      await page.screenshot({ path: file });
      // …and the weapon quadrant on its own, under the SAME pin. A crop taken in a second pass is a
      // crop of a frame that was staged again, and "the same pin twice" is an assumption about the
      // flame flicker, the bob and the shake that none of them honour.
      await page.screenshot({
        path: path.join(OUT, `${run}-crop-${nn}.png`),
        clip: { x: VIEWPORT.width - CROP_W, y: VIEWPORT.height - CROP_H, width: CROP_W, height: CROP_H },
      });
      // A step's frame is evidence only if the sword reached the framebuffer in the phase the step
      // is named for: a -1 means no sword was blitted, and a phase that has moved on means the pin
      // lost the race and the picture is of some other moment.
      const ok = m.poseDrawn >= 0 && m.atkSt === s.st;
      if (!ok) failures++;
      rows.push({ ...s, ...m, ok, file: path.basename(file) });
      // A row whose `atkT` drifted more than half a step off the pin sat near a phase edge, and its
      // smear reading belongs to a frame the picture may not be of. Flagged, never silent.
      const drift = Math.abs(m.atkT - s.t) > 1 / 120 ? ` DRIFT(t=${m.atkT})` : '';
      process.stdout.write(
        `[${ok ? ' ok ' : 'FAIL'}] ${run}-${String(s.i).padStart(2, '0')} st=${s.st} t=${s.t.toFixed(4)} pose=${m.poseDrawn} smear=${m.smear} shake=${m.shake}${drift}\n`,
      );
    }
    await page.evaluate(() => window.__stage.unpin());
    report.runs[run] = rows;

    // Reset the sword between runs so the next staging starts from a known state.
    await page.evaluate(() => {
      const a = window.__game.state().attack;
      if (a) {
        a.st = 0;
        a.t = 0;
        a.buffer = 0;
        a.hits = 0;
      }
    });
  }
} catch (e) {
  report.errors.push(String((e && e.stack) || e));
  failures++;
  console.error(String((e && e.message) || e));
} finally {
  await browser.close();
}

fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
const total = Object.values(report.runs).reduce((n, r) => n + r.length, 0);
console.log(`\n${total - failures}/${total} steps contain their subject; ${report.errors.length} page error(s) → ${path.relative(ROOT, OUT)}`);
process.exit(failures > 0 || report.errors.length > 0 ? 1 : 0);
