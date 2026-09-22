---
name: lite-gauntlet
description: Run A-MAZE's quality gauntlet ONE module at a time, as a separate small workflow per module, so a pass that runs out of usage loses one module instead of a wave. Use whenever a gauntlet, re-score, quality pass or module review is asked for with any hint of restraint — "a light gauntlet", "a lite version", "iterate slowly", "don't burn my limit", "one module at a time", "do this N times" — and whenever docs/STATUS.json lists several failing modules and the full fan-out would score all of them at once. Also use after any wave that touched src/, when the recorded scores are stale and nobody knows which findings are already fixed.
---

# Lite gauntlet

`.claude/workflows/gauntlet.js` scores seven modules over up to four rounds in one run. It is the
right tool when usage is not a constraint. When it is, that shape is wrong for one reason that has
nothing to do with cost: **it writes nothing durable until its integrator commits**, so a run cut
off partway leaves a large uncommitted diff no gate has re-verified and `docs/STATUS.json` knows
nothing about.

The lite shape is the same gauntlet with the fan-out turned into a sequence.

## Shape

**One module per Workflow invocation. Three agents. Commit at the end of each.**

```
Critique  1 agent   reconcile prior findings -> measure -> score
Revise    1 agent   only if it failed; edits one folder; does NOT commit
Gate      1 agent   npm test + typecheck + audit + the module's shot tool; STATUS; commit
```

Launch them one at a time, read each result, then launch the next. Four modules is four
invocations, not one loop. An interruption costs the module in flight; everything before it is
committed behind its own green gates.

Run the script inline the first time, then reuse the returned `scriptPath` with new `args` — the
script is parameterised by `{module, priorScore, effort}` and does not need resending.

## The two schema fields that make it worth running

A critic asked for a score returns a score. Require these and it returns the reasoning that
decides whether a fix is even needed:

- **`priorFindings`** — every issue the STATUS entry records, classified against the CURRENT tree
  as `fixed` / `partly` / `not-fixed` / `stale-no-longer-applies`, each with evidence. Recorded
  scores go stale the moment a wave lands. In practice the first module scored this way went
  5.5 -> 8.5 with no code change at all, because its entry was marked PRE-FIX and nobody had
  re-read it. Without this field a builder re-applies changes that are already in, which is how a
  correct file gets double-edited into a broken one. See `change-request-reconciliation`.
- **`killedByMeasurement`** — candidate defects a measurement DISPROVED. These are as valuable as
  the findings that survive and they vanish if nothing asks for them. Across four modules this
  field caught 18 of them, including a critic's own probe reporting a defect 400x too large
  (bookkeeping rebuilt per engagement, so one stuck body counted 400 times), a prescribed fix that
  moved its target metric by exactly 0.000, and a mechanism that sent a real defect's fix to the
  wrong file. Pass the killed list to the builder explicitly: "do not fix these".

## Gate discipline

`GATE.gatesNotRun` is required, not optional. "Tests are green" is true and misleading when
`verify.mjs`, `stress.mjs` and the shot tools never ran. Every lite gate names its omissions, and
reading them is how you learn that a change to `raycaster.js` hot paths never met the cap level.

**Run the expensive gates once, at the end of the sequence, not per module.** `stress.mjs` and
`verify.mjs` are the ones worth ~8 minutes each; four runs of them is most of the saving gone.
Check `logs/<tag>.json` exists afterwards — `verify.mjs` writes its JSON last, so screenshots
without it mean the run did not finish and there are no fps/heap numbers, whatever the PNGs show.

## Preconditions, checked before launching — not by the agent

`curl http://localhost:5173/` and confirm Chrome exists at the path the tools use. A gate agent
that finds no server reports the shot tool as not-run and the pass silently becomes code review.
The `state` run lost its screenshot evidence exactly this way.

## What to expect

Scoring is cheaper than fixing: a module that passes on re-score costs ~2 agents and ~20 minutes;
one that needs a builder costs ~3 agents and 50-90 minutes. Budget by failing-module count, not by
module count.

## Related

`module-gate-run` (the gate half in detail) · `verify-the-mutant` (prove a new gate red before
believing it) · `keep-the-probe` (the script that proved a finding stale becomes the gate that
holds it down) · `defer-with-the-measurement` (answer a CONTRACT: request with the number).
