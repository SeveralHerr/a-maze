---
name: threshold-from-the-possible
description: Set a gate's threshold from what the thing can actually achieve, not from the number that was wrong — and notice when two gates are trading against each other instead of both being satisfiable. Use whenever writing or tightening an assertion with a constant in it (a percentage, a ratio, a luma, a pixel count, a timing), and at the symptoms, which never say "impossible threshold": a gate that goes red on the fix that was supposed to make it green, a value that will not move past a bar however you tune it, "I keep adjusting this and something else breaks", a threshold that had to be relaxed immediately after it was written, a floor that fails after a component was legitimately made smaller, or two tests that fail alternately as one number is tuned.
---

A threshold is a claim about what is achievable. Pick it from the defect and you get a rule the
subject cannot meet; pick it from one seed's measurement and you get a rule that breaks on the next.

## 1. Compute the floor the geometry imposes before choosing the bar

"Under 16% of a spike's steel may be the ramp's darkest step" was set because the art shipped at
38%, and 38 is clearly too much. But a spike is about 63 texels, so ONE outline column already
costs a quarter of it — no outlined shape that size could ever have passed. The number came from
the defect, not from the possible.

Re-derive in the units the art is built from: *a line is one texel per row; two lines are two.*
Both flanks scored 2.02 texels of the darkest step per spike row, one flank scores 1.23, and the
gate reads `<= 1.5`. That survives the spikes being re-laid, re-sized, or re-shaded, because it is
a statement about what an outline IS.

## 2. When two gates trade, they are one design decision, not two numbers

A pickup had to stay legible on a dark floor (a gate: mean luma >= 60) and the same tool held in
the hand had to not out-shine the sword (a new gate). Every step that satisfied one broke the
other, because both read the same material list. Tuning was never going to converge.

The tell is alternating failures as you move a single constant. The fix is not a compromise value —
it is to notice that an icon read across a room and a tool held in front of a torch are two jobs,
and to split the thing they share. Only the parts the claims actually disagree about: the steel got
its own two materials, the haft and the gauntlet stayed shared, because the player has one pair of
hands.

## 3. A floor is there to catch a disappearance, not to pin a past size

`assert(smearPixels > 300)` was written when the trail was a six-texel slab. Thinning it to a
ribbon — the whole point of the change — took it to 148 and the floor fired. The floor's job is to
catch a smear that VANISHED, so it belongs somewhere a vanished thing fails and a deliberately
smaller thing does not: 80, with the reason written down.

Any time a component is legitimately made smaller, dimmer, shorter or rarer, go and look at the
floors that were set against its old size.

## 4. Gate what you measured, not the sentence you started with

"The mining tool out-shines the blade" was measured as a mean over the whole card — and that mean
is mostly the pale ash HAFT, which is pale on purpose. The assertion read as a claim about the
steel and measured the wood; the only way to satisfy it was to darken the one part of the tool that
had nothing wrong with it.

"Brightest thing on screen" is a claim about near-white texels. Counted at the top of the range
instead, the fix landed: 75-83 texels above luma 200 became 47, against the sword's 38-57.

## 5. Leave the numbers in the message and the comment

`only 14 texels of the wall are at the steel ramp's brightest step` is a finding. `expected true to
be true` is not. Put the before and after in the comment too, so the next person tightening the bar
knows which side of it the art has ever actually been on.

## 6. Sweep when constraints conflict

When two or three numbers have to hold at once, stop guessing and sweep the parameter against all
of them at once, printing every constraint per row. Six rows of a table settled a material that
four rounds of one-at-a-time tuning had not — and it also made it obvious, in one glance, that no
row satisfied everything, which is what sent the fix to §2.

## Companions
`threshold-from-tails` (a threshold is crossed by individuals, so tune it against min/max per run,
not against the mean), `gate-reads-the-subject` (the number is measuring the wrong thing),
`contract-derived-gates` (derive the list, and add a floor so an extraction that matches nothing
fails).
