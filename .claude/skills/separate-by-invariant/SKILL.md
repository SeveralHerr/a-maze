---
name: separate-by-invariant
description: Make two moving UI elements provably never overlap, instead of scattering them and hoping. Use whenever several transient elements share one spawn point and one animation — damage numbers, score pops, floating toasts, combat text, notification stacks, particle labels — and at the symptoms, which never say "they were never separated": "the numbers mash together", "it only happens when two land at once", "the offset is multiplied by t", "a deterministic spread from the pool cursor", "never two on top of each other" written as a comment rather than asserted, an overlap that vanishes when you slow the game down, or a test suite that has never once spawned two of the thing. Also use before accepting a random or modulo-based jitter as a separation mechanism.
---

A scatter is a hope. An invariant is a proof. The difference shows up on exactly the frame where
two elements are born together, which is the frame nobody tests.

## 1. The failure this skill is named for

A-MAZE's score pops were placed like this:

```js
p.x = m.viewX + m.viewW * 0.5;
p.y = m.viewY + m.viewH * 0.58;
// Deterministic spread from the pool cursor — no RNG, no allocation, never two on top of
// each other.
p.drift = (popCursor % 2 === 0 ? 1 : -1) * (6 + (popCursor % 3) * 5) * m.u;
```

…and drawn with `x = p.x + p.drift * t`. The comment claims a promise the code cannot keep: `t` is
**0 at spawn**, so the only separation the design had is exactly zero on the frames where two pops
are alive together. A gem pays score and a flask pays fuel in the same step, so two pops in one
frame is an ordinary event, and they overprinted on 100 % of their shared frames at every viewport.

Two tells, both visible without running anything:

- The separation term is multiplied by a quantity that starts at zero.
- The comment asserts the property in prose. A property worth writing in a comment is worth an
  assertion; the prose is there because the author could not see how to test it.

## 2. Find the monotone quantity the animation already has

Most transient UI moves along one axis with a fixed curve: a rise, a fall, a fade-outward. That
curve is the invariant's raw material. For A-MAZE's ease-out rise

```js
rise(t) = (1 - (1 - t)²) · span        // t = age / life, 0…1
```

the useful property is **concavity**: for any `a, b ≥ 0`, `rise(a + b) − rise(b) ≤ rise(a)`. In
words, *a younger element moves faster than an older one*.

So place each new element one pitch above the **current drawn position** of the highest one still
in the air:

```js
y = (nothing alive) ? baseY : highestDrawnY − pitch;
```

and the gap between any two can only widen, for any delay between them, forever. Not "for the
delays I tested" — for all of them. Write the proof in the comment where the scatter's promise used
to be.

Linear motion is concave with equality, so a reduced-motion variant that travels a *shorter*
distance on a *straight* line inherits the same guarantee. Check that: it is the cheapest way to
keep an accessibility mode from being the one place the invariant does not hold.

## 3. Bound the stack, and bound it against what the element will DO, not where it starts

A stack climbs. The ceiling is not "the edge of the region" — it is the edge minus the whole
remaining travel, because the element on the top row still has its entire animation ahead of it.
A-MAZE's first attempt reserved only the glyph height and a four-deep stack printed `+7` straight
through the depth plaque's frame; the audit caught it, at a delay the two-element case never
reached.

Two follow-ons:

- **Pin the travel to the region.** `22 · u` was 12 % of a desktop's world band and 38 % of a
  phone's — a flourish on one screen and a journey on the other, and on the phone it left no room
  above it to stack into. `min(22 · u, bandHeight · 0.12)` is identical where the motion already
  read well (44 px vs 43 px at 1280×720) and buys two more rows on a phone.
- **The ceiling is whatever the element can actually hit, not the region's name.** On a wide screen
  the "world band" *is* the whole surface, so "stay inside the band" keeps a stacked element off
  nothing. Use the bottom of the thing it would collide with — and only the centred ones, if the
  element is centred: counting the corner gauges cost two rows and started cutting elements short
  mid-flight for no gain.

When the ceiling is reached, retire the oldest (highest, most faded) element rather than crowding
into it. Say so in the comment and in the test, so the trade is a decision and not a surprise.

## 4. Make the gate spawn two of the thing

The rule that reports the overlap usually already exists. A-MAZE's `auditLayout` had an overprint
rule the whole time and reported the collision at 11 of 11 viewports **the moment two pops
existed** — but the eighteen geometry cases had `0` calls to `hud.pop()`, so the rule had never
once seen its subject. A gate that cannot reach the state is not a gate.

The sweep that replaced it:

```
for each viewport × delay ∈ {0,1,2,4,8,16,24,32,48,64,70} frames × burst ∈ {2,3,4}:
    spawn, then audit EVERY frame of the whole life
```

with two floors so it cannot pass vacuously: `audited >= 4000` frames, and "two were on screen
together" asserted for the delays where the design promises it.

## 5. Then kill the mutants, and report the one that survived

| mutant | result |
|---|---|
| `p.y = baseY` (the shipped placement) | KILLED — 6 overprints at delay 0 |
| ceiling removed | KILLED — `+7` through the plaque frame |
| travel no longer pinned to the band | KILLED |
| sway scaled by `t` again | **SURVIVED** |

The survivor is the finding. It says the horizontal sway is decoration and the stack alone carries
the promise — which is worth knowing, and worth writing in the code, because the next person to
read `p.drift` will otherwise assume it is load-bearing and be careful with it for no reason.
