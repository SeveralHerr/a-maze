---
name: keep-the-probe
description: Turn the throwaway script you wrote to check whether a defect still exists into a kept gate, before you delete it. Use whenever you are verifying a finding from someone else — a critic's list, a previous round's open issues, a bug report, a "is this still broken?" question — and especially at the symptoms, which never say "keep this": "that one's already fixed", "I can't reproduce it", "this looks clean now", "let me just check quickly", "probe.mjs", "scratch", "tmp-check", a file you created under a scratchpad and are about to `rm`. Also use before closing any issue whose evidence is a run you did by hand: a defect proven absent by a script nobody kept is a defect with nothing holding it down, and it comes back silently.
---

# Keep the probe

You write a small script to answer "is this still broken?". It says no. You delete it and close the
issue.

That is how the same defect is found three times. The probe you just deleted was a **test you had
already written** — it staged the subject, it computed the property, and it read the real code. The
only thing it was missing was an `assert` and a home.

## The rule

**Before deleting a verification probe, ask what it would take to keep it.** Usually: one assertion,
a `test(...)` wrapper, and a move from the scratchpad into the module's test file. That is minutes.
Re-finding the defect in two waves is not.

Keep it *especially* when the answer was "already fixed", because that is the case with no other
evidence behind it. A defect that is currently failing has a red gate somewhere. A defect that is
currently passing, and was proven so by hand, has nothing.

## Promoting a probe to a gate

1. **Assert what you eyeballed.** The probe printed `clean` / `PROBLEMS -> …` and you read it. The
   gate asserts it. Same computation, different last line.
2. **Add a vacuity floor.** A probe you drove by hand cannot pass empty — you would have noticed a
   blank output. A gate can. Assert the subject was actually present: `sawBanner`, `>= 4000 frames`,
   `texts.length >= 2`. See `contract-derived-gates`.
3. **Derive the inputs instead of pasting them.** The probe hard-coded the strings, sizes or cases
   you happened to try. The gate reads them from the file that declares them. This step pays for
   itself more often than it has any right to (below).
4. **Drive it red.** A gate that has never failed is not evidence. Mutate the thing it guards and
   watch it fire. See `verify-the-mutant`.
5. **Say in the docblock that it was a probe, and what it proved absent.** A future reader deleting
   a "redundant" test needs to know a defect used to live there.

## Step 3 is the one that pays

This is not tidiness. A probe covers the cases you thought of while hunting one bug; the gate
covers the cases that ship.

Worked example (A-MAZE, lite gauntlet round 3). A critic's last open finding was "the banner
overprints the LIFE panel". A twelve-line probe raised `notice('Map Found')` at every viewport and
reported `clean` at all fourteen combinations. Deleting it there would have closed the issue
correctly and learned nothing.

Promoted instead — same probe, but with the notice strings **read out of `deep-fx.js`, `main.js`
and `hud.js`** rather than the one string the probe had used — it went red on the first run, and
the finding was real: `notice()` hangs its plaque 10 px off the left edge of a 390x844 phone for a
44-character string (254 UI px of plaque on a 234 px surface), because the "does this fit a phone"
rule lives at one call site instead of inside `notice()`, and eleven other callers have no guard.

The hand-written probe could not have found that. The derived gate found it in one run.

## When a kept probe finds something you should not fix here

Record it, gate around it, and say so **in the test**: exclude precisely the case that fails, name
it, and name where the fix belongs. An exclusion that says why, and that will be deleted by the fix
it names, is a gate. A silent one is an allow-list that re-arms — see the note in `CLAUDE.md` about
suppressions that match nothing.
