---
name: gameplay-art-round
description: Run one round of A-MAZE's gameplay-art review loop — shoot the real game headless, name two improvements per feature off the picture, convert each to a number, gate it red, fix, re-shoot under a new tag. Use whenever art or HUD in this repo is being judged, iterated or declared done: "the sprite looks wrong", "review the art", "does this read", "make the deep features look better", "check the HUD on a phone", "the corpse looks too tall", "another art pass", or before claiming any visual change is finished. Also use when a round's evidence is a folder of PNGs nobody has measured.
---

1. Pre: `npm run serve` running on :5173 and Chrome findable (`CHROME_PATH` overrides); read `docs/STATUS.json` to pick the work, update it after.
2. Shoot: `node tools/shot-deep.mjs --tag <roundN>` → `logs/deep-<tag>/*.png` + `report.json` (`--only a,b` narrows); `node tools/shot-ui.mjs --tag <roundN>` for HUD/touch + overlap report. Every shot asserts its own subject and a non-zero exit means one failed — fix the staging; a shot that cannot be staged cleanly FAILS rather than quietly shooting a contaminated frame.
3. Look at every PNG and name exactly **two** improvements per feature, from the picture. Not one, not a vague list.
4. Convert each to a number *before* fixing: mean luma vs the other pickups, corpse height as % of living height, longest unbroken steel run in texels, blow landing at % of screen width. An adjective is not a finding.
5. Write the gate and watch it go RED against the current art before writing the fix; mutation-check it. A gate you have never seen fail is not evidence.
6. Fix, then `npm test`, `npm run typecheck`, `node tools/validate-mazes.mjs --quick`, `node tools/stress.mjs --quick`.
7. Re-shoot under a NEW tag every round — never reuse an old tag for a new claim — and keep round 1's tag: it is the "before" half of the final report. Suspect the harness before the code.
8. Before believing any comparison, name everything else that lands in the bucket you measured, and
   check the order of magnitude — most of a round's wasted effort is a true number attached to a
   false claim (`gate-reads-the-subject`). Expect roughly a third of candidate findings to die this
   way, and report those alongside the fixes.
9. Pick the gate's threshold from what the art can ACHIEVE, not from the number that was wrong, and
   when two gates trade against each other stop tuning and split what they share
   (`threshold-from-the-possible`).
10. A round is not finished until the shot ASSERTS the thing the round changed. A streak that took
   two rounds of work was photographed the whole time by a shot that could not have told a trail
   from no trail; add the stat, then mutate the effect away and watch the shot fail.
11. Companions, not restatements: `staged-subject-shots` (proving a shot contains its subject), `silhouette-reads-as` (shape gates), `measure-the-artefact-not-the-model` (measure pixels, not the model), `change-report-artifact` (publish before/after).
