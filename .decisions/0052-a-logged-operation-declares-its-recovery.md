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
that declares nothing is refused before anything is loaded or sent. This amends four
decisions. [0038](./0038-engine-owned-durable-log.md), in two points: an owed delivery is no longer
always handed to its handler again, and a receiver's answer the message schema refuses, before anything
is written, no longer ends the activation. [0040](./0040-running-agents-resume-on-wake.md): no resume path of
tea's dispatches `agent_boot` over a log that still owes work.
[0050](./0050-an-owed-cmd-is-written-once-and-a-checkpoint-is-due-by-bytes.md): a restored Cmd goes to its
handler on a wake only as declared.
[0046](./0046-a-log-store-wakes-from-its-latest-checkpoint-and-holds-only-the-tail.md), in decision 3
alone: the live store may keep the answers of work still owed past a checkpoint
([below](#what-the-live-store-keeps)). A run on any other store is unchanged.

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
- **One owner.** The loop both engines share applies the choice. Whether a resume Msg may go out is its
  answer too: `run` on an agent, `bootResume` and `autoBoot` ask it, and a host over a log sends none. A wake first folds what the log
  holds, with no outside call. Work the final State no longer asks for is confirmed as before. The
  rest is settled by its choice.
- **Only evidence settles or re-sends.** `settled` carries the receiver's first recorded outcome,
  read once by the Cmd's own schemas. `cannot_land` alone allows a re-send after a query. What a
  `receipt` cell gives on its second call is evidence of the same kind. "Not found", a throw, a
  timeout and an answer the schemas refuse all leave the work owed.
- **The log's own answers count.** An answer the log keeps is compared with the new one whatever form
  each has, whether the cell returns it or dispatches it. One that contradicts it is not folded, and
  where nothing can be compared the work is not sent over it. A kept answer alone never confirms a
  delivery. The two are compared whole, in the form the store's own schema keeps, so a field the schema
  drops is no difference and one it keeps is. A store you wrote yourself does not say what it drops, so there any
  added field is a difference. A checkpoint drops the messages settled before it, so for a delivery older
  than the newest one the store goes back along the checkpoints, whose lists of settled messages name its
  answers, to the step that issued it. That is one small read a checkpoint, once a wake, and nothing new is written.
  A person's `answerTo` is decided over the same history: the first reply stands and the work is confirmed.
  An answer that cannot be read back leaves the delivery owed and nothing is sent. The comparison reads by id and never scans the log, so an answer a cell saved under a part
  of its own is found under that part only.
- **A refused message is not a failed write.** The store refuses a message before it writes, and the log
  is as it was. When that message is what a receiver gave back, it proves nothing, so the work stays owed
  and the run goes on. A write that started and failed leaves the log unknown, and still ends the
  activation as [0038](./0038-engine-owned-durable-log.md) decided. The refusal is one tagged class
  inside tea ([0011](./0011-errors-as-data.md)); a caller sees it as the notice's `cause`.
- **A re-send that throws or returns `owed()` is a report, not the end of the boot.** The notice carries the error, the key
  and the next step, and independent work goes on. A log that cannot be written still ends the run.
- **Owed is visible.** Work left owed is reported as an `UnresolvedDeliveryNotice` with its key and
  the next check, and does not hold up the rest of the run. `driveToDone`, and so an agent's `run`,
  rejects and names it instead of waiting. An agent's own deadline does not count as something to
  wait for, because it can only fail the run.
- **The first call keeps its meaning, but not without a key.** What a first call returns or throws
  settles it as before, and `owed()` from it is not reported. Its `key` is read before it is sent: a
  key that throws, is empty or is not a string fails that dispatch with nothing sent, because the
  work could not be looked up later. A drive ends on that error at once. On a wake the same fault is a notice with no key and the fault as
  its `cause`, and independent work goes on.
- **An agent declares it where it is known.** `recovery` on `tool()`; `modelRecovery` on
  `defineAgent` for the model call and the summary. A wrapper given to `.with` declares again
  unless it returns the same cell. The agent also says whether its State still waits on a call, by
  turn and `callId`. A model call the log keeps without an id refuses the wake before any of this
  ([0050](./0050-an-owed-cmd-is-written-once-and-a-checkpoint-is-due-by-bytes.md#amendments)). A router used
  without an agent is not asked.
- **No format change.** The declaration is code. The log's records are as they were.

## What the live store keeps

Decision 3 of [0046](./0046-a-log-store-wakes-from-its-latest-checkpoint-and-holds-only-the-tail.md) trims
everything below an acknowledged checkpoint except the admissions its anchor carried and the settled-ID
window. That still holds for the store's rows, indexes and stored forms. Beside them the live store may now keep:

- **Answers of work still owed.** The progress and answer messages of a delivery it follows stay in memory
  across checkpoints. It follows a delivery issued since the last checkpoint and still owed at the next one, and
  one whose answers it looked for behind a checkpoint.
- **Links between checkpoints.** For each checkpoint a lookup passed: its position, the one before it, the last
  delivery issued by then and where answers to work still owed were settled. Later lookups share them.

Cleanup happens when a checkpoint is acknowledged, not when a delivery is confirmed. It drops the answers of
work no longer owed, and all the links if no delivery is followed then. The checkpoint cadence sets no limit on
this data. The log already holds the answers. A fresh store starts without the in-memory copies and links and
rebuilds them as needed. The rest of 0046 stands: what a checkpoint holds, the tail a wake replays and the
full read that each `readLog()` makes.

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
run. `run`, an agent's `run` and `useMachine` ask for the declarations where the store's type says
it keeps a log. A store widened to `Store<S>`, an agent whose tools are typed only as a list, and
`createAgentHost` are refused at start and not by the compiler.

`withinMs` limits a question. Nothing limits a handler called again: one that never returns holds up
the boot, and the notices behind it, until its own time limit ends it.
