---
name: drive-the-real-menu
description: Reach a screen that only a menu row can reach, when you are driving A-MAZE (or any canvas game) from a headless harness — Save & Quit, Continue, Abandon, a confirm dialog, a boon card. Use at the symptoms, which never say "the keys are not landing": "Enter hit Resume instead of Save & Quit", "I pressed down three times and nothing moved", "screen() still says pause", "the dispatch name I guessed does not exist", "I'll just count the rows", or a repro that needs a state only a menu produces. Also use before writing `page.keyboard.press` against a game whose menus you have never driven from a harness — two of the last two attempts to do this burned an hour each and produced no evidence.
---

Every attempt to reproduce A-MAZE's *Continue* bug in a browser has failed the same way, twice, by
two different reviewers. The bug is real, deterministic and one line long; the **harness** is what
could not get to it. Read this before spending the hour again.

## 1. What does not work, and why you will try it anyway

| attempt | what happens |
|---|---|
| `__game.dispatch({type:'saveAndQuit'})` | silently ignored. `src/state/game.js`'s reducer ignores unknown action types **by design** (forward compatibility), so a guessed name is a no-op with no error. `phase` stays `paused` and nothing tells you why. |
| `__game.dispatch({type:'continueRun'})` | the action exists, but it needs `a.save` — a `RunSave` that `main.js` builds from `loadRun()`. Without it the run is not restored, and `hud.reset()` — the thing under test — is never called, because that call lives in `main.js`'s `onContinue`, not in the reducer. |
| `input.inject({pressed:['down']})` then `['confirm']` | Escape/`pause` lands. `down` and `confirm` do not move the pause cursor. |
| `page.keyboard.press('ArrowDown'/'Enter')` | same. Clicking the canvas first to dismiss the splash does not change it. |
| counting rows blind | the pause list is **mode-dependent**: `PAUSE_COMBAT_ITEMS` drops `auto`, so "three downs" is Save & Quit in New Descent and Controls in Classic. A wrong row here is `Abandon Run`. |

The important part: **all of these fail quietly**. There is no error, no console message, nothing in
`__game.errors`. A harness that assumes a press landed will screenshot a pause screen and call it a
Continue.

## 2. Assert the press landed, every time

`window.__game` gives you three oracles. Use them as a precondition on every step, not as a final
check:

```js
__game.screen()     // 'title' | 'pause' | 'options' | 'confirm' | …  — did the row open a screen?
__game.savedRun()   // null until Save & Quit has actually written one
__game.state().phase
```

A press that should change one of these and does not is a **failed step**, and the run should stop
and say so. `tools/shot-ui.mjs` sidesteps all of this by dispatching `newGame` directly — which is
why it has never exercised a menu row, and why nothing in the tool set covers this path.

## 3. Prefer the deterministic gate to the photograph

For A-MAZE's Continue bug the honest evidence is nine lines in `src/ui/geometry.test.mjs`:

```js
render a frame at level N with score S      // lastLevel adopts N
hud.reset();                                 // what Save & Quit → Continue does
render 70 frames at level N with score S    // what Continue hands back
assert no recorded text box matches /^\+/   // it recorded two before the fix
assert the score itself IS on screen        // so the guard cannot pass by drawing nothing
```

It runs at every viewport in 5 ms, and the mutant `lastLevel = lastLevel` kills it. That is
stronger evidence than a screenshot, and it does not need a browser at all. Reach for the browser
only for things the browser is the authority on — real DOM rectangles, real CSS, real fonts.

## 4. If you genuinely need the browser path, ask for the seam

The missing capability is one line in the composition root: a headless hook that selects a row by
**label**, so a harness never counts rows or guesses reducer names.

```js
// main.js, inside the ?headless=1 block
menuRows: () => menus.rows(),              // labels, in order, for the screen that is up
selectRow: (label) => menus.selectByLabel(label),   // returns false if that label is not up
```

Until that exists, file it as a CONTRACT: request rather than burning the hour — and write down in
the report which evidence you therefore do **not** have. "Gated by a deterministic test, not
photographed, because the harness cannot drive menu rows" is a true sentence. "Reproduced in the
real game" is not.
