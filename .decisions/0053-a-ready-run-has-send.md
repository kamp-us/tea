---
id: 0053
title: A ready run has `send`, and the free `tell` goes, one engine per PR and both in one release
status: accepted
date: 2026-12-27
tags: [tea, tell, send, exports]
---

# 0053 — A ready run has `send`, and the free `tell` goes, one engine per PR and both in one release

**What this decides:** you hand a Msg to a running machine without waiting by calling
`worker.send(msg)` on the run `ready` gives. The free function `tell(machine, worker, msg)` is
removed from both engines. This amends [0026](./0026-tea-owns-typed-ports-and-tell.md),
[0029](./0029-ports-live-at-program-layer.md) and [0048](./0048-tea-is-cut-not-reshaped.md) in
part.

## Context

`tell` took the machine and the run, though a run is started from exactly one machine. A caller
could pass a machine of the same types with other cells. The call compiled, and `no_cell` was then
read from the wrong table. A run that supplies its own machine cannot be asked that wrong question.

Three accepted records say otherwise:

| Record | What it says | Now |
|---|---|---|
| [0026](./0026-tea-owns-typed-ports-and-tell.md) item 5 | `tell` is "one helper" that "takes the target run as an argument", exported from each engine's entry | It is a member of the ready run. Neither entry exports a helper for it. |
| [0029](./0029-ports-live-at-program-layer.md) item 5, and its constraint that tea's `tell` never waits | `tell` stands, under that name | The behavior stands: never waits, and answers `queued`, `stopped` or `no_cell`. The name and the call shape change. |
| [0048](./0048-tea-is-cut-not-reshaped.md) | tea is cut, not reshaped, and [0047](./0047-one-concept-one-export.md)'s unshipped slices "are not built" | One exception. 0047 planned `tell(msg)` on the booted run; this builds that one member, as `send`. |

## Decision

1. **`send` is on the ready run only.** The handle `run` gives while booting has none, in its type
   or at run time. So the booting handle and the ready run are two objects on both engines.
   A caller that compares handles, or keys a `Map` by one, uses the ready run throughout. Its own
   `ready` gives that same object back.
2. **`send` is bound to its run.** A detached `send` and a spread of the run keep the same
   destination: that run's line, machine and State. A spread is a new object, so it keeps the
   destination and not the identity.
3. **The answer is unchanged.** `TellAnswer` keeps its name and its words: `stopped` first, then
   `no_cell`, else `queued`. Both engines still decide it in the one place that owns admission,
   `tellRun` in `src/internal/engine/tell.ts`.
4. **The check happens when the send happens.** On the Promise engine that is the call. On the
   Effect engine `send(msg)` returns an Effect: nothing is checked or queued until it runs, and
   running it twice sends twice.
5. **An object cast past its type gets no message from tea.** `{}` has no `send`, so calling it
   throws JavaScript's plain `TypeError` at the call, on both engines. On the Effect engine that is
   before any Effect exists. tea's "needs a run handle" error is not kept for it.
6. **One replacement PR per engine, in one release.** The Promise engine's PR carries this record;
   the Effect engine's follows. Each removes its `tell` in the PR that adds its `send`
   ([0016](./0016-removal-lands-in-a-minor-at-0x.md)), with a breaking changeset. No version is
   published between the two.
7. **No alias, no deprecated copy and no codemod.** Callers are edited by hand.

This does not reopen 0047. Its mass rename stays superseded, and no other free function moves onto
a handle because of this record.

The host's side is as 0029 left it. The host finds a run, makes ids, decides who may send, retries,
and validates a Msg that comes from outside the program. `send` reads the State, not the shape of
the Msg.

## Consequences

- Passing the wrong machine is no longer possible, so no check for it is needed.
- Between the two PRs, `main` has `send` on the Promise engine and `tell` on the Effect engine. A
  release waits for both.
- Code that relied on `ready` resolving to the handle `run` gave must change, though nothing in
  its types says so. The changesets name it.
