// Lay a folder of PNGs out as one contact sheet, in filename order, captioned with the index.
// A folder of stills is not an animation; a sheet in swing order is the only way to see the timing
// defects (a pose held twice as long as its neighbours, a card that teleports between two steps).
//
//   node tools/sheet.mjs --dir logs/swing-r1 --match "miss-crop-" --cols 6 --out logs/swing-r1/sheet-miss.png
//
// Composes in a headless Chrome canvas — the repo already needs one for the shot tools, and a
// hand-rolled PNG *decoder* is a lot of code to own for a review aid.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const DIR = path.resolve(ROOT, arg('dir', 'logs'));
const MATCH = arg('match', '');
const COLS = Math.max(1, Number(arg('cols', '6')) | 0);
const SCALE = Number(arg('scale', '0.5'));
const OUT = path.resolve(ROOT, arg('out', path.join(DIR, 'sheet.png')));
/**
 * `--strip`: one seamless row, no padding, no captions, no borders — a sprite sheet for CSS
 * `background-position` animation rather than a contact sheet for a human to read. The two want
 * opposite things (a reviewer needs the labels; an animation needs the frames to abut exactly), so
 * it is a flag on the same composition rather than a second tool that would drift from this one.
 */
const STRIP = args.includes('--strip');

function findChrome() {
  const env = process.env.CHROME_PATH;
  if (env && fs.existsSync(env)) return env;
  for (const g of [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
  ]) if (fs.existsSync(g)) return g;
  throw new Error('no Chrome found; set CHROME_PATH');
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.png') && f.includes(MATCH) && !f.startsWith('sheet')).sort();
if (files.length === 0) throw new Error(`no PNGs matching "${MATCH}" in ${DIR}`);
const imgs = files.map((f) => ({ name: f, data: 'data:image/png;base64,' + fs.readFileSync(path.join(DIR, f)).toString('base64') }));

const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 800, height: 600 });
  const size = await page.evaluate(async (payload) => {
    const { imgs, cols, scale, strip } = payload;
    const loaded = await Promise.all(imgs.map((o) => new Promise((res) => {
      const im = new Image();
      im.onload = () => res({ im, name: o.name });
      im.src = o.data;
    })));
    const cw = Math.round(loaded[0].im.width * scale);
    const ch = Math.round(loaded[0].im.height * scale);
    const pad = strip ? 0 : 3;
    const cap = strip ? 0 : 16;
    const rows = strip ? 1 : Math.ceil(loaded.length / cols);
    const perRow = strip ? loaded.length : cols;
    const cv = document.createElement('canvas');
    cv.width = perRow * (cw + pad) + pad;
    cv.height = rows * (ch + cap + pad) + pad;
    const g = cv.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.fillStyle = '#14141c';
    g.fillRect(0, 0, cv.width, cv.height);
    g.font = '12px monospace';
    loaded.forEach((o, k) => {
      const x = pad + (k % perRow) * (cw + pad);
      const y = pad + ((k / perRow) | 0) * (ch + cap + pad);
      if (!strip) {
        g.fillStyle = '#ffd479';
        g.fillText(o.name.replace(/\.png$/, ''), x + 2, y + 12);
      }
      g.drawImage(o.im, x, y + cap, cw, ch);
      if (!strip) {
        g.strokeStyle = '#3a3a4a';
        g.strokeRect(x + 0.5, y + cap + 0.5, cw - 1, ch - 1);
      }
    });
    document.body.style.margin = '0';
    document.body.appendChild(cv);
    return { w: cv.width, h: cv.height };
  }, { imgs, cols: COLS, scale: SCALE, strip: STRIP });
  await page.setViewport({ width: size.w, height: size.h });
  await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: size.w, height: size.h } });
  console.log(`${files.length} frames → ${path.relative(ROOT, OUT)} (${size.w}x${size.h})${STRIP ? ` — frame ${size.w / files.length}x${size.h}` : ''}`);
} finally {
  await browser.close();
}
