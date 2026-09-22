---
name: sample-at-the-rate-its-seen
description: Make a gate sample its subject at the resolution the consumer actually experiences it, instead of the resolution that was convenient to write. Use whenever a test sweeps a continuous parameter — phase, time, angle, scroll offset, viewport width, volume, progress — and asserts something about the resulting curve, and especially at the symptoms, which never say "sampling rate", "I fixed it and the test went green but it still looks wrong", "the graph is smooth but it pops", "it only stutters on real hardware", "the numbers say it fades", "works in the unit test, visibly broken in the app", "it's fine at 60fps but not at 30", "the animation is janky and I can't see why". Also use before believing ANY gate whose loop counter is a resolution you chose rather than one the system imposes.
---

A gate that samples more finely than the consumer does will pass a defect the consumer sees. A gate
that samples more coarsely will miss one that is there. Neither is a wrong number — both are
answers to a question nobody asked.

## The failure, concretely

A motion trail popped out of existence: full strength on one frame, nothing on the next. A fade was
added and gated:

```js
for (let k = 0; k <= 100; k++) curve.push({ phase: k / 100, px: drawAt(k / 100) });
// …assert it descends monotonically to zero
```

Green. Perfectly smooth. And the trail still popped, because the player does not sample phase at
1/100. The window the fade lives in is about **six 60 Hz frames**, a fade over the last 40% of it
lands on **two** of them, and the sequence that actually reached the screen was
`754 → 341 → 37 → 0` — a 54% single-frame step, which is exactly what "pop" means.

The gate was not lying. `k/100` is a resolution chosen because a loop needs a bound. The consumer's
resolution is imposed by the simulation step, and nothing in the test knew that number.

## The rule

**Find the quantum the consumer imposes, and sample on it.**

| the thing | the consumer's quantum | not |
|---|---|---|
| an animation | the frame (`1/60 s`) | an arbitrary 1/100 of phase |
| a layout | real viewport widths, device pixel ratio | a smooth sweep of `width` |
| audio | the buffer / block size | per-sample |
| a poll or retry curve | the tick interval | the continuous backoff formula |
| a progress readout | the repaint | every increment |
| a physics contact | the fixed timestep | the analytic solution |

Then assert on **consecutive samples**, because that is the pair the consumer perceives:

```js
let worst = 0;
for (let i = 1; i < px.length; i++) worst = Math.max(worst, px[i - 1] - px[i]);
assert.ok(worst <= peak * 0.5, `frame ${i} loses ${(100*worst/peak)|0}% at once: ${px.join(' ')}`);
```

## Where the gate has to live

The quantum usually lives in a different module from the thing being measured. In the case above
the renderer owns the trail and knows nothing about seconds; the balance file owns the seconds and
knows nothing about pixels. "What does the consumer see on consecutive frames" needs both, so the
gate belongs at whatever level is allowed to import both — a composition-root or integrator test,
not a module one.

If no such level exists, say the claim in terms the module *can* express, and say it honestly:
"the fade occupies at least 60% of the window" is frame-rate independent and implies the frame
claim at any plausible rate. "The curve is monotone in phase" does not.

## Picking the constant

Sweep it **against the real consumer**, not against the formula. The ramp that produced the pop was
mathematically impeccable:

```
FADE_FROM   frames in the fade   worst single-frame drop
  0.60             2                     54%
  0.45             3                     44%
  0.25             4                     35%   ← chosen
  0.00             5                     33%
```

The pixel count is not linear in the ramp (dab area goes as the square, and colour steps quantise),
so the only trustworthy column is the one produced by running the real thing.

## Checklist

1. Name the consumer, and the quantum it imposes. Write the number down.
2. If your loop bound is a round number you chose (100, 1000, 0.01), that is the tell.
3. Sample on the quantum; assert on consecutive samples.
4. Put the gate where both the quantum and the measurement are reachable.
5. Sweep any constant against the real consumer, and paste the table into the code.
6. Re-observe the real artefact after the fix. The first fix here was half a fix, and only the
   re-shoot said so.

## Related

- `gate-reads-the-subject` — the *region* you measure over (this skill is the *rate*).
- `threshold-from-the-possible` — where the number comes from once you are sampling correctly.
- `verify-the-mutant` — a mutant that does not move the measured quantity is not a survivor.
