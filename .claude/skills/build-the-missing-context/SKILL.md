---
name: build-the-missing-context
description: Reproduce a defect that only happens somewhere you are not — "it breaks on itch.io", "only in the embed", "works locally, broken in production", "only on my phone", "only in Safari", "only for the first visitor", "only when it's slow" — by building the missing context locally BEFORE reasoning about the cause. Use whenever a bug report names a place rather than a step, whenever the reporter has already guessed the cause ("I think it's the fullscreen"), and at the symptoms, which never say "context": "I can't reproduce it", "it works on my machine", "some users say", "intermittent", "sometimes the controls don't respond", "it's fine when I test it". Also use before accepting any browser, device or harness measurement as evidence — a harness that quietly stopped delivering input reads exactly like a feature that is broken.
---

# Build the missing context

A defect that only happens *there* is a defect in a **context** your local run does not have. The
context is usually one thing, it is usually cheap to stand up, and until it exists every hypothesis
about the cause is free — including the reporter's, including yours.

## The failure this prevents

A player reports: *"the buttons and the directional movement don't always work on itch, and there
are reports on multiple browsers. I think it's a fullscreen problem — maybe go fullscreen when the
logo appears."*

Three hypotheses arrive with the report, and every one of them can be argued for in the code:
fullscreen is refused outside a gesture, pointer lock fights fullscreen, focus loss auto-pauses.
Reading the code produces a plausible story for each. None of them was the bug.

The game runs on itch.io **inside an iframe**, and a frame does not own the keyboard until
something focuses it. Stood up locally as a twenty-line page with an `<iframe src="/">`, the
measurement took two minutes:

| state | `child document.hasFocus()` | keydowns delivered to the game |
|---|---|---|
| framed, freshly loaded, nothing clicked | `false` | **0 of 3** |
| after `window.focus()` from inside the frame | `true` | **3 of 3** |

The fullscreen path was already correct. The fix was four lines in a new module, and it would not
have been found by reading, because the file that was wrong did not exist.

## The method

**1. Name the context, not the cause.** Read the report for the *place*: embed, phone, Safari,
production, cold cache, first visit, offline, slow link, second monitor, another timezone. Write it
down as a noun. "I think it's the fullscreen" is the reporter's hypothesis; the noun is `iframe`.

**2. Stand the context up locally, as a file you keep.** It is almost always smaller than you
expect — an iframe host page, a throttled profile, a fresh browser profile, a `--device-scale`
flag, a `Clear-Site-Data` reload, one `TZ=` env var. Keep it next to the tool that needs it
(`tools/embed.html`), give it a comment saying which report it was built for, and make sure it is
excluded from whatever ships.

**3. Take the RED measurement first, as a number.** Not a screenshot — a count, a boolean, a
duration. "0 of 3 keydowns delivered" is a fact a later run can contradict. "The controls felt
dead" is not.

**4. Only now read the code.** With the red number in hand, the search is narrow and the reporter's
hypothesis is testable rather than persuasive.

**5. Take the GREEN measurement in the same harness, in the same session.**

## Verify the harness before you trust it

A harness measuring the wrong thing is the standard way this method fails, and it fails *toward*
confirming you. Three checks, all cheap:

- **Positive control, same page, same minute.** Before reading a negative result as evidence, make
  the harness produce a positive one. In the session above, the automated key dispatch delivered
  three presses early on and **zero to either frame** twenty minutes later — the window had been
  occluded. Without the control, "no keys arrived after the fix" would have read as a failed fix.
- **Check the page is actually live.** `document.visibilityState === 'hidden'` freezes `rAF`, Web
  Animations and `requestFullscreen`. A splash frozen mid-animation and a fullscreen request that
  silently does nothing are both *that*, not your code.
- **Say which half is measured.** If a clause cannot be re-measured, report it as unmeasured. A
  result stated at the confidence of the clause you did verify is how a wrong fix ships green.

## Answer the reporter's hypothesis with a measurement

The reporter guessed a cause. Do not leave it hanging — a guess that is never addressed gets
re-raised, and a guess that is dismissed without a number reads as settled and stops being
re-derived. For each guess give: **premise** (is the thing they described real?), **already done?**
(is it in the tree?), **would it fix it?** (the number). In this case: premise TRUE (the embed is
small and fullscreen helps), already done TRUE (the first gesture of any kind already asks —
including the press that skips the logo), would it fix it FALSE (fullscreen cannot be requested
without a user gesture, so "at the logo" is not available; and the frame that never had the
keyboard never gets a gesture to begin with — which is why the fix has to come before fullscreen,
not from it).

## Scope discipline

A shared checkout often holds somebody else's half-finished work. When gates go red, prove your
change *cannot* reach them (check the failing file's imports) and report the failures as
pre-existing rather than fixing them. And never use `git stash` to "look at" a tree — it reverts
every tracked file, including yours. `git diff` looks; a worktree isolates.

## Related

- `shared-worktree-guard` — recovering work another agent (or your own stash) wiped.
- `keep-the-probe` — the harness you just built is a gate; do not delete it.
- `contract-derived-gates` — derive the new gate's inputs from the source, not a transcription.
