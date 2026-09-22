---
name: listen-before-you-trigger
description: Catch a gate that counts a one-shot event but installs its listener after the thing that fires it, so the count is structurally always zero. Use whenever a test or harness subscribes to events, hooks a console, intercepts network calls, records logs, or counts transitions, and especially at the symptoms, which never say "ordering": a counter that is always 0 while its neighbours climb, "it never fires", "the event isn't emitted", a gate that has never once passed, "0 wakes" next to "15 telegraphed" and "10 hits taken", an assertion nobody can remember seeing green, or a failure whose message contradicts other numbers in the same report. Also use before blaming production code for an event a harness says is missing.
---

An event that fires **once**, on a transition, is gone by the time a late subscriber exists. A
counter for it then reads 0 for ever, and the gate built on it reads as a product bug.

## The failure, concretely

A browser gate asserted `no creature ever noticed the player`. It had never passed. The report it
failed on said:

```
wakes: 0,  winds: 15,  playerHits: 10,  enemyHits: 3,  kills: 1
```

Fifteen creatures wound up to strike and ten of their blows landed. They had noticed. The harness
did this:

```js
await page.evaluate(() => { /* teleport the player next to a sleeping creature */ });
await page.evaluate(() => { window.__off = subscribe((s) => { /* count enemyWake */ }); });
```

Two `page.evaluate` calls are two round trips. The simulation ran for the whole gap with the player
standing next to the creature, the creature woke, `enemyWake` fired into an empty room, and the
listener arrived afterwards. Swapping the two blocks gives `wakes: 2`.

## Why it survives review

Every individual piece is correct. The emitter is correct, the subscriber is correct, the assertion
is correct, and the staging is correct. Only their **order** is wrong, and order is the one thing a
diff of any single block cannot show. The file in question even carried a comment thirty lines
below recording the *same* class of mistake from an earlier wave — that is how invisible it is.

## The rule

**Install every observer before the first action that could be observed.** In a harness, that means
the subscription block moves to the top, above staging, above teleports, above navigation — not
just above the assertion.

Watch for these gaps, each of which is enough:

- two separate `evaluate` / IPC / RPC round trips with a live clock in between
- `await` of anything at all between staging and subscribing
- a page navigation or reload after the listener was attached (it is gone)
- a subscription inside a `beforeEach` that runs after a fixture already acted
- console/log capture attached after the module under test was imported
- a network interceptor installed after the first request was issued

## The diagnostic that identifies it in one step

**Read the counters that DISAGREE.** A one-shot counter at 0 beside continuous counters that are
plainly non-zero is not a product bug; it is a window that opened late. Before touching the
production code, ask: *could the thing I am counting have already happened?*

Then prove it with a control: run the unchanged harness against a known-good build. In the case
above, the HEAD control's numbers were **byte-identical** — same 28 swings, same 10 hits taken,
same 0 wakes — which rules out "the change broke it" in one run and points squarely at the harness.

## After you fix it

A gate that has never passed has also never been *calibrated*. When it finally goes green, confirm
it can still go red: break the thing it guards on purpose and watch it fail. A counter that now
reads 2 instead of 0 proves the listener works; it does not yet prove the assertion is worth
keeping.

## Related

- `gate-reads-the-subject` — the number is honest, the claim attached to it is not.
- `verify-the-mutant` — make a newly-green gate fail on purpose before trusting it.
- `staged-subject-shots` — the same disease in pictures: staging that happens after the shutter.
