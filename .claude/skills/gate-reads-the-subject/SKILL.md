---
name: gate-reads-the-subject
description: Prove a measurement is measuring its subject and nothing else, before you believe the number it returns. Use whenever a comparison is about to justify a change or a gate — "X is darker than Y", "the shadow is displaced", "the trail is in the wrong place", "this is bigger than that" — and especially at the symptoms, which never say "wrong subject": a number that does not move when you change the thing it names, a ratio that is wildly larger than the effect could be (96334 to 413), a centroid that sits dead centre, a gate that goes red on a change with nothing to do with it, a mutant that survives an assertion written for it, or a defect you can see in a screenshot but cannot reproduce in the measurement. Also use before tuning any threshold off a measured value.
---

A measurement over a region returns a number whatever is in the region. The number is honest; the
claim attached to it usually is not. Every one of the failures below produced a true number and a
false conclusion, and each was caught by asking what ELSE is in the bucket.

## 1. Name the subject, then name everything else in the bucket

Write the list out before reading the number. In one wave, "the cast shadow's centroid" turned out
to contain:

| in the bucket | texels | what it actually was |
|---|---|---|
| cast shadow | 366 | the subject |
| untouched seam columns | 498 | a contract says the effect may not touch them |
| the course-shading feather | 120 | a whole-tile effect, not a shadow |
| the socket bruise | ~84 | centred on the object by design, and above it |

The subject was outvoted 2:1 and the assertion read "31.7 against 31.6". It had passed for as long
as the effect was strong enough to win anyway, and went red on an unrelated change.

## 2. Ask whether the answer is the right ORDER OF MAGNITUDE

"How big is this flame against that one" came back 413 against 96334. A flame cannot be 230x
another flame in the same room. The measurement was counting *changed pixels*, and a wall sconce
lights the wall it hangs on. The subject was the fire; the bucket was the lighting.

Rule of thumb: if the ratio is larger than the effect could physically be, you are measuring a
side effect.

## 3. Measure the ARTEFACT the claim is about, not a scene it appears in

A scene adds distance, lighting, occlusion and neighbours. When the claim is about a thing rather
than a situation, measure the thing:

- flame sizes → fire texels on each card x the scale that card is drawn at = a size in world units
- spike geometry → a FLAT synthetic wall, where every texel that is not the base colour is paint
- blade length → the rasterised card, not the pose's geometry (a later stage crops)

On real masonry a blob finder reported a merged pair of spikes that does not exist: the shadow pass
had darkened stone into colours the metal's ramp also uses and bridged two neighbours. The flat
wall gave fourteen separate spikes on every seed.

## 4. Watch out for neighbours

Any window wide enough to hold a thing's own effect is wide enough to hold its neighbour's. At a
pitch of ten texels, a window for one spike's shadow always contains the next spike's, and the
first per-object measurement duly reported every right-hand spike as throwing its shadow LEFT.

Fixes that work: assign each texel to the NEAREST object (Voronoi), or measure only within a few
texels of the object's own boundary and stop at the first texel belonging to something else.

## 5. Check the measurement is not degenerate

A shadow gate needs a surface a shadow can land on. One ran against a synthetic wall built from
"the first non-steel palette index", which is the palette's near-black — and a darkening lookup on
near-black returns near-black. The wall had no shadow on it at all, so the assertions were reading
whatever else was in frame.

Before trusting a synthetic fixture, assert that the effect you are measuring is *possible* on it.

## 6. Make it fail on purpose

A gate you have never seen go red is not evidence. Change the thing the gate names and watch it
fire. If it does not, the gate is not reading the subject — and if no ordinary mutation reaches it,
build the one that should (nudging a single object into its neighbour, disabling one draw call) and
confirm nothing else catches that. A gate that survives every mutant is decoration; a gate only one
hand-built mutant reaches is still worth keeping, and you now know exactly what it guards.

## 7. When the gate is right and the claim was wrong, say so

Four separate "findings" died on contact with a number: a flash said to wash out contrast that
raises it, a dungeon said not to darken that halves in brightness, dust said to be drawn from the
wrong palette that was a gem on the floor, and a merged pair that was a measurement artefact.
Reporting those is as valuable as the fixes — it is the difference between nine changes and
thirteen, four of which would have been wrong.

## Companions
`measure-the-artefact-not-the-model` (the number came from the wrong STAGE),
`contract-derived-gates` (the gate's list drifted from the source of truth),
`staged-subject-shots` (the picture does not contain its subject),
`threshold-from-the-possible` (the number is right, the bar is not).
