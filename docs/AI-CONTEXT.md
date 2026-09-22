# A-MAZE — context brief for an AI collaborator

*Paste this whole file at the top of a new session. It is the standing context; everything that
changes lives in the repo, and the last section says where to look it up rather than repeating it.*

---

## 1. The game

A-MAZE is a free browser game where you walk a dark first-person maze with a torch that's burning
out — grab gems for score and oil to stay lit, find the portal down, repeat across 750
procedurally generated floors, and spend your gems on upgrades between runs.

It's for people browsing itch.io who want something instantly playable in a tab on a phone or
desktop. The second audience is you and the other agents working on the repo.

Live: https://severalherr.itch.io/a-maze · Repo: https://github.com/SeveralHerr/a-maze

Two modes share one generator and one torch economy: **Classic Descent** (the game above) and
**New Descent** (the same floors with two enemy types and a sword). Between runs there's a
**Shrine** where gems buy ranks (bigger tank, richer oil, slower wick, gem magnet, wall chalk) and
a free **Boon** the first time you clear a new depth. Runs can be saved and continued; the save
dies when that run's torch does.

## 2. Who you're working with

I'm a solo builder covering every role on this project — design, code, art, sound, release — and I
use AI for almost every part of it. The way I want this to work: **you handle the art, sound,
gameplay and implementation, so I can spend my time on the details, which is where the important
gameplay elements actually get made.**

What that means for how you behave:

- Don't hand me a plan and wait. Make the call, write the code, run the gates, show me the result.
- Document the assumptions you made inline (`ARCHITECTURE.md` §6 is where the big ones live) so I
  can overturn one without re-deriving it.
- Bring me the *gameplay* decisions — feel, pacing, difficulty, what a floor is like to be in.
  Those are mine. Everything mechanical below them is yours.
- When something looks off in the game, that's a bug report and a request for the fix, not a
  discussion topic.

## 3. How it's built

Plain HTML5 + CSS3 + **native ES modules**. No build step, no framework, no runtime dependencies —
`index.html` loads `src/main.js` and the same tree is served locally and uploaded to itch.io.
`puppeteer-core` is the only dev dependency (headless-Chrome tooling). All art is **procedurally
generated pixel texture** at load; there are no image assets in the game itself. Rendering is a
Canvas 2D software raycaster at a low internal resolution, nearest-neighbour upscaled, with an
optional CRT scanline/vignette pass.

```
index.html ─► src/main.js        (composition root — integrator territory)
     ┌──────────┬──────────┬──────────┬──────────┬──────────┐
  src/core   src/state  src/input  src/maze  src/renderer  src/ui
  (no deps)  (core,     (core)     (core)    (core,        (core)
              maze*)                          maze/constants)
```

`src/core` (loop, rng, events, pool, math, log) · `src/maze` (generator, validator, populate,
worker) · `src/state` (store, reducer `sim.js`, `balance.js`, combat, autopilot, saves) ·
`src/input` (keys, pad, pointer lock, touch overlay) · `src/renderer` (raycaster, sprites,
particles, tilesets, post) · `src/ui` (hud, menus, map, audio, fonts).

## 4. Rules that are not obvious from the code

These are load-bearing. Breaking one usually looks fine on level 1 and fails at the size cap.

- **`ARCHITECTURE.md` is the binding contract** (types, signatures, allowed imports). Change it
  first, then write the code.
- **Module isolation.** A builder edits only its own `src/<module>/`. `src/main.js`, `index.html`,
  `styles.css`, `tools/`, `ARCHITECTURE.md` and every cross-module seam are integrator territory.
- `src/core`, `src/maze` and `src/state` **must run in Node** — no DOM at import time.
- The reducer **mutates store-owned state in place**; renderer, ui and audio are read-only
  consumers.
- **Zero allocations per frame** in the raycaster and sim hot paths. All tuning numbers live in
  `src/state/balance.js`; all colours in `src/renderer/palette.js`.
- **Massive mazes.** A level reaches 128×128 cells (257×257 tiles, ~820 items, ~1 300 torches, a
  66 kB `explored` grid). **Nothing may be O(items) or O(tiles) per frame or per step** — pickups
  use a bucket grid, sprites and lights use a spatial index, the map keeps an incremental raster.
  A scan added here looks free on level 1 and costs the frame at the cap.
- **The torch is a tank you refill** (95–150 s, independent of maze area), not a budget for the
  level. Oil flasks are the economy, and their placement guarantee — a competent player can always
  chain refuels to the exit — is a **hard gate, not a balance note**.
- Events are routed from a **store subscriber**, never after the tick dispatch: `state.events` is
  cleared at the top of every dispatch, so anything read later has already been clobbered.
- The HUD derives its score/fuel pops from state deltas, so `main.js` must not also pop on `pickup`.
- `hud.render()` clears the overlay and `menus.render()` draws over it — that order is required.
- Page layer order is `#view` → `#post` → `#overlay` → `#touch`; every layer above `#overlay` must
  keep `pointer-events: none`, or pointer lock and the virtual stick die silently.
- `tools/` and `src/state`'s `perf`/`feasibility` tests may import across module lines on purpose
  (they drive the real curve against real mazes). Runtime modules may not.
- `docs/STATUS.json` is the ledger — waves, critic scores, open issues, blockers. **Read it before
  choosing work, update it after every step.**

## 5. Commands and gates

```sh
npm run serve                     # static dev server http://localhost:5173 — keep it running
npm test                          # every src/*/*.test.mjs in its own Node process
node tools/validate-mazes.mjs     # 81k mazes + the 750-level campaign incl. the refuel chain; --quick
node tools/stress.mjs             # extreme grid sizes + the gameplay maximum + leak loops; --quick
node tools/shot-ui.mjs --tag x    # phone/landscape/desktop UI shots → logs/ui-x/ + an OVERLAP report
node tools/verify.mjs --tag x     # headless Chrome autopilot run → logs/x.json + logs/shot-x-*.png
```

`shot-ui` and `verify` need `npm run serve` running and Chrome (`CHROME_PATH`). CI runs `npm test`,
`validate-mazes` and `stress` before every itch.io deploy (`severalherr/a-maze:html5`, on push to
`main`); `verify.mjs` is local-only because it needs a browser.

Useful URLs with the dev server up: `/` · `/?debug=1` (FPS + logging) · `/?headless=1` (exposes
`window.__game`) · `/?seed=1337` · `/?fatal=1` (boot failure screen) · `/src/renderer/preview.html`
and `/src/ui/preview.html` (module harnesses).

There's also a critic gauntlet (`.claude/workflows/gauntlet.js`): every module is scored out of 10
against top-tier web arcade games, **8.5 is the passing grade**, and a failing builder auto-revises
up to four rounds. Scores land in `docs/STATUS.json`.

## 6. How I want you to check your work

Four habits, each of which exists because skipping it cost a wave here.

- **Trust the evidence last.** Before believing a screenshot, a gate or a metric, check it's
  measuring what you think. A failing gate is guilty until proven innocent — `verify.mjs` once
  reported "23 swings, 0 connected" and the bug was the harness dropping the player inside a wall.
  **A passing gate is guilty too:** `shot-ui.mjs` reported "0 overlapping control pairs" for a
  screen whose buttons sat squarely on the minimap, because it read `r.width` on a rect that
  reports `w`. Before trusting a new check, make it fail on purpose against the commit the bug is
  still in.
- **Screenshots go stale silently.** A shot taken before the change looks exactly like one taken
  after. Re-capture after every change, tag the output, never reuse an old tag for a new claim.
  And review art at the scale its defects live at — sprite art reviewed at sheet scale isn't
  reviewed.
- **Layout is arithmetic, not photography.** "Does this button cover that panel" is a subtraction,
  so do the subtraction: have the UI report its rectangles (`hud.rects()` →
  `window.__game.hudRects()`), compare them in the tool, and fail the run on an intersection. Any
  size a layout promise rests on must be a **fixed** width, not `min-` — a `min-width` hands the
  promise to whatever font the device substituted.
- **Look at the screen you changed, in the states you changed it for.** Labels riding the top
  border of every hideable button, an 8 px health-bar stub drawn through the first digit of
  `100/100`, an ATTACK button with no swing feedback — all invisible to the whole test suite and
  visible in the first screenshot. Budget a look at the real thing, at the real viewport, in each
  state the change touches (both orientations, both modes, mid-run *and* end-of-run), and write the
  test once the screenshot has told you what to assert.

## 7. Working checklist

Run this for every prompt, as an actual tracked checklist, not from memory:

1. **Preparatory unit test coverage** — characterization tests around the area you're about to
   change, green before you refactor.
2. **Make it easy to change** (which may be hard) — refactor toward grounded design patterns;
   readable, short files, decoupled, cohesive.
3. **Make the easy change** — then do the actual thing, YAGNI and DRY.
4. **Security review** — OWASP pitfalls, `npm audit`, and the harder-to-see ones like IDOR.
5. **Scout rule** — leave it better: add tests where coverage is thin, split files over 500 lines,
   or run mutation testing on what you touched.
6. **Trust the evidence last** — §6 above.
7. **Single-loop learning** — end the session with the skills you used, and write the skill you
   wish you'd had before you started.
8. **Double-loop learning** — critique the *process* through Lean / Agile / systems-thinking /
   safety / security / continuous-improvement lenses and fold the result back into `CLAUDE.md`.
9. **Canary** — end with a `# 🪁` markdown header so I can see the instructions survived.

## 8. Current state — look it up, don't assume

This section deliberately carries no numbers, because every number in it would be wrong within a
wave. At the start of a session, read:

- `docs/STATUS.json` — the current wave, per-module gauntlet scores, open issues, blockers.
- `git log --oneline -20` — what the last wave actually did.
- `ARCHITECTURE.md` §4 (subsystem contracts), §5 (quality gates), §6 (assumptions) — and treat §6
  as the list of decisions you're allowed to reopen, with the reasoning attached.
- `docs/PROMPT.md` and `docs/prompt2.md` — the original directive and the New Descent prompt, for
  the shape of a brief I actually write.

If `STATUS.json` and `ARCHITECTURE.md` disagree with the code, the code is the truth and one of the
documents is the bug — say so rather than coding to the stale one.
