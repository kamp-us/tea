---
id: 0052
title: A logged operation declares what a restart may do with it
status: accepted
date: 2026-12-27
tags: [tea, persistence, agent, recovery]
---

# 0052 — A logged operation declares what a restart may do with it

**What this decides:** On a store that keeps a log, every `interpret` cell says what a restart
may do with a Cmd whose reply never came back: `repeat`, `receipt`, `query` or `hold`. The
declaration rides on the cell itself, put there by `recover(handler, choice)`. A run with a cell
that declares nothing is refused before anything is loaded or sent. This amends
[0038](./0038-engine-owned-durable-log.md) in part: an owed delivery is no longer always handed to
its handler again. A run on any other store is unchanged.

## Context

[0038](./0038-engine-owned-durable-log.md) made a wake hand every owed delivery to its handler
again. The log cannot tell a request that never left from one that landed and whose reply was
lost. For a read the second send is harmless. For a build, a charge or an email it is a second
build, charge or email, and nothing told the author that the choice had been made for them.

tea cannot see the receiver, so it cannot make the choice. The delivery id does not help either:
it names a place on this run's log, and the receiver has never heard of it.

## Decision

- **Four choices, by what the receiver does.** `repeat`: a second send is harmless. `receipt`: the
  receiver writes a business key, the canonical input and its first outcome in one step, so a
  second send returns the first outcome. `query`: the receiver can be asked. `hold`: none of these,
  so a person looks.
- **One owner.** The loop both engines share applies the choice. A wake first folds what the log
  holds, with no outside call. Work the final State no longer asks for is confirmed as before. The
  rest is settled by its choice.
- **Only evidence settles or re-sends.** `settled` carries the receiver's first recorded outcome,
  read once by the Cmd's own schemas. `cannot_land` alone allows a re-send after a query. "Not
  found", a throw, a timeout and an answer the schemas refuse all leave the work owed.
- **Owed is visible.** Work left owed is reported as an `UnresolvedDeliveryNotice` with its key and
  the next check, and does not hold up the rest of the run. `driveToDone`, and so an agent's `run`,
  rejects and names it instead of waiting.
- **The first delivery does not change.** The choice is read only when a restart finds work owed.
- **An agent declares it where it is known.** `recovery` on `tool()`; `modelRecovery` on
  `defineAgent` for the model call and the summary. A wrapper given to `.with` declares again
  unless it returns the same cell.
- **No format change.** The declaration is code. The log's records are as they were.

## What was refused

- **`repeat` as the default.** It is what [0038](./0038-engine-owned-durable-log.md) did, and it is
  silent exactly where it costs most.
- **A table of policies beside `interpret`.** Two lists of the same names drift apart.
- **Reading a choice from the handler's result tag.** An `Ok` or an `Err` says what this call saw,
  not what became of an earlier one.

## Consequences

Breaking for every run on a log store, in a minor
([0016](./0016-removal-lands-in-a-minor-at-0x.md)): each cell needs a declaration. A cell the start cannot
see, a hand-written Cmd behind a proxy that lists no names, is refused when its Cmd is about to
run. An agent on a store whose type was widened to `Store<S>` is refused at start and not by the
compiler.
