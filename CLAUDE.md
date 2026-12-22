# CLAUDE.md

Guidance for Claude Code working in this repository.

## What this is
"A-MAZE": a retro torch-lit first-person raycaster maze crawler in plain HTML/CSS + native ES
modules. No build step, no framework, no runtime dependencies (`puppeteer-core` is a dev-only
tool dependency). `index.html` loads `src/main.js`. Deployed to itch.io
(`severalherr/a-maze:html5`) by `.github/workflows/deploy-to-itchio.yml` on push to `main`.

## Commands
```sh
npm run serve                     # static dev server http://localhost:5173 — keep it running
npm test                          # every src/*/*.test.mjs in its own Node process (904 tests in 50 files)
npm run typecheck                 # tsc -p over src/state, src/input, src/renderer, src/ui (JSDoc
                                  #   contracts are enforced; each module also gates it in a test)
node tools/validate-mazes.mjs     # 81k mazes + the 750-level campaign incl. the refuel chain; --quick
node tools/stress.mjs             # extreme grid sizes + the gameplay maximum + leak loops; --quick
node tools/shot-ui.mjs --tag x     # phone/landscape/desktop UI shots → logs/ui-x/ + an OVERLAP report
                                  #   --desktop adds the 1280x720 set; --only play,slain,… narrows it
                                  #   needs `npm run serve` running and Chrome (CHROME_PATH)
node tools/verify.mjs --tag x     # headless Chrome autopilot run → logs/x.json + logs/shot-x-*.png
                                  #   descends to the size cap and drives it for 60s (~8 min total)
                                  #   needs `npm run serve` running and Chrome (CHROME_PATH)
                                  #   --seed N --soak 20 --fps 5 --url ... --keep-open
```
`/tools/embed.html` (dev-server only, never deployed) frames the game the way itch.io does — the
one place a **framed-only** defect is reproducible locally. The frame is cross-site on purpose, so
read `document.hasFocus()` in the frame's own devtools context, not through `contentDocument`,
and count `keydown`s delivered to the frame; do not trust a screenshot, and check
`document.visibilityState` before believing anything about timers, rAF or fullscreen there.
Useful URLs while the dev server is up:
`/` · `/?debug=1` (FPS + logging) · `/?headless=1` (exposes `window.__game`) · `/?seed=1337`
(pins the run seed) · `/?fatal=1` (shows the boot failure screen) · `/src/renderer/preview.html`
and `/src/ui/preview.html` (module harnesses).

## Rules that are not obvious from the code
- `ARCHITECTURE.md` is the binding contract (types, signatures, allowed imports). Change it first, then code.
- **Module isolation:** a builder edits only its own `src/<module>/`. `src/main.js`, `index.html`, `styles.css`, `tools/`, `ARCHITECTURE.md` and cross-module seams are integrator territory.
- **One working tree, several builders.** Parallel builders share this checkout, so another agent's
  `git stash`/`git reset` can wipe your uncommitted work without warning — it happened in the state
  wave, and the tell is `git status` not listing a file you just edited. Copy your folder to the
  scratchpad before any long editing run, recover with `git checkout stash@{0} -- src/<yours>/`
  (your folder only — the stash holds everyone's work), and **never** restore a scripted mutation
  with `git checkout`: read the file into memory and write the original back in a `finally`.
  Perf and browser gates measure the machine, not the code, while other builders are running:
  check the load before believing a timing failure. Skill: `shared-worktree-guard`.
  **A STATUS note can outlive the diff it describes, and then it lies.** Iteration 37 opened with
  `openIssues` reporting three red tests in `raycaster.test.mjs` "against the uncommitted sword-smear
  work already in this tree (347 lines)". That work was gone — not in HEAD, not in any of the five
  `.claude/worktrees`, not in either stash (both `WIP on main` at an older commit). Only
  `pickaxe.js` and `enemies.test.mjs` survived; the two `raycaster` files were back at HEAD. The
  note was the *last trace* of a lost change. So: before acting on an `openIssues` entry that names
  uncommitted work, **check the work is still there** (`git status`, the worktrees, the stashes),
  and when it is not, say so in the entry rather than deleting it — that sentence is the only
  evidence the loss happened.
  Corollary, and the reason the rule exists: the defect that work had found was re-found from the
  picture an iteration later and cost the same effort twice. **Committing is the cheapest possible
  backup.** Commit behind green gates as soon as a piece stands on its own, not at the end.
- `src/core`, `src/maze`, `src/state` must run in Node (no DOM at import time).
- The reducer mutates store-owned state in place; renderer/ui/audio are read-only consumers.
- Zero allocations per frame in the raycaster and sim hot paths; all tuning numbers live in `src/state/balance.js`; all colours in `src/renderer/palette.js`.
- **Massive mazes:** a level is up to 128×128 cells (257×257 tiles, ~820 items, ~1 300 torches, a
  66 kB `explored` grid). **Nothing may be O(items) or O(tiles) per frame or per step** — pickups
  use a bucket grid, sprites and lights use a spatial index, the map keeps an incremental raster.
  A scan added here looks free on level 1 and costs the frame at the cap.
- The torch is a **tank you refill** (95–150 s, independent of maze area), not a budget for the
  level; oil flasks are the economy and their placement guarantee is a hard gate, not a balance note.
- `tools/` and `src/state`'s `perf`/`feasibility` tests may import across module lines (they drive
  the real curve against real mazes on purpose); runtime modules may not.
- `?headless=1` exposes `window.__game` for tools; `?debug=1` shows FPS/logs.
- Events are routed from a **store subscriber**, never after the tick dispatch: `state.events` is
  cleared at the top of every dispatch, so anything read later has already been clobbered.
- The HUD derives its score/fuel pops from state deltas, so main.js must not also pop on `pickup`.
- `hud.render()` clears the overlay and `menus.render()` draws over it — that order is required.
- Page layer order is `#view` → `#post` → `#overlay` → `#touch`; every layer above `#overlay` must
  keep `pointer-events: none` or pointer lock and the virtual stick die silently.
- CI runs `npm test`, `validate-mazes` and `stress` before every itch.io deploy; `verify.mjs` is
  local-only (it needs a browser and the dev server).
- `docs/STATUS.json` records waves, critic scores, open issues and blockers — read it before choosing work, update it after every step.


# Agent Instructions
Always create the below checklist for every prompt:

## Checklist Manifesto
Always use your checklist or todo list tool to track items. Do not leave it to chance that you will remember later.
Immediately before implementing any prompts set up the following tasks as a checklist.
- Preparatory Unit Test Coverage
- Make it easy to change (which may be hard) (refactoring)
- Make the easy change
- Security Review
- Scout Rule
- Trust the Evidence Last
- Single Loop Learning
- Double Loop Learning
- Canary

## Preparatory Unit Test Coverage
Ensure the area that will be changed has approrpriate characterization tests making it safe to refactor.
Ensure characterization tests pass before starting any refactoring. 

## Make it easy to change (which may be hard)
Refactor to common computer science grounded design patterns.
The resulting code should be easy to read, limited in file length, appropriately decoupled, and cohesive.

## Make the easy change
Complete the prompt considering YAGNI and DRY concepts in software development. 

## Security Review
Evaluate for common OWASP pitfalls.
Run automated audits like pip audit, npm audit and correct package issues.
Evaluate for harder to detect problems with the system such as IDOR vulnerabilities.

## Scout Rule
Always leave the code better than you found it. Perform one of the following in priority order each time a prompt leads you to this area of the code.
- Evaluate Code Coverage and add more complete tests
- File length gate, reduce the file length of the files when over 500 lines by refactoring
- Mutation testing, use a analysis tool to perform mutant hunting on the modified files. For example Cosmic Ray in Python or Striker in Angular.

## Trust the Evidence Last
Before believing what a screenshot, a gate or a metric says, check that it is measuring what
you think. Three ways this has actually gone wrong here:
- **A failing gate is guilty until proven innocent.** `verify.mjs`'s combat phase reported
  "23 swings, 0 connected, 0 wakes" and that read as a combat bug; it was the harness dropping
  the player inside a wall. Suspect the harness before the code, especially a harness you just
  wrote.
- **Screenshots go stale silently.** A shot taken before the change it is evidence for looks
  exactly like one taken after. Re-capture after every change, tag the output, and never reuse
  an older tag to illustrate a newer claim.
- **Look at the artefact at the scale its defects live at.** Sprite art reviewed at sheet scale
  is not reviewed; see the `pixel-art-texel-review` skill.
- **A screenshot of a gated feature shows the gate, not the feature.** All four of `verify.mjs`'s
  map shots — `fullmap`, `minimap`, `cap-map-full-explored`, `cap-map-corner-explored` — had never
  once contained a map. The harness set `mapMode` and even filled the `explored` grid by hand, but
  the map is gated on `run.mapFound` (§4.8) and the autopilot rarely finds the scroll, so every
  shot was a picture of a corridor. Four names promised evidence that could not exist. When you
  stage a screenshot, stage **every** precondition the feature is behind, and confirm the artefact
  actually contains the subject — a shot named for a thing is not a shot of it.
- **An allow-list that matches nothing is armed, not inert.** A suppression written to "stop
  matching once the contract lands" does exactly that — and then silently re-arms if the contract
  regresses, turning a red test green with a diagnostic nobody reads. When the gap it named is
  closed, delete it in the same change.
- **A PASSING gate is guilty too.** `tools/shot-ui.mjs`'s first run reported "0 overlapping
  control pair(s)" for a screen whose buttons were sitting squarely on the minimap: it read
  `r.width` on a rect that reports `w`. A green result from a gate you have never seen go red is
  not evidence. Before trusting a new check, make it fail on purpose — run it against the commit
  the bug is still in.
- **An average cannot answer a threshold question.** `FUEL.LOW_FRACTION` was set twice against the
  *mean* lowest tank and the alarm fired zero times in a whole descent; a reviewer's suggested 0.45
  was reasoned the same way and would have fired on the early floors the curve promises are
  generous. Both died the moment `feasibility.test.mjs` printed the per-run **spread**
  (early 0.388–0.810, deep 0.284–0.645). A threshold is crossed by individuals, so tune it against
  min/max per run, report hit rate as *runs that saw it / runs*, and assert both promises — fires
  where it must, silent where it must be. Skill: `threshold-from-tails`.
- **A deleted assertion IS the root cause.** The guard for that alarm had existed and was removed
  with the note "the easier curve was accepted", which is exactly why the regression was silent for
  two waves. When a gate is in the way, the question is whether the promise still holds — not
  whether the line can go. Restore a deleted guard before fixing the value it guarded.
- **A gate must read the thing it guards, not a copy of it.** A hand-written list of constants,
  files or union members beside the real one is decoration: the drift arrives in the member nobody
  transcribed. Derive the list from the export or the directory, and add a **floor** assertion
  (`>= 4`, never `=== 6`) so an extraction that silently matches nothing fails instead of passing
  vacuously. Deriving the FUEL list this way immediately exposed a regex bug the hand-written list
  had hidden. Skill: `contract-derived-gates`.

- **A number SOLVED from a model is not a number measured off the artefact.** The sword's
  motion trail was stroked along a tip table that was honestly derived per pose — and for
  three of the four cut poses that derivation puts the point at x −6 to −12 on a
  64-texel card. The art has the blade clipped there; the table describes a sword that was
  never drawn, and a 16-texel error is 48 screen pixels, which is exactly the distance at
  which a trail stops reading as a trail. Wherever a later stage crops, rounds, clamps or
  rasterises, the number has to come from AFTER that stage — and the gate needs two
  assertions, because "in range" passes for a value clamped to the edge. The second one is
  "on a texel the art actually drew". Skill: `measure-the-artefact-not-the-model`.
- **"It looks like a bottle" is a claim about a SHAPE, and a shape can be measured.** Three
  passes at the spiked wall produced bottles, then funnels, then bells — each defensible
  texel by texel, each resembling a different container — because "reads as X" is about
  silhouette semantics and colour passes do not touch those. Name the wrong reading, list
  the geometric properties that make it available (a vertical axis, a horizontal line
  underneath, no offset shadow), and gate each one. The fix that worked was structural, not
  cosmetic: nothing pours out of a spike leaning 27° off plumb. Skill: `silhouette-reads-as`.
- **The same staging bug in two shots is a missing rule, not two mistakes.** A camera parked
  inside `PICKUP_RADIUS` collects the item and the HUD pops the score across the middle of
  the world band — exactly where every subject is. It was fixed in the pickaxe shot and
  reappeared in the dig shot the same afternoon. Two shots each solving it for themselves is
  how it comes back a third time; the rule belongs in the staging helper (`S.place` now backs
  off down the sight line), where it is impossible to forget.
- **A subject check computed before a wait is a check of a scene that no longer exists.**
  Sampling the dread heartbeat for 1.6 s gave an awake Gorger 1.6 s to charge, and the
  picture that came back was the inside of its mouth — and it PASSED, because the check had
  run at staging time and been cached. Whatever a shot waits for, HOLD the subject across
  the wait and evaluate every clause of the claim in the `after` callback, at the shutter.
- **A shot that cannot be staged cleanly is not a shot.** When no legal camera position
  existed, the honest move was to report FAILED and find out why — which is how the pickaxe
  shot was discovered to have been standing inside a still-sealed chamber, a place no player
  can be, for its entire existence. Staging that quietly settles for a contaminated frame
  turns a structural impossibility into a picture nobody questions.

- **A measurement over a region returns a number whatever is in the region.** "The cast shadow sits
  at x 31.7 and the steel at 31.6" was true, and the bucket it measured was 366 texels of shadow
  against 498 of untouched seam, 120 of course feather and 84 of socket bruise — the subject was
  outvoted two to one, and the assertion had passed only for as long as the effect was strong
  enough to win anyway. Name everything else that lands in the bucket BEFORE reading the number,
  and sanity-check the order of magnitude: a flame is not 230x another flame in the same room
  (413 against 96334 was counting how far a sconce's LIGHT reaches, not how big its fire is).
  Skill: `gate-reads-the-subject`.
- **A threshold is a claim about what is ACHIEVABLE, not about what was wrong.** "Under 16% of a
  spike's steel may be the ramp's darkest step" was picked because the art shipped at 38%. A spike
  is 63 texels, so one outline column already costs a quarter of it and no outlined shape that size
  could ever have passed. Re-derive in the units the thing is built from — a line is one texel per
  row, two lines are two — and the rule survives the art being re-laid. Skill:
  `threshold-from-the-possible`.
- **Two gates that trade are one design decision, not two numbers.** A pickup had to stay legible
  on a dark floor and the same tool in the hand had to not out-shine the sword, and both read one
  material list: every step that satisfied one broke the other. The tell is alternating failures as
  a single constant moves. The answer was not a compromise value, it was that an icon read across a
  room and a tool held in front of a torch are two jobs — split only what the claims disagree
  about, and share the rest.
- **A floor catches a DISAPPEARANCE; it does not pin a past size.** `smearPixels > 300` was set
  when the trail was a six-texel slab, and fired the moment the trail was deliberately thinned to a
  ribbon. After making anything legitimately smaller, dimmer or rarer, go and look at the floors
  that were set against its old size.
- **Report the findings that MEASURING killed.** Four of this pass's thirteen candidate defects
  died on contact with a number — a flash said to wash out contrast that raises it (sd 25.4 to
  36.5), a dungeon said not to darken that halves (48.1 to 27.6), dust said to be drawn from the
  gem palette that was a gem lying on the floor, and a merged pair of spikes that was an artefact
  of running the blob finder over real masonry. Writing them down is the difference between nine
  changes and thirteen, four of which would have been wrong.
- **A separation written as a comment is not a separation.** `p.drift = … // never two on top of
  each other` was multiplied by `t` at draw time, so the spread was exactly 0 on the one frame
  where two pops are born together — which is an ordinary frame, because a gem pays score and a
  flask pays fuel in the same step. Two tells, both readable without running anything: the
  separation term is scaled by a quantity that starts at zero, and the promise is asserted in prose
  rather than in a test. Find the monotone quantity the animation already has (here the rise curve
  is **concave**, so a younger element always moves faster than an older one) and place each new
  element against the current position of the last — then the gap can only widen, for every delay,
  not just the ones you swept. Skill: `separate-by-invariant`.
- **A mirror of someone else's layout must mirror ALL of it.** `TOUCH_DECK_CSS_H` copied four
  numbers out of `src/input`'s `DECK` and missed the fifth, which lives in `styles.css`
  (`.amaze-touch-deck { margin-bottom: 8px }`) — so the full map's legend sat 8 px *inside* the MAP
  and PAUSE buttons at 320×480 and cleared them by exactly 1 px at the iPhone SE size the touch
  tests name as supported. The seam comment said a mirror "a few pixels low costs clearance, not
  correctness"; it cost correctness. Derive every part from the files that own them (a test may
  import `DECK` and regex the CSS rule — ARCHITECTURE.md §2 sanctions exactly this) instead of
  transcribing the sum.
- **A viewport list that has no short phone has not tested short phones.** Adding 320×568 and
  320×480 to `VIEWPORTS` turned three green tests red on the first run: a tagline printed across
  the top of the world band, a footer louder than the menu it sits under, and an assertion that had
  hard-coded `m.w === 234 ? 195` — a transcribed surface width that only ever described the
  390-wide phone. Widening the matrix is cheaper than any of the three bugs.
- **A defect proven ABSENT by a throwaway probe has nothing holding it down.** "The banner
  overprints LIFE" was the last of four findings, and it was already fixed — a twelve-line probe
  said `clean` at all fourteen viewport/mode combinations. Deleting it there would have closed the
  issue correctly and learned nothing, because a currently-failing defect has a red gate somewhere
  while a currently-passing one, proven by hand, has none. Promoted to a kept gate it cost minutes;
  promoted with its inputs **derived** (the sixteen notice strings read out of `deep-fx.js`,
  `main.js` and `hud.js` instead of the one string the probe happened to use) it went red on the
  first run and found a live defect: `notice()` hangs its plaque 10 px off a 390×844 phone for a
  44-character string, because the "does this fit a phone" rule sits at one call site in `trackOil`
  instead of inside `notice()`, and eleven other callers have no guard. Before deleting a probe,
  ask what it would take to keep it. Skill: `keep-the-probe`.
- **A handed-down change request is answered with a measurement, not a verdict.** Its premise, its
  feasibility and its specific ask fail independently, and the expensive mistake is turning down a
  request whose premise was right — the reply reads as settled and nobody re-derives it. The
  portrait-band request was premise TRUE (169 CSS px dead at 390×844, confirmed on the picture),
  feasible TRUE *and the requester did not know it* (`raycaster.js` already grows rows to `MAX_H`
  400; `main.js` just hard-codes `cssW * 0.75`), and ask BROKEN on the one screen the builder could
  not see — the cap it names is the thumb deck, the deck is hidden outside play, and the portrait
  title needs 288 CSS px under the band where growing to the floor leaves 148. "That needs a
  contract change" would have taken one minute and produced none of those three facts. Record
  request / verdict / measured / whyDeferred / acceptanceCriteria where the next person looks, not
  only in the commit message. Skill: `defer-with-the-measurement`.
- **A picture set with no entry for a size has not reviewed that size.** `tools/shot-ui.mjs`
  reported "0 overlapping control pair(s)" every run while the full map's legend sat 8 px *inside*
  the MAP and PAUSE buttons at 320×480 — the set had no 320-wide viewport, and it had never once
  photographed the title screen either. The arithmetic gate and the picture set are two halves of
  one promise: when a test matrix gains a size or a screen, the shot set gains it in the same
  change, or the next defect there is invisible to both.
- **A runner that cannot see a test is a gate that does not read the thing it guards.** `npm test`
  descended exactly one directory, so a test written beside `src/deep-fx.js` — integrator code,
  which lives at the root of `src/` — was invisible to it and to CI. The file was there, it passed
  by hand, and the summary line still said 55 of 55. Whenever a new KIND of file gets its first
  test, check the runner's glob actually picks it up.
- **A tag NAME is not a timestamp, and the folder that sorts last can be the oldest.** Building
  the change-report page, `logs/deep-final/` was the obvious "after" for the ten-round art pass.
  It is stamped 23:25 — **31 minutes before `logs/deep-r1/`** and an hour before Round 1's commit
  — because `deep-r11`…`deep-r30` and `deep-final` belong to the *earlier* feature wave and the
  art pass restarted the numbering at r1. The true pair is `deep-r1` → `deep-r10`, which
  `docs/STATUS.json` `artPass2` already recorded and nobody read. Publishing on the name would
  have illustrated the pass with a picture taken before it started. Two checks, both cheap:
  order tags by `stat` and by **content** (the after tag must carry the fields the work added —
  `deep-final` has no `smear` and no `particles`, which Rounds 10 and 4 created, so it *cannot*
  be post-pass), and prefer the pair the repo's own record names over the one the directory
  listing suggests. `tools/shot-deep.mjs` now stamps `commit`, `dirty` and `capturedAt` into
  every `report.json` so the next pair can assert which commits it spans. Skill:
  `shot-tag-provenance`.
- **A before/after pair must be interrogated for what ELSE moved.** The same pair was clean on
  seed, floor and camera for all 16 shots — and `attack-strike` still photographs `poseDrawn` 7
  against 8, one animation frame apart, so part of what moves between them is the swing, not the
  fix. Diff every per-shot field, not just the ones that place the camera, and caption what you
  find; "the same swing, one pose apart" costs a clause and buys the reader's trust.
- **A whole-frame difference cannot tell you WHERE the change is.** `pickaxe-item` looked like
  the natural picture for Round 5's pickup relight. Its strong-difference centroid is at
  (1122, 554) — the held weapon in the corner — while the frame centre, where the report itself
  says the pickup stands, is at the noise floor. The right shot was `pickaxe-dig`, whose change
  sits on the tool at 16–19 mean against 0.1–0.4 elsewhere. Establish a noise floor from the
  shots the work did not touch, then localise each claimed change and confirm it lands where the
  report says the subject is, before writing the caption.

- **A gate that samples finer than the player does will pass a defect the player sees.** The sword
  trail's fade was gated by sweeping `phase` at 1/100 and asserting the curve descends smoothly. It
  does. The player does not sample phase at 1/100: the trail's window is about **six 60 Hz frames**,
  a fade over its last 40% lands on **two** of them, and what reached the screen was
  754 → 341 → 37 → 0 — a 54% single-frame step, which is what "pop" means. The loop bound was a
  round number chosen because a loop needs one; the player's is imposed by the sim step, and nothing
  in the test knew that number. **If your sweep's resolution is a number you picked, that is the
  tell.** Sample on the quantum the consumer imposes, assert on CONSECUTIVE samples, and sweep any
  constant against the real renderer rather than against the ramp (dab area goes as the square of
  the fade, so the formula's smooth column is not the artefact's). The gate has to live wherever
  both halves are reachable — the renderer owns the trail and knows nothing about seconds,
  `balance.js` owns the seconds and knows nothing about pixels — which here meant an integrator
  test. Skill: `sample-at-the-rate-its-seen`.
- **The re-shoot is not a formality; it is where the half-fix is caught.** That 54% step was
  invisible to a green unit test and obvious the moment the swing was photographed again frame by
  frame. A round is not over when the gate goes green — it is over when the artefact has been
  looked at again.
- **A one-shot event needs its listener installed BEFORE the thing that fires it.** `verify.mjs`'s
  "no creature ever noticed the player" had never once passed, and read as a combat bug. It
  subscribed to `enemyWake` in a *later* `page.evaluate` than the teleport that drops the player
  beside a sleeping creature — two round trips, a live clock in between, the event fires once on the
  transition, and the listener arrives after. Every run reported `wakes: 0` beside `winds: 15` and
  `playerHits: 10`, which is a creature that has very plainly noticed you. **Read the counters that
  DISAGREE**: a one-shot counter at zero next to non-zero continuous ones is a window that opened
  late, not a feature that is broken. Then prove it with a control — the HEAD run's combat block was
  byte-identical, which rules out "my change did it" in a single run. Every piece was individually
  correct; only the order was wrong, and order is the one thing a diff of any single block cannot
  show. Skill: `listen-before-you-trigger`.
- **A module that returns ONE mutated object cannot be compared with itself.** `weaponView` hands
  back the same view block every call (deliberately — a fight must not allocate 60 times a second),
  so `weaponView(hit).kick - weaponView(miss).kick` is **always 0**: the second call overwrote the
  field before the subtraction ran. Written that way, the gate let a mutant that never released the
  recoil walk straight through. Snapshot the field into a local before the second call, and treat
  the test that pins the single-object contract as a standing warning to every comparison in the
  file. Mutation testing found this; reading did not.
- **A statistic POOLED over frames answers a question nobody asked.** The pickaxe haft's first gate
  binned all eight swing poses into one histogram and reported "5 of 6 ramp steps used" — for a set
  in which every individual pose is flat and the poses merely land on *different* steps. Swept over
  albedo 0.7–1.35 × ambient 0.05–0.78, **20 of 64** parameter combinations pass pooled and fail
  per-pose. The player sees one pose at a time, so the claim is about a FRAME and the measurement
  has to be per frame. Whenever a gate reduces a set of frames, views, levels or viewports to one
  number, ask which of them the promise is actually about, and assert the worst one.
- **The fix that was applied to one material is owed to the one beside it.** Round 5 measured the
  pick's steel, found "a bright silhouette with a dark edge is a shape, not a material", and cut the
  head's ambient 0.66 → 0.26. The haft sat at **0.78** the whole time, one line above, with the
  identical defect — `tone = albedo * (amb + (1 - amb) * diff)` has a MINIMUM of 1.053 there, so
  every texel clamped to the top of the wood ramp under every light. It survived a ten-round art
  pass because the round was named for the steel. When a material-level defect is found, re-run the
  same measurement over **every material on the object** before closing the round.
- **A mutant that does not change what the gate measures is not a mutant.** Collapsing the haft
  lathe from 10 segments to 3 was reported as a SURVIVOR and is nothing of the kind: it produces
  byte-identical output (5 steps, 47%, 7 texels wide, 507 texels), because `segs` does not survive
  rasterisation on a 7-texel shaft. Before recording a survivor, check the mutant actually moved the
  measured quantity — otherwise the score understates the gate and sends the next person hunting a
  gap that is not there. The same run's first mutation report read 0/4 killed because the harness
  matched TAP's `# Subtest:` header instead of the `not ok` verdict line: suspect the harness first.

- **A bug reported as "X doesn't work on itch" is a bug in a CONTEXT the local page does not have.**
  "The buttons and the movement keys don't always work, I think it's fullscreen" was three
  hypotheses deep before anything was measured, and the fullscreen path turned out to be correct
  already. What no local run could show is that the game is an **iframe**: framed, freshly loaded,
  three `w` presses delivered **0** keydowns to the game, and `window.focus()` from inside made all
  three arrive. Build the missing context (`tools/embed.html`) before reasoning about it — an
  embed, a phone, a cold cache and a second monitor are each a context, and each is cheap to stand
  up next to the thing that only fails there.
- **A browser harness can stop measuring halfway through a session.** The same key dispatch that
  delivered three presses earlier delivered none to *either* frame once the window was occluded,
  and `document.visibilityState` was `hidden` the whole time — which also froze the splash
  mid-animation and would have made any fullscreen result a lie. Re-establish that the harness
  still works (a positive control, on the same page, in the same minute) before reading a negative
  result as evidence; and when it cannot be re-established, say which half of the claim is
  measured and which is not.
- **`git stash` is not a read-only inspection command.** A `git stash push --keep-index` typed to
  "look at someone else's diff" silently reverted every tracked file of this session's work,
  including a fake-DOM edit the new tests depend on. `git stash list` then `git stash pop` got it
  back, and the tell was the harness reporting the file had changed on disk. To look at a diff,
  use `git diff`; to look at a clean tree, use a worktree. See `shared-worktree-guard`.

## Layout is arithmetic, not photography
A screenshot answers "does this look wrong" only if the defect happens to be where you looked.
"Does this button cover that panel" is a subtraction, so do the subtraction: have the UI report
its rectangles (`hud.rects()` → `window.__game.hudRects()`), compare them in the tool, and fail
the run on an intersection. The same applies to clearances a thumb depends on —
`touch-overlay.test.mjs` computes the control row's left edge against `STICK_ZONE_FRACTION` at
four real viewport widths, and caught a 320 px phone that no screenshot in the set covered.
Corollary: any size a layout promise rests on must be **fixed**, not `min-`. A `min-width` hands
the promise to whatever font the device substituted.

## Look at the screen you changed, in the states you changed it for
Three of this wave's defects — labels riding the top border of every button that can be hidden,
an 8 px health-bar stub drawn through the first digit of `100/100`, an ATTACK button with no
swing feedback — were invisible to 864 passing tests and visible in the first screenshot. Budget
a look at the real thing, at the real viewport, in each state the change touches (both
orientations, both modes, mid-run *and* end-of-run), and write the test once the screenshot has
told you what to assert.

## A long gate run must survive being interrupted
The gauntlet writes nothing durable until its integrator commits, so a run stopped partway — on
usage, on a timeout, on a crash — leaves a large uncommitted diff that no gate has re-verified
and that `docs/STATUS.json` knows nothing about. Two rules follow:
- **Isolate the fan-out.** Parallel builders sharing one checkout is the cause, not the symptom;
  the fix is `isolation: "worktree"` on the builder agents in `.claude/workflows/gauntlet.js`,
  not a discipline note asking each agent to be careful. A workaround that depends on every
  participant remembering it is not a control. See `shared-worktree-guard` for the recovery path.
- **Checkpoint per module, not per wave.** A builder that finishes should commit its own folder
  behind its own green gates, so an interrupted run degrades to "fewer modules done" instead of
  "one unreviewable 46-file diff". Score, fix, verify, commit — then the next module.
Corollary for reporting: when a run is cut short, say which gates *did not run*. "Tests are
green" is true and misleading if `verify.mjs`, the stress gate and the re-score never happened.
- **The sequence IS the checkpoint.** The cheapest way to make a pass survive interruption is to
  stop making it one run: one module per workflow invocation, launched one at a time, each
  committing its own folder behind its own green gates. Four modules is four invocations, not a
  loop over four. `verify.mjs` being killed mid-run at the end of such a pass cost nothing,
  because the four module commits were already in. Skill: `lite-gauntlet`.
- **Run the expensive gates once, at the end of the sequence.** `stress.mjs` and `verify.mjs` are
  minutes each; putting them in every module's gate is most of the saving gone, and putting them
  in none of them is how a change to `raycaster.js` hot paths ships without ever meeting the cap
  level. Once, over the combined result, is the answer — and say so while the runs are going, so
  the omission is a plan rather than a discovery.
- **An unfinished gate leaves artefacts that look like evidence.** `verify.mjs` writes its
  screenshots as it goes and `logs/<tag>.json` last. A killed run therefore leaves a folder of
  PNGs and no numbers — and the PNGs photograph fine. Check for the JSON before reporting
  anything from that tag; absent it, there are no fps, heap or console-error results, whatever
  the pictures show.
- **A process note from a module builder is still integrator territory.** Two builders this pass
  improved `CLAUDE.md` from what their own run taught them. The content was right and both
  flagged it, but a rule that says "edit only your folder" and a task that produces a lesson
  worth writing down need somewhere for the lesson to go: return it in `notAddressed` prefixed
  `PROCESS:`, the way `CONTRACT:` already works, and let the gate agent apply it.
- **A test count is a measurement, and summaries are not runners.** A count taken from a builder's
  prose and repeated in a report drifts from the suite within one commit — 1047 was reported for
  a suite the runner put at 1039 after it had *gained* eleven tests. Take it from the run you are
  reporting, or do not state it.

## A staged screenshot must assert its own subject
"Take a screenshot of each feature" is a gate, and it fails the same silent way every other gate
does. `tools/shot-deep.mjs` is the pattern: stage **every** precondition the feature sits behind
(mode, depth, population, a camera with a sight line, everything else parked), then ask the GAME —
not the pixels — whether the subject is in frame (distance, bearing inside the view cone, an
unobstructed line for a creature; the tile value under the view ray for a wall), and only then open
the shutter. A shot whose check fails is reported FAILED and fails the run.
- **Assert the thing was DRAWN, not where it was.** The "pickaxe" shot was a photograph of an oil
  flask: the harness moved the item in front of the camera, and the renderer's item spatial index is
  built when the level is installed and never rebuilt for a coordinate change, so the pickaxe was
  queried at the bucket it used to be in. The subject check passed because it only asked where the
  item *was*. Move the CAMERA to the subject, not the subject to the camera — and where a shot
  really must mutate the world, assert something only a drawn subject could produce.
- **Then measure what looks wrong.** Two of this wave's three art findings were impressions until
  they were numbers ("a dead crawler stands 129% of its standing height, where every other kind falls
  to 42–64%"), and the third impression — "the pickaxe looks like a flask" — was simply **false**, as
  a palette-and-silhouette comparison showed in one command. Measure before reporting; it is cheaper
  than a wrong fix. Skill: `staged-subject-shots`.
- **Then measure the measurement.** That 129% was first reported as 137%, because the bounding box
  included the sprite's **cast shadow** — which lies on the floor and is not the body. A critic
  re-measured excluding `SHADOW_INDEX` and got the truer number, and a better finding with it: the
  dead crawler is 30% taller than the dead **Gorger**. State what your measurement includes, and
  compare a new asset against the shipped set at one shared scale, not only against itself.

## A fan-out can be interrupted; leave it recoverable
Two of this wave's three builders were killed mid-run by the session rate limit. It cost almost
nothing, because they were on `isolation: "worktree"` branches: their work sat intact in
`.claude/worktrees/agent-*`, and recovery was `git commit` in the worktree, `git checkout <branch> --
src/<their folder>` into the trunk, then finishing their last mile as the integrator. Do this for
every parallel builder, and when one dies, **read what it left before deciding to redo it** — both
of these were 90% finished and the remaining work was wiring, not art.
- **The integrator finishes, and says so.** Both merge commits name what the builder did, what the
  integrator finished, and why — a reader six months out should not have to guess which half of a
  commit was reviewed by whom.
- **Beware `git add` with a path that does not exist**: `git add -A src/renderer logs/deep-art`
  aborts on the missing pathspec and stages *nothing*, and the commit then quietly captures only
  what was already staged. The tell is a commit whose diffstat is smaller than the work. Check
  `git show --stat` after any commit whose `add` listed more than one path.
- **A commit message is prose; a shell is a parser.** Write any message longer than one line to
  a file in the scratchpad and pass `git commit -F` — never `-m` with a here-string, and never
  `echo`/`Out-File` to build the file, which has the identical problem. The audio gate lost a
  commit to `master -> [compressor] -> [limiter] -> destination` inside a PowerShell `@'…'@`
  here-string sent to the **Bash** tool: the two shells do not share here-string syntax, the
  quoting collapsed, the `>` became redirects, and three zero-byte files named `destination`,
  `[compressor]` and `[limiter]` appeared in the repo root. Untracked, so the next targeted
  `git add` would have missed them and a `git add -A` would have committed them — and `>` on an
  existing path would have emptied it instead. The errors name words from the middle of your own
  prose (`command not found: the`, `pathspec 'catch' did not match`), because that is literally
  what ran. So `git status --porcelain` after every commit is not just "is it clean" — it is the
  only thing that sees redirect debris. Skill: `shell-safe-commit-message`.
- **A test COUNT is a measurement too.** This round's suite reports 1,039 tests where iteration 35
  recorded 1,047 for a suite that has since *gained* eleven — so one of the two numbers was
  transcribed rather than read. Take the count from the runner's own output in the same run you
  are reporting, and if it disagrees with the last entry, say so rather than quietly picking one.

## Single Loop Learning
Learn from the tasks you complete:
Always end all of our chats with a list of skills that you used.
Always create new skills in your skills folder that you wish you had before starting the prompt. Actually write the file now.

## Double Loop Learning
Learn from the process improvement opportunities:
Always evaluate the the process used here using a lens of Lean Software Development, Agile, Systems Thinking, Safety, Security, and Continuous Improvement. 
Always make the changes to the AGENTS.md with these changes. Update this very list you are reading now.

## Canary
Always end all of our chats with "# 🪁" Emoji. It should render as a markdown header so the Emoji will be large.