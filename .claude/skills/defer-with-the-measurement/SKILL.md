---
name: defer-with-the-measurement
description: Answer a handed-down change request — a builder's "CONTRACT:" ask, a reviewer's requested change, an escalation from another agent or team — with the number that decides it, instead of with a verdict. Use whenever you are the integrator, gate, maintainer or reviewer holding a request you did not write and must either apply or turn down: "apply these if sound, or record why not", "should we do X?", "the other team wants us to change Y", "can you take this suggestion?", "is this worth doing?". Reach for it hardest at the symptoms, which never say "measure first": a request that names an exact constant or line, a request whose premise sounds obviously right, a reply you are about to write containing "that would be a bigger change", "out of scope", "this needs a contract change", "I don't think that's safe", or "good idea, but" — and equally at one you are about to accept because it reads as reasonable. A request turned down in prose is turned down again next wave by someone who did not have the number either.
---

# Defer with the measurement

A request you did not write arrives with a premise and an ask. Both can be true, both can be
wrong, and they fail **independently** — the most expensive mistake in this genre is turning down a
request whose premise was correct, because the reply reads as settled and nobody re-derives it.

So never answer with a verdict. Answer with the measurement that produced the verdict, so the next
reader can disagree with the *number* rather than with your judgement.

## The split that does the work

Take the request apart before evaluating it:

| Part | The question | How it fails |
|---|---|---|
| **Premise** | Is the thing it complains about real, and this big? | "169 px of dead space" — measure it. It is a subtraction. |
| **Feasibility** | Can the machinery underneath already do what is asked? | Read the limits in the code, not the docs. |
| **The ask** | Does the specific fix proposed actually work everywhere? | This is where sound requests die — on a case the requester could not see. |

A request can be `premise: true, feasible: true, ask: broken`. That is not a rejection, and writing
"no" loses the first two findings. It is a **deferral with an acceptance criterion**.

## The method

1. **Measure the premise.** Reproduce the complaint as a number, at the sizes/inputs it names and
   at two it does not. If the premise is false, say so with the number and stop — you have saved
   the change, and that is a finding worth reporting.
2. **Check the machinery.** The requester usually cannot see whether the layer below already
   supports the ask. Read its real bounds (the clamps, the caps, the enum) rather than its prose.
   "The renderer can't" and "main.js never asks it to" are very different answers.
3. **Find the case the requester could not see.** This is the step people skip. A request is
   written from one context — one screen, one phase, one tenant, one size. Enumerate the others and
   run the ask against each. If it breaks in one, you have the reason, and it is a fact.
4. **Cost it in the units of the thing.** Not "this is a big change": "+58 % fill on a phone",
   "a resize on every phase change", "288 CSS px needed against 148 available".
5. **Write the acceptance criterion.** Keep the requester's own assertion, add the promises that
   must stay green alongside it, and record where it lives. A deferral with a test named in it is a
   scheduled fix; a deferral without one is a refusal wearing a polite word.

## What the record must contain

Five fields, and all five are cheap once you have done the work:

```
request          — quoted, in the requester's words, including their proposed assertion
verdict          — DEFERRED / APPLIED / DECLINED, plus "not rejected" when the premise stood
measured         — the numbers that confirm or kill the PREMISE, and what the layer below can do
whyDeferred      — the case that breaks the ask, as a number, not as a category
acceptanceCriteria — the assertion that closes it, plus the promises that must stay green
```

Put it where the next person looks — the status file, the issue, the contract doc — not only in a
commit message.

## Tells that you are about to skip this

- Your reply contains "that would be a bigger change" and no number.
- You are about to accept a request because it is well argued. Well argued is not measured.
- You reach for the phrase "out of scope" before you have reproduced the complaint.
- The request names an exact line or constant and you have not opened it. (Also check it has not
  already been applied — see `change-request-reconciliation`.)
- You plan to record the decision only in the commit message, where nobody searching the issue
  will find it.

## Worked shape (A-MAZE, lite gauntlet round 3)

A builder asked for the portrait world band to grow toward the thumb deck, capped at
`deckTop - bandTop`, with the assertion "the gap must be under 6 * m.u".

- **Premise: TRUE.** 169 CSS px dead at 390x844, 190 at 414x896, 35 at 320x568 — confirmed in
  arithmetic and on `logs/ui-lite-ui/phone-play.png`.
- **Feasible: TRUE, and the requester did not know it.** `raycaster.js` holds the width at
  `MIN_W` 320 and grows rows to `MAX_H` 400, so all three grown aspects (0.844 / 0.826 / 1.164)
  are inside its range. `main.js` simply hard-codes `cssW * 0.75` in portrait and never asks.
- **Ask: BROKEN, on the screen the builder could not see.** The cap is the deck, and the deck is
  hidden outside play. On the title screen the cap becomes the floor: the portrait title needs
  288 CSS px under the band at 390x844 and growing to the floor leaves 148. So the band must be
  one height while playing and another on the title — a phase-dependent layout, from a function
  that runs on resize only, with a renderer resize on every phase change and +58 % phone fill.
- **Recorded**, all four of those, with the builder's own assertion kept as the acceptance test.

The deferral took about fifteen minutes and produced three facts a later wave can act on. "That
needs a contract change" would have taken one minute and produced none.
