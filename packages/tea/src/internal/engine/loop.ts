/**
 * The core loop both engines run (#280, spike #264). It does five things and
 * nothing else: it keeps one serial tail, folds a Msg into a transition, saves
 * before any effect, reconciles the running Subs, and runs the transition's
 * Cmds, dispatching what they return. It has no special case for any built-in.
 *
 * One loop, not one per engine (#283). The loop calls a handler and a runner
 * through erased signatures and awaits a Promise either way, so an engine's
 * own types never pass through it. The Effect engine turns each handler and
 * runner into a fiber at its own edge, run with the services the caller
 * provided, so Effect services (`R`) reach every handler without the loop
 * carrying a type slot for them — the gap spike #260's generic loop left open.
 * Sharing the loop is also what makes the two engines' traces identical: the
 * fold, the save order and the built-ins are the same code.
 *
 * Everything else `run` offers is an {@link Extension} built on eleven points:
 *
 *   1. `update`    — middleware over the fold. Returning `null` means "no
 *                    transition": no save, no effects, no commit.
 *   2. `interpret` — middleware over one Cmd's handler call; it maps what the
 *                    handler returned to the Msgs to dispatch, if any.
 *   3. `store`     — a wrapper over the store the caller handed `run`.
 *   4. `installed` — called once a transition's State is past its save and its
 *                    Subs are reconciled, before its first Cmd's handler starts.
 *                    This is Elm's `view`: it never waits on a Cmd (#695).
 *   5. `commit`    — called after a transition's effects, with the Msg and the
 *                    committed State, even when a Cmd handler threw. Boot
 *                    passes `undefined` for the Msg.
 *   6. `saveFailed` — called when a transition's save rejects, before that
 *                    rejection reaches the dispatch caller.
 *   7. `subFailed` — called when a Sub's failure stops the run, before the
 *                    engine is told to stop it.
 *   8. `halted`    — called when an extension halts the run with an error.
 *   9. `drained`   — called once no Msg can fold any more, so the State is the
 *                    run's last: `stop()` has finished with the queue, the
 *                    host's or the one a failure started.
 *  10. `ctx`       — keys added to the ctx every Cmd handler receives, so a
 *                    handler that runs another handler inside its own can reach
 *                    the same machinery the loop applies to it.
 *  11. `answer`    — parse a later answer against its persisted Cmd, before
 *                    durable admission; the Cmd boundary owns this rule.
 *
 * An extension may also add methods to the run handle (`handle`). Array order
 * is nesting order: the first extension's middleware is the outermost, and
 * `installed` and commit callbacks run first to last. `builtinExtensions`
 * (`./builtins`) fixes that order for every engine; it is not a user-facing
 * plugin API (#268).
 *
 * `stop()` is the core's own lifecycle, because the gate it drives is what every
 * dispatch passes through: open → draining → closed, or → abandoned when
 * `stop()` gives up on the queue (ADR 0025), never backwards.
 */

import { describeError } from "../../describe-error";
import type {
  CellResult,
  DeliveryId,
  Dispose,
  Sub,
  SubEntry,
} from "../../pure/core";
import {
  __DEV__,
  type CmdEdge,
  cmdEdge,
  deliveryId,
  desiredSubs,
  detachWork,
  followUps,
  isOwed,
  type Owed,
} from "../../pure/core";
import type {
  DispatchOptions,
  LogAppend,
  LogCommit,
  LogMessage,
  OnError,
  RuntimeErrorContext,
  RuntimeErrorPhase,
  Store,
} from "../../runtime-types";
import {
  DispatchDiscardedError,
  DisposeTimeoutNotice,
  DrainTimeoutNotice,
  QuiescenceTimeoutError,
  RuntimeDiscardedError,
  RuntimeDiscardNotice,
  StoreRefusedError,
} from "../../runtime-types";
import { integer } from "../persistence/durable-log/codec";
import type { OwedEffect } from "../persistence/durable-log/durable-effects";
import { messageId, replayApplied } from "../persistence/durable-log/format";
import type { AnswerDecision } from "../persistence/durable-log/operations";
import {
  MessageRefusedError,
  refusalMessage,
} from "../persistence/durable-log/refusals";
import { deepEqual } from "../persistence/trace-replay";
import { type InstalledStateRead, installedState } from "./installed-state";
import {
  ANOTHER_ANSWER,
  type KeptAnswers,
  type LoopRecovery,
  parseAnswer,
  type RecoveryAnswer,
  RecoveryUndeclaredError,
  sameAnswer,
  UnresolvedDeliveryNotice,
  unkept,
} from "./recovery";
import { restore } from "./restore";
import {
  handlerFailed,
  handlerOwed,
  keptAnswer,
  LogWriteFailure,
  readsReceipt,
  storeSession,
} from "./store-session";
import type { SubAdmission } from "./sub-gate";

/** Owed work ready for its handler. */
type HandedWork<C> = {
  /** The delivery as the log keeps it. */
  readonly owed: OwedEffect<C>;
  /** What its def restores from a State; `null` when that State does not ask for it. */
  readonly effect: C | null;
  /**
   * Whether the State that issued it asked for it. If so, a later `null` says the run has
   * since dropped the work; if not, the def's `restore` is not the inverse of its `keep`.
   */
  readonly asked: boolean;
};

// === The extension points ===

/** A fold's result: the next State and the Cmds it emits. */
export type Transition<S, C> = readonly [S, readonly C[]];

/** One fold step. `null` means the Msg produced no transition. */
export type Step<S, M, C> = (state: S, msg: M) => Transition<S, C> | null;

/**
 * The dispatch a Cmd handler is handed (#1060). In a logged delivery it puts
 * the Msg on the log as this delivery's answer and returns the admission,
 * which settles once the log keeps it; `part`, a whole number of 1 or more,
 * is the answer's own id, so a rerun sends the same answer under the same id.
 * It returns nothing when the Msg is refused, and outside a logged delivery,
 * where `part` means nothing.
 */
export type HandlerDispatch<M> = (
  msg: M,
  part?: number,
) => Promise<void> | undefined;

/** A caller-chosen answer part: a whole number of 1 or more. */
export function isAnswerPart(part: unknown): part is number {
  return typeof part === "number" && Number.isSafeInteger(part) && part >= 1;
}

/** Why a part was refused, in the words both engines report it with. */
export function answerPartMessage(part: unknown): string {
  return `@kampus/tea: an answer's part must be a whole number of 1 or more, not ${String(part)}`;
}

// A caller-chosen part has its own id space, so it never meets the loop's
// single answer (0) or its auto-numbered ones (1, 2, … in send order).
function answerPartId(delivery: DeliveryId, part: number): string {
  return messageId("answer", delivery, "part", part);
}

/**
 * One Cmd's handler call; resolves to the Msg to dispatch, a list of them in
 * order, or nothing. `dispatch` is what the handler is handed for Msgs it fires
 * itself, so an extension can check them on the way out.
 */
export type InterpretStep<C, M> = (
  cmd: C,
  dispatch: HandlerDispatch<M>,
  /** Mark the delivery failed. `true`: the loop reports the error itself. */
  failed?: (error: unknown) => boolean,
  /** What the handler's return crosses in place of the def's own edge. */
  edge?: CmdEdge,
) => Promise<unknown>;

/** Whether the current State has crossed this transition's save boundary. */
type SaveStatus =
  | { readonly _tag: "pending" }
  | { readonly _tag: "saved" }
  | { readonly _tag: "failed"; readonly error: unknown };

/** What the loop lends an extension. */
export interface LoopServices<S> {
  /** Route a failure with no caller to the `onError` sink. */
  report(error: unknown, phase: RuntimeErrorPhase): void;
  /**
   * Route a Cmd handler's failure with no caller to the sink, unless a drive
   * waiting on this run holds it until its stall check (`driveFailure`).
   */
  reportHandlerFailure(error: unknown, phase: RuntimeErrorPhase): void;
  /** Call `fn` for each item, routing every throw to the sink under `phase`. */
  fanout<T>(
    items: Iterable<T>,
    phase: RuntimeErrorPhase,
    fn: (item: T) => void,
  ): void;
  /**
   * Close the gate for good because of `error`, and have the engine stop the
   * run: every later dispatch is refused, the Msgs already in line still fold,
   * and then the Subs close and the final save runs (ADR 0033).
   */
  halt(error: unknown): void;
  /** The current State, or `undefined` before boot has produced one. */
  state(): S | undefined;
  /** Record a missing-cell refusal from the fold middleware. */
  refused(): void;
  /** The current State's save status; storeless State is saved immediately. */
  saveStatus(): SaveStatus;
}

/** One built-in, as the loop sees it. Every member is optional. */
export interface Extension<S, M, C> {
  readonly answer?: (cmd: C, msg: M) => M;
  /**
   * What a logged run writes of an owed Cmd and what it hands the handler: the
   * def's `loggedCmd`, or the Cmd as it is. A plain Cmd an agent owns and no
   * longer waits on is handed out as `null` too (`internal/owed-calls`).
   */
  readonly logged?: {
    readonly keep: (cmd: C) => C;
    readonly restore: (cmd: C, state: S) => C | null;
    /** What a receiver's record of this Cmd settles as; throws on one that is none. */
    readonly recorded: (cmd: C, record: unknown) => unknown;
    /** Which Msgs are this Cmd's outcome; `undefined` when any could be. */
    readonly outcomes: (
      cmd: C,
    ) => ((msg: { readonly _tag: string }) => boolean) | undefined;
    /** Why the machine refuses to run this owed Cmd at all, or `null`. */
    readonly refusal: (cmd: C) => string | null;
  };
  readonly update?: (next: Step<S, M, C>) => Step<S, M, C>;
  readonly interpret?: (next: InterpretStep<C, M>) => InterpretStep<C, M>;
  readonly store?: (store: Store<S>) => Store<S>;
  readonly installed?: () => void;
  readonly commit?: (msg: M | undefined, state: S, cmds: readonly C[]) => void;
  readonly recoveredDelivery?: (cmd: C, state: S) => void;
  readonly saveFailed?: (state: S, error: unknown) => void;
  readonly subFailed?: (error: unknown) => void;
  readonly halted?: (error: unknown) => void;
  readonly drained?: () => void;
  readonly ctx?: object;
  readonly handle?: object;
}

/** An extension is built once per run, from the loop's services. */
export type ExtensionFactory<S, M, C> = (
  loop: LoopServices<S>,
) => Extension<S, M, C>;

/** A Cmd handler as the loop calls it. */
export type LoopHandler<M> = (
  cmd: never,
  ctx: unknown,
  dispatch: HandlerDispatch<M>,
) => unknown;

/**
 * A Sub runner as the loop calls it. `fail` is how an engine edge reports that
 * a Sub's source died with an error the Sub did not turn into a Msg; the loop
 * then drops the Sub and stops the run. A user runner is never handed it.
 */
export type LoopRunner<Ctx, M> = (
  sub: Sub,
  ctx: Ctx,
  dispatch: (msg: M) => void,
  fail: (error: unknown) => void,
) => Dispose;

/** Everything the loop needs from `run`. */
export interface LoopConfig<S, M extends { _tag: string }, C, Ctx> {
  readonly init: (loaded: S | null, ctx: Ctx) => Transition<S, C>;
  /** The innermost fold: the machine's own `update`. */
  readonly reduce: (state: S, msg: M) => CellResult<S, C>;
  readonly subs: readonly SubEntry<S>[];
  readonly runnerFor: (type: string) => LoopRunner<Ctx, M> | undefined;
  /**
   * A host's say over when a started Sub really runs (`./sub-gate`). Each runner
   * the loop starts goes through it, and `runnerFor` is asked again whenever the
   * gate starts that Sub over, so a restart uses the latest runner.
   */
  readonly gate?: SubAdmission;
  readonly handlerFor: (type: string) => LoopHandler<M> | undefined;
  /**
   * What the cell for this Cmd type declares about a restart (`./recovery`).
   * Read on a logged run only, off the same cell `handlerFor` answers.
   */
  readonly recoveryFor: (type: string) => LoopRecovery | undefined;
  /** What was thrown, without the marker this engine's edge put around it. */
  readonly unwrapped?: (error: unknown) => unknown;
  readonly store: Store<S> | undefined;
  /**
   * `"restored"` (ADR 0039): this start is a wake, not a new process. With a
   * State the store loaded, boot folds it through `init` but runs none of
   * `init`'s Cmds, writes nothing while `init` returns the loaded State
   * itself, and `stop()` skips its save only while the State is the one the
   * store is known to hold, which a refused save makes unknown. Absent, every
   * promise of ADR 0017 (point 5) and ADR 0028 holds as before. Read on the
   * snapshot path only: a store with a log, or no store, boots as it always
   * did.
   */
  readonly boot?: "restored";
  readonly ctx: Ctx;
  /**
   * The outside-in stop (`run`'s `cancellation`). Once the signal is
   * aborted, or is found aborted when boot ends, the loop queues `cancel`'s Msg
   * as the run's next Msg, starts no further Cmd and stops waiting on the
   * handler in flight. What that handler returns later reaches no one. Not
   * available with a store that keeps a log.
   */
  readonly cancellation?: {
    readonly signal: AbortSignal;
    readonly cancel: (state: S) => M;
  };
  readonly onError: OnError | undefined;
  readonly disposeTimeoutMs: number;
  readonly idleCap: number;
  readonly extensions: readonly ExtensionFactory<S, M, C>[];
  /**
   * How the engine stops the run once tea itself closed it because of a
   * failure: a Sub failed with an error it did not handle (#309), or an
   * extension halted the run, as the `stop` strategy does on a reducer throw
   * (ADR 0033). The loop has already reported the error and closed the gate to
   * new work; this does the rest — `stop()` on the Promise engine, closing the
   * run's Scope with the failure on the Effect engine. Called at most once,
   * possibly before `startLoop` has returned.
   */
  readonly stopOnFailure: (failure: RunFailure) => void;
}

/** Why tea itself stops a run, as {@link LoopConfig.stopOnFailure} hears it. */
export type RunFailure =
  /** A Sub's source died with an error the Sub did not turn into a Msg. */
  | { readonly kind: "sub"; readonly error: unknown }
  /** An extension halted the run with `error`: a reducer throw under `stop`. */
  | { readonly kind: "halt"; readonly error: unknown };

// === liveWork: "can anything still transition me without a dispatch?" ===
//
// The one read `driveToDone` needs that the public `Runtime` does not carry:
// after `start`'s chain quiesces, only a live Sub or an in-flight Cmd can still
// enqueue a transition; with neither, waiting is a leak (#68). Module-private
// and symbol-keyed so it reaches no export (the export map is the contract —
// MAINTAINING.md), yet enumerable so it survives the spread a wrapper does over
// the handle.
export const liveWork: unique symbol = Symbol("kampus-tea.liveWork");

/** The runtime's own sources of a caller-less transition, counted. */
export interface LiveWork {
  /** Live Subs — the running `machine.subs` entries. */
  readonly subs: number;
  /** Interpret handlers currently awaiting. */
  readonly cmds: number;
}

export interface LiveWorkProbe {
  readonly [liveWork]: () => LiveWork;
}

// === driveFailure: "who holds a Cmd handler's failure until the drive decides?" ===
//
// A Cmd handler's failure that has no caller to reject at (a throw on a later
// hop, or a `Cmd.define`d handler's throw or contract breach, which the engine
// sends to the sink) goes to `onError`. A `driveToDone` waiting on that run
// would then find nothing live and stall, its cause already gone. So while
// `dispatch(start)` runs to quiescence the loop holds such a failure for the
// drive, and the drive's one stall check decides what becomes of it:
//
//   - it stalls: the drive rejects with the first held failure, and every
//     other one goes to the sink, in order.
//   - it resolves, or keeps waiting on live work: every held failure goes to
//     the sink now.
//
// After that check nothing is held: a failure goes to the sink as it happens.
// Each failure is heard once, under the phase it had, as soon as its outcome is
// known. Module-private and symbol-keyed for the same reason `liveWork` is.

/** What `driveToDone` holds on the run until its stall check. */
export interface DriveWatch {
  /**
   * Stop holding, and decide the failures held so far. With `take`, the first
   * one is returned to the drive, which rejects with it. Every other one goes
   * to the sink under the phase it had. A later call finds nothing held.
   */
  release(take: boolean): { readonly error: unknown } | undefined;
  /**
   * An operation this run left owed that its State still waits on, when there is
   * one: why nothing is coming. `left` counts one the State has since given up on.
   */
  owed(left?: boolean): UnresolvedDeliveryNotice | undefined;
  /** Call `heard` each time another operation is left owed. */
  onOwed(heard: () => void): void;
  /** A failure the drive did not reject with, and can no longer hold: to the sink. */
  late(error: unknown): void;
}

export const driveFailure: unique symbol = Symbol("kampus-tea.driveFailure");

/**
 * What a drive over a log dispatches in place of a start Msg when the boot already
 * handed out the work the log owed: nothing, and it waits for that work.
 */
export const alreadyHandedOut: unique symbol = Symbol(
  "kampus-tea.alreadyHandedOut",
);

/**
 * Whether the Subs live in this State can only end the run and never move it on.
 * `defineAgent` answers it for its own deadline, so a run that waits on a call left
 * owed ends on that call and not on the deadline.
 */
export const onlyGuards: unique symbol = Symbol("kampus-tea.onlyGuards");

/**
 * Whether this run's log has handed out or holds the work its State waits on, so
 * that no resume Msg may ask for it again. The loop is the only one that knows, and
 * every resume path asks it. A shared symbol: the host can be another installed copy.
 */
export const wokeOwing: unique symbol = Symbol.for(
  "@kampus/tea:woke-owing",
) as never;

export interface WokeOwingProbe {
  readonly [wokeOwing]: () => boolean;
}

/** {@link wokeOwing}, off any run's handle. `false` for one that keeps no log. */
export function bootHasWork(handle: object): boolean {
  return (handle as Partial<WokeOwingProbe>)[wokeOwing]?.() === true;
}

export interface DriveFailureProbe {
  readonly [driveFailure]: () => DriveWatch;
}

// === post: the one entry onto the line that waits for nothing ===
//
// What `tellRun` stands on (ADR 0029, item 5). Module-private and symbol-keyed for
// the same reason `liveWork` is: it reaches no export, and it survives the
// spread a wrapper does over the handle.
export const post: unique symbol = Symbol("kampus-tea.post");

/**
 * What a ready run's `send` answers, at once, about the Msg it was handed, the
 * same on both engines. It says where the Msg stands at that moment and nothing
 * about how it ends.
 *
 *   - `"queued"`: the Msg is on the receiver's line. It has not been handled.
 *   - `"stopped"`: the receiver is stopping or has stopped, so the Msg is not on
 *     its line and never will be.
 *   - `"no_cell"`: the receiver's current State has no cell for the Msg, so the
 *     Msg is not on its line. That reads the State as it is now, not the State
 *     the Msgs already in line will leave.
 */
export type TellAnswer = "queued" | "stopped" | "no_cell";

/** A run handle `tellRun` can reach the line of. */
export interface Postable<S, M> {
  readonly [post]: (msg: M, takes: (state: S) => boolean) => TellAnswer;
}

/** The members the core itself puts on the run handle. */
export interface LoopHandle<S, M>
  extends LiveWorkProbe,
    DriveFailureProbe,
    WokeOwingProbe,
    Postable<S, M>,
    InstalledStateRead<S> {
  dispatch(msg: M, opts?: DispatchOptions): Promise<void>;
  dispatchOnce(msg: M, opts?: DispatchOptions): Promise<void>;
  getState(): S;
  ready: Promise<unknown>;
  idle(): Promise<void>;
  stop(): Promise<void>;
}

// Default `onError` sink: re-throw on a fresh macrotask so the failure reaches
// the host's global error handler instead of vanishing — surface, not swallow
// (invariant 6).
//
// A `RuntimeDiscardNotice` is NOT a failure of the runtime's own contract — a
// host tearing a runtime down with Cmds in flight (a React ctx change, a
// navigation) is legal, merely lossy. Rethrowing it would make every
// unmount-during-fetch an uncaught error for consumers who never configured a
// sink, so the default WARNS: loud enough that the silent discard #365
// describes cannot happen again, never fatal. A configured `onError` sees
// `"discard"` like any other phase and can route or ignore it.
//
// The branch keys on the ERROR CLASS, never on `context.phase`: `report`
// hands a THROWING consumer sink's own error back here with the phase it was
// handling, so a phase-keyed branch would warn away a broken sink and re-create
// the very silent failure this exists to remove.
//
// Everything else is rethrown on a fresh macrotask, which ends a Node process
// and every run in it: a failing Sub (`"sub"`) on a run with no sink keeps that
// behaviour on purpose. A store that refuses a second writer never gets here by
// omission: a run on one must pass an `onError`, held by its type
// (`StoreAndOnError`, ADR 0031) and, where the type was thrown away, by each
// engine's `run` refusing to start (`./builtins`). So there is no case here for
// `StoreConflictError`: one that arrives came through a throwing sink, or from a
// store that does not say what it is, and both stay loud.
export function defaultOnError(
  error: unknown,
  _context: RuntimeErrorContext,
): void {
  if (error instanceof RuntimeDiscardNotice) {
    console.warn(error);
    return;
  }
  setTimeout(() => {
    throw error;
  }, 0);
}

/**
 * Report to `sink`, and to the default sink if `sink` itself throws, so a broken
 * sink cannot make a failure silent. For a failure outside the loop, which
 * cannot reach its own `report`.
 */
export function sinkOrDefault(
  sink: OnError,
  error: unknown,
  context: RuntimeErrorContext,
): void {
  try {
    sink(error, context);
  } catch (thrown) {
    defaultOnError(thrown, context);
  }
}

/**
 * The rejection of a dispatch into a run whose gate is closed: `stop()` has
 * returned, or a built-in halted it. Internal, so the Promise engine's
 * rejection reads as before, an `Error` with this message; the Effect engine
 * reads the class to fail the dispatch with `Stopped`.
 */
export class RuntimeStoppedError extends Error {
  constructor(readonly msgType: string) {
    super("@kampus/tea: runtime stopped");
  }
}

/** One started Sub: its type, the cleanup its runner returned, and whether it failed. */
class RunningSub {
  dispose: Dispose = () => {};
  failed = false;
  constructor(readonly type: string) {}
}

/**
 * The Msgs on the line, per Msg type: one more when a Msg joins the tail, one
 * fewer when its turn comes. Types and counts only, so a sink that logs what
 * this reports never sees a Msg's payload.
 */
class MsgLine {
  private readonly counts = new Map<string, number>();

  joined(type: string): void {
    this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
  }

  reachedTurn(type: string): void {
    const left = (this.counts.get(type) ?? 0) - 1;
    if (left > 0) this.counts.set(type, left);
    else this.counts.delete(type);
  }

  /** The counts now, in a fresh object later turns cannot change. */
  snapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counts);
  }
}

/**
 * Start the loop. Returns the handle synchronously; boot runs as the FIRST entry
 * on the serial tail. Save-then-effects ordering is structural: every
 * transition installs State, awaits the save, reconciles Subs, tells `subscribe`
 * listeners, runs the Cmds, then calls the commit callbacks — even when a Cmd
 * handler throws.
 */
export function startLoop<S, M extends { _tag: string }, C, Ctx>(
  config: LoopConfig<S, M, C, Ctx>,
): LoopHandle<S, M> {
  const { idleCap, disposeTimeoutMs } = config;
  const onError: OnError = config.onError ?? defaultOnError;

  // Two failures are reported where they happen and then reject the step that
  // caused them: a throw an update middleware reports under "reduce" and
  // rethrows, and a Sub runner that throws as it starts ("sub", in
  // `reconcileSubs`). A Msg with no caller must not report that same error
  // again on rejection. Other phases stay visible, including each refusal after
  // a failed boot.
  const reportedThenRejected = new WeakSet<object>();

  // The drives waiting on this run for their stall check (`driveFailure`). Each
  // holds the Cmd handler failures that reach the sink while it waits, and
  // `marked`, the errors a handler threw on a step with no caller, so that
  // `reportUndelivered` can tell one from every other failure with no caller (a
  // save, a stopped gate, detached work).
  interface DriveHold {
    readonly marked: Set<unknown>;
    readonly held: {
      readonly error: unknown;
      readonly phase: RuntimeErrorPhase;
    }[];
  }
  const drives = new Set<DriveHold>();

  // A throwing sink routes THAT throw through `defaultOnError`, with the context
  // the sink was handling, so it cannot re-create a silent failure.
  function report(error: unknown, phase: RuntimeErrorPhase): void {
    if (
      (phase === "reduce" || phase === "sub") &&
      typeof error === "object" &&
      error !== null
    ) {
      reportedThenRejected.add(error);
    }
    const context: RuntimeErrorContext = { phase };
    try {
      onError(error, context);
    } catch (sinkError) {
      defaultOnError(sinkError, context);
    }
  }

  // Throw-isolated fanout: one bad consumer never strands its siblings
  // (invariant 6). The single home for that isolation discipline.
  function fanout<T>(
    items: Iterable<T>,
    phase: RuntimeErrorPhase,
    fn: (item: T) => void,
  ): void {
    for (const item of items) {
      try {
        fn(item);
      } catch (err) {
        report(err, phase);
      }
    }
  }

  // `state` is late-initialized: synchronously when there is no store to read,
  // otherwise inside the boot step (the head of the tail).
  let state: S | undefined;
  // The State the listeners were last told about. Behind `state` while a save is
  // pending, and for good when one fails.
  let installed: S | undefined;
  // The State the store is known to hold: the one it loaded, then the last one
  // a save accepted. A refused save clears it, because the store may have
  // written before it failed. `stop()` reads it under `boot: "restored"`.
  let persisted: S | undefined;
  let saveStatus: SaveStatus = { _tag: "pending" };
  let bootError: unknown = null;
  // The dispatch gate. It only ever ADVANCES — `"open"` → `"draining"` →
  // `"closed"` or `"abandoned"` — so the discard window can never re-open under
  // a second `stop()`.
  //
  //   "open"      — normal operation; `enqueueDispatch` accepts.
  //   "draining"  — inside `stop()`, before the tail has settled. New work is
  //                 still refused (refusing is what makes the drain terminate),
  //                 but a Msg refused HERE was discarded BY the teardown: an
  //                 in-flight Cmd's follow-up, a detached handler's last Msg, or
  //                 a Sub still live because subs are torn down after the drain.
  //                 So the rejection is a `DispatchDiscardedError` reported
  //                 under `phase: "discard"` — lossy, legal, warn-only.
  //   "closed"    — halted by an extension, or `stop()` has drained the tail. A
  //                 dispatch refused here is a consumer using a retired runtime
  //                 — a real error, and it stays loud.
  //   "abandoned" — `stop()` gave up on the tail at `disposeTimeoutMs` (ADR
  //                 0025). Closed to a caller exactly as `"closed"` is, and the
  //                 work still on the tail is dropped as it surfaces: a stuck
  //                 handler's late result, the next Cmd of its step, the Msgs
  //                 queued behind it. Each is a teardown discard, never a save.
  //                 A boot whose load returns only now saves nothing either
  //                 (`commit`): no store call starts once `stop()` gave up.
  let gate: "open" | "draining" | "closed" | "abandoned" = "open";
  // The outside-in stop. `aborted` flips with the signal, and `released` settles
  // with it, so a step waiting on its handler stops waiting (`runCmds`).
  const cancellation = config.cancellation;
  let aborted = false;
  let release: () => void = () => {};
  const released =
    cancellation === undefined
      ? undefined
      : new Promise<void>((resolve) => {
          release = resolve;
        });
  let booted = false;
  // The work currently awaiting: one entry per interpret handler call, named by
  // its Cmd type, and one unnamed entry per piece of detached work. Written only
  // by `trackInFlight`, read by `stop()` to make a mid-flight teardown LOUD
  // instead of silent (#365) and to name what it gave up on.
  const inFlight = new Set<{ readonly cmdType: string | undefined }>();
  const detachedWork = new Set<Promise<void>>();

  interface Invocation {
    readonly id: DeliveryId;
    failed: boolean;
    owed: boolean;
    closed: boolean;
    ordinal: number;
    readonly detached: Promise<unknown>[];
    readonly admissions: Promise<unknown>[];
    /** Mark it failed. `true`: this delivery's own report carries the error. */
    readonly fail: (error: unknown) => boolean;
    /** Set when the handler reads its receiver's first outcome back. */
    readonly edge?: CmdEdge;
    /** The first answer sent by order that the log refused. */
    refused?: Promise<void>;
  }
  let invocation: Invocation | undefined;
  let refused = false;
  let storeClosed = false;
  const session = storeSession<S, M, C>(
    config.store,
    () => gate !== "abandoned" && !storeClosed,
  );
  if (session !== undefined && config.cancellation !== undefined) {
    throw new Error(
      "@kampus/tea: `cancellation` is not available with a store that keeps a " +
        "log. Dispatch the cancel Msg yourself.",
    );
  }
  const turns = new Map<
    string,
    {
      admitted: Promise<void>;
      folded: Promise<void>;
      kept: Promise<LogAppend<M>>;
    }
  >();
  /**
   * The log position of the last message this run has consumed. Messages are consumed in log
   * order, so one the log already kept is still pending exactly when it stands after this.
   */
  let consumed = 0;
  /**
   * What a message's step committed and never handed out, because the read before a handout
   * was refused. It stays owed on the log; a repeat of the message goes on from here, with
   * the Cmds restored again from the State held by then, as a wake restores them.
   */
  const unstarted = new Map<
    string,
    readonly Pick<HandedWork<C>, "owed" | "asked">[]
  >();
  let admitReady!: () => void;
  let refuseAdmission!: (error: unknown) => void;
  const admissionReady = new Promise<void>((resolve, reject) => {
    admitReady = resolve;
    refuseAdmission = reject;
  });
  admissionReady.catch(() => {});
  let lastAdmission: Promise<unknown> | undefined;

  const services: LoopServices<S> = {
    report,
    reportHandlerFailure,
    fanout,
    halt(error) {
      // Only a run that was open still needs stopping: past that, a Sub failure
      // or the host's `stop()` has already started the teardown.
      const stopping = gate !== "open";
      if (gate !== "abandoned") gate = "closed";
      for (const ext of extensions) ext.halted?.(error);
      // The same stop a Sub failure starts (ADR 0033). Its teardown waits for
      // `tail`, which already covers this step and every Msg behind it, so a
      // Msg in line still folds before the Subs close and the final save runs.
      if (!stopping) config.stopOnFailure({ kind: "halt", error });
    },
    state: () => state,
    refused: () => {
      refused = true;
    },
    saveStatus: () =>
      config.store === undefined ? { _tag: "saved" } : saveStatus,
  };
  const extensions = config.extensions.map((make) => make(services));

  function lastStateReached(): void {
    fanout(extensions, "sub", (ext) => ext.drained?.());
  }

  // The fold, the handler call and the store, each wrapped by the extensions
  // that ask for it. `reduceRight` makes the first extension the outermost.
  const update: Step<S, M, C> = extensions.reduceRight<Step<S, M, C>>(
    (next, ext) => (ext.update ? ext.update(next) : next),
    (state, msg) => {
      const step = config.reduce(state, msg);
      return typeof step === "symbol" ? null : step;
    },
  );
  const interpret: InterpretStep<C, M> = extensions.reduceRight<
    InterpretStep<C, M>
  >((next, ext) => (ext.interpret ? ext.interpret(next) : next), callHandler);
  const store: Store<S> | undefined =
    config.store === undefined
      ? undefined
      : extensions.reduceRight<Store<S>>(
          (inner, ext) => (ext.store ? ext.store(inner) : inner),
          config.store,
        );
  const installedCallbacks = extensions.flatMap((ext) =>
    ext.installed ? [ext.installed] : [],
  );
  const commitCallbacks = extensions.flatMap((ext) =>
    ext.commit ? [ext.commit] : [],
  );
  const logged = extensions.find((ext) => ext.logged)?.logged;
  // A logged run writes each owed Cmd as its def keeps it and hands the handler the
  // Cmd its def restores from the State, `null` when that State no longer asks (ADR 0050).
  const kept = (cmds: readonly C[]): readonly C[] =>
    logged === undefined ? cmds : cmds.map(logged.keep);
  // What a step hands `commitStep` for its Cmds: them as their defs keep them, and `kept`
  // when any is shorter than the Cmd the step issued, so the log marks itself for readers
  // that cannot rebuild what was left out.
  const logging = (
    cmds: readonly C[],
  ): { readonly cmds: readonly C[]; readonly kept?: true } => {
    const written = kept(cmds);
    return written.some((cmd, i) => cmd !== cmds[i])
      ? { cmds: written, kept: true }
      : { cmds: written };
  };
  // `asked` is known for work offered before; the first offer finds it out.
  const restored = (
    owed: OwedEffect<C>,
    at: S,
    asked?: boolean,
  ): HandedWork<C> => {
    const effect =
      logged === undefined ? owed.effect : logged.restore(owed.effect, at);
    return { owed, effect, asked: asked ?? effect !== null };
  };
  // In development, before a step is logged: a def's `restore` must give back the Cmd its
  // `keep` was given, from the State the step made, and `keep` must not change what it kept.
  // A wake builds the Cmd it hands out from `restore`, so a pair that is not inverse hands
  // out another Cmd than the one the step asked for, or none.
  function assertLoggedInverse(cmds: readonly C[], at: S, after: string): void {
    if (logged === undefined) return;
    for (const cmd of cmds) {
      const keptCmd = logged.keep(cmd);
      if (
        !deepEqual(logged.keep(keptCmd), keptCmd) ||
        !deepEqual(logged.restore(keptCmd, at), cmd)
      )
        throw new Error(
          `loggedCmd is not the inverse of keep: restore(keep(cmd), State) for "${(cmd as { _tag?: string })._tag}" from ${after} is not the Cmd the step issued, or keep changes what it kept. A wake hands out what restore gives from the State, so the run would ask for something else, or for nothing`,
        );
    }
  }

  // Copied into a fresh object so handlers get the contributed keys without
  // mutating the caller's ctx (which may be shared across runtimes / tests).
  // `Object.assign`, not a spread: tsc cannot prove a generic `Ctx` is an
  // object type, and a spread refuses it.
  const handlerCtx: unknown = Object.assign(
    {},
    config.ctx,
    ...extensions.map((ext) => ext.ctx ?? {}),
    { [detachWork]: detachInFlight },
  );

  // Every step chains onto `tail` — the single concurrency gate.
  let tail: Promise<void> = Promise.resolve();
  // Every Msg on `tail` whose turn has not come. All of them are dropped if
  // `stop()` gives up, so this is what its notice counts.
  const line = new MsgLine();

  // The running Subs, keyed by their derived id. An id present here is a runner
  // that started and has neither been disposed nor failed.
  const subRegistry = new Map<string, RunningSub>();

  // Tear down each named sub: run its cleanup (throws routed to the sink under
  // `"sub-cleanup"`), then drop it from the registry regardless.
  function stopSubs(ids: Iterable<string>): void {
    for (const id of ids) {
      const running = subRegistry.get(id);
      if (running === undefined) continue;
      try {
        trackDisposal(running.dispose());
      } catch (err) {
        report(err, "sub-cleanup");
      }
      subRegistry.delete(id);
    }
  }

  // Teardown work that returned a Promise and has not settled. Reconcile runs
  // inside the synchronous transition path (invariant 2) and cannot await a
  // cleanup, so every async disposal is remembered here the moment it starts,
  // and `stop()` drains the set before resolving: `await runtime.stop()` then
  // means "teardown is done", the only reading a host evicting an isolate can
  // act on. The rejection is attached HERE, once, so it can never become an
  // unhandled rejection.
  const pendingDisposals = new Set<Promise<void>>();

  function trackDisposal(result: void | Promise<void>): void {
    if (!(result instanceof Promise)) return;
    const settling: Promise<void> = result
      .catch((err) => {
        report(err, "sub-cleanup");
      })
      .finally(() => {
        pendingDisposals.delete(settling);
      });
    pendingDisposals.add(settling);
  }

  /**
   * Wait for `work`, for at most `disposeTimeoutMs`. The one bound both of
   * `stop()`'s waits share: `stop()` resolves regardless (contract), so neither
   * a handler nor a release that never settles may become a host that never
   * shuts down (ADR 0025).
   */
  async function withinLimit(
    work: Promise<unknown>,
  ): Promise<"settled" | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<"settled" | "timeout">((resolve, reject) => {
        timer = setTimeout(() => resolve("timeout"), disposeTimeoutMs);
        work.then(() => resolve("settled"), reject);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Wait for the tail and detached work, up to the limit, then settle the gate.
   * On expiry report a `DrainTimeoutNotice` naming the handlers still awaiting
   * and counting the Msgs on the line, and leave the gate `"abandoned"`, which
   * is what drops their late work and those Msgs. The gate has refused new work
   * since `stop()` began, so the count cannot grow after this.
   */
  async function drainTail(): Promise<void> {
    const draining = tail.then(() => Promise.all(detachedWork));
    if ((await withinLimit(draining)) === "settled") {
      gate = "closed";
      return;
    }
    report(
      new DrainTimeoutNotice(
        [...inFlight].flatMap(({ cmdType }) => cmdType ?? []),
        inFlight.size,
        disposeTimeoutMs,
        line.snapshot(),
      ),
      "discard",
    );
    gate = "abandoned";
  }

  /**
   * Wait for the disposals started so far, up to the limit. On expiry report a
   * `DisposeTimeoutNotice` and return anyway.
   */
  async function drainDisposals(): Promise<void> {
    if (pendingDisposals.size === 0) return;
    const outstanding = [...pendingDisposals];
    if ((await withinLimit(Promise.all(outstanding))) === "timeout") {
      report(
        new DisposeTimeoutNotice(outstanding.length, disposeTimeoutMs),
        "discard",
      );
    }
  }

  /**
   * Reconcile the running Subs against `state`, after every save. An id already
   * running is left alone, a running id no longer wanted is stopped, and a
   * wanted id not yet running is started through its runner.
   *
   * Every failure is collected, never thrown mid-pass, so one bad entry cannot
   * strand its siblings: a throwing `deps` leaves the running Subs of that type
   * untouched, and a throwing runner is not registered. The first error is
   * thrown after the pass. A Sub type with no runner is a failure too — nothing
   * would ever start it.
   */
  function reconcileSubs(): void {
    let firstError: unknown = null;
    const remember = (err: unknown): void => {
      if (firstError === null) firstError = err;
    };
    // Types whose entry could not be read this pass: keep what is running.
    const unreadTypes = new Set<string>();
    const desired = desiredSubs(config, state as S, (err, entry) => {
      remember(err);
      unreadTypes.add(entry._tag);
    });

    stopSubs(
      [...subRegistry].flatMap(([id, running]) =>
        desired.has(id) || unreadTypes.has(running.type) ? [] : [id],
      ),
    );

    // A run that is stopping starts nothing: stop() would only tear it down,
    // and a Sub that failed must not be re-armed by a step still queued.
    const starting = gate === "open" ? desired : new Map<string, Sub>();
    for (const [id, sub] of starting) {
      if (subRegistry.has(id)) continue;
      const runner = config.runnerFor(sub._tag);
      if (runner === undefined) {
        remember(
          new Error(
            `@kampus/tea: no subscribe runner for Sub type "${sub._tag}". ` +
              "Pass one to run in `subscribe`.",
          ),
        );
        continue;
      }
      const running = new RunningSub(sub._tag);
      // A runner's dispatch is unawaited by construction, so it gets the
      // wrapped form, which also queues the transition behind this step —
      // never on the runner's own stack (spike #260).
      const begin = (use: LoopRunner<Ctx, M>): Dispose =>
        use(sub, config.ctx, dispatchUnawaited, (error) =>
          subFailed(id, running, error),
        );
      try {
        running.dispose =
          config.gate === undefined
            ? begin(runner)
            : config.gate.admit(() =>
                begin(config.runnerFor(sub._tag) ?? runner),
              );
      } catch (err) {
        // A runner that throws while starting is a Sub failure too: the step
        // that started it rejects with the throw, and the run stops.
        remember(err);
        subFailed(id, running, err);
        continue;
      }
      if (!running.failed) {
        subRegistry.set(id, running);
        continue;
      }
      // The source died before its runner returned: never registered, but
      // its cleanup still runs.
      try {
        trackDisposal(running.dispose());
      } catch (err) {
        report(err, "sub-cleanup");
      }
    }
    if (firstError !== null) throw firstError;
  }

  /**
   * A Sub's source died with an error the Sub did not turn into a Msg (#309,
   * ruling R3.1 of #325). The Elm answer: a Sub maps the failures it expects to
   * Msgs itself, so one that reaches here is unhandled, and the run stops
   * rather than keep a dead Sub counted as live. The Sub leaves the registry,
   * the error reaches the sink under `"sub"`, the gate starts draining so no
   * new Msg is accepted, `done()` hears it, and the engine stops the run. A
   * failure while the run is already stopping is reported and nothing more.
   */
  function subFailed(id: string, running: RunningSub, error: unknown): void {
    if (running.failed) return;
    running.failed = true;
    if (subRegistry.get(id) === running) subRegistry.delete(id);
    report(error, "sub");
    if (gate !== "open") return;
    gate = "draining";
    for (const ext of extensions) ext.subFailed?.(error);
    config.stopOnFailure({ kind: "sub", error });
  }

  // The ONE `(msg) => void` handed to every producer that cannot await its own
  // dispatch: a Cmd handler's late tail, a Sub runner. Its rejection has no
  // caller, so it routes to the sink with the phase derived from the error
  // class (`reportUndelivered`). Handing those sites the raw `enqueueDispatch`
  // would turn a Sub firing during `stop()`'s drain into an unhandled rejection
  // the sink never sees.
  function dispatchUnawaited(msg: M): void {
    enqueueDispatch(msg, "loop").catch(reportUndelivered);
  }

  // A `DispatchDiscardedError` means the teardown refused the Msg (`"discard"`,
  // warn-only); anything else is a genuine failure of the follow-up itself,
  // unless the sink already heard it where it happened ("reduce" or "sub").
  function reportUndelivered(error: unknown): void {
    if (
      typeof error === "object" &&
      error !== null &&
      reportedThenRejected.has(error)
    ) {
      return;
    }
    if (holdMarked(error)) return;
    report(
      error,
      error instanceof DispatchDiscardedError ? "discard" : "follow-up",
    );
  }

  // A marked error goes to the drive that marked it, once, under `"follow-up"`.
  function holdMarked(error: unknown): boolean {
    for (const drive of drives) {
      if (drive.marked.delete(error)) {
        drive.held.push({ error, phase: "follow-up" });
        return true;
      }
    }
    return false;
  }

  function failedHandler(error: unknown): void {
    for (const drive of drives) drive.marked.add(error);
  }

  function reportHandlerFailure(
    error: unknown,
    phase: RuntimeErrorPhase,
  ): void {
    const [drive] = drives;
    if (drive === undefined) report(error, phase);
    else drive.held.push({ error, phase });
  }

  function watchForDrive(): DriveWatch {
    const drive: DriveHold = { marked: new Set(), held: [] };
    drives.add(drive);
    return {
      release: (take) => {
        drives.delete(drive);
        const held = drive.held.splice(0);
        const taken = take ? held.shift() : undefined;
        for (const { error, phase } of held) report(error, phase);
        return taken;
      },
      owed: (left = false) => {
        for (const { said, effect } of standing.values())
          if (left || stillAsked(effect)) return said;
        return undefined;
      },
      onOwed: (heard) => void owedHeard.add(heard),
      late: reportUndelivered,
    };
  }

  /**
   * Count a handler's work as in flight for exactly the lifetime of its
   * promise. `finally`-balanced, so a rejecting handler can never strand the
   * count above zero. A handler that throws SYNCHRONOUSLY never reaches here,
   * which is correct — it was never in flight. `cmdType` names a handler call;
   * detached work has no Cmd of its own to name.
   */
  function trackInFlight<T>(
    work: T | Promise<T>,
    cmdType?: string,
  ): Promise<T> {
    const entry = { cmdType };
    inFlight.add(entry);
    return Promise.resolve(work).finally(() => {
      inFlight.delete(entry);
    });
  }

  /**
   * Enlist work a handler will NOT return — the `detachWork` key on ctx. A
   * handler that fans out inside its own Cmd (ADR 0018) returns before its
   * effect finishes; track it for stop and quiescence while leaving the serial
   * Msg queue free to accept new inputs and answers from other handlers.
   */
  function detachInFlight(work: Promise<unknown>): void {
    const tracked = trackInFlight(work)
      .then(() => undefined, reportUndelivered)
      .finally(() => {
        detachedWork.delete(tracked);
      });
    detachedWork.add(tracked);
  }

  function returnedHandler(returned: unknown, own?: Invocation): unknown {
    const rows = {
      Returned: () => returned,
      Owed: () => {
        if (own === undefined)
          throw new Error("Owed requires a logged invocation");
        own.owed = true;
        return undefined;
      },
    } satisfies Record<"Returned" | Owed["_tag"], () => unknown>;
    return rows[isOwed(returned) ? "Owed" : "Returned"]();
  }

  // The innermost interpret step: call the Cmd's handler, if one is wired. A
  // missing handler returns nothing, which is invariant 6's forward progress
  // for a miswired consumer.
  function callHandler(cmd: C, dispatch: HandlerDispatch<M>): Promise<unknown> {
    const { _tag: type } = cmd as { _tag: string };
    const handler = config.handlerFor(type);
    if (handler === undefined) {
      if (session && invocation) invocation.failed = true;
      return Promise.resolve(undefined);
    }
    if (!session || !invocation)
      return trackInFlight(
        handler(cmd as never, handlerCtx, dispatch),
        type,
      ).then((returned) => returnedHandler(returned));
    const own = invocation;
    const logged = session;
    const ctx = Object.assign({}, handlerCtx, {
      [deliveryId]: own.id,
      [keptAnswer]: async (part: number) =>
        (await logged.admitted(answerPartId(own.id, part)))?.msg,
      [handlerFailed]: () => {
        own.failed = true;
      },
      [handlerOwed]: () => {
        own.owed = true;
      },
      ...(own.edge === undefined
        ? {}
        : { [readsReceipt]: true, [cmdEdge]: own.edge }),
      [detachWork]: (work: Promise<unknown>) => {
        const tracked = work.catch((error) => {
          if (!own.fail(error)) throw error;
        });
        own.detached.push(tracked);
        detachInFlight(tracked);
      },
    });
    return trackInFlight(handler(cmd as never, ctx, dispatch), type).then(
      (returned) => returnedHandler(returned, own),
    );
  }

  /**
   * Run each emitted Cmd. A returned Msg is enqueued onto the tail, never
   * dispatched re-entrantly; a returned list enqueues each of its Msgs in
   * order, before the next Cmd's handler runs (#324). The first error stops
   * further handlers in this transition.
   *
   * THIS LOOP IS SERIAL BY RULING, NOT BY OVERSIGHT (ADR 0018). It runs a
   * transition's Cmds one at a time and never interleaves two handlers, so the
   * Msgs it enqueues fold in Cmd-EMISSION order and a replayed log reproduces
   * the same fold — invariant 2's serializability. Overlap in time belongs
   * INSIDE one Cmd's handler, never across the Cmds of one transition.
   *
   * Once `stop()` has given up on this step, no further handler starts; what
   * the stuck one returned is refused at the gate like any other late Msg. An
   * aborted `signal` does the same: the step stops waiting on its handler, and
   * the cancel Msg queued behind it folds next.
   */
  async function runCmds(cmds: readonly C[]): Promise<void> {
    for (const cmd of cmds) {
      if (gate === "abandoned" || aborted) return;
      let call: Promise<unknown>;
      let returned: unknown;
      try {
        call = interpret(cmd, (msg) => {
          dispatchUnawaited(msg);
          return undefined;
        });
        returned = await (released === undefined
          ? call
          : Promise.race([call, released]));
      } catch (error) {
        failedHandler(error);
        throw error;
      }
      if (aborted) call.catch(reportUndelivered);
      for (const follow of followUps<M>(returned)) dispatchUnawaited(follow);
    }
  }

  function canCompleteDelivery(): boolean {
    return gate !== "abandoned" && !storeClosed && !session?.poisoned();
  }

  /** Hand each Cmd out in turn; `false` when the run stopped or lost its writes before the last. */
  async function runDeliveries(
    work: readonly HandedWork<C>[],
    recoveredState?: S,
    sourceId?: string,
    // Work an earlier activation may have sent.
    again = false,
  ): Promise<boolean> {
    for (const [at, { owed, effect, asked }] of work.entries()) {
      const { id } = owed;
      if (!session || !canCompleteDelivery()) return false;
      let owes: boolean;
      try {
        owes = await session.owes(id);
      } catch (error) {
        if (sourceId !== undefined)
          unstarted.set(
            sourceId,
            work.slice(at).map(({ owed, asked }) => ({ owed, asked })),
          );
        throw error;
      }
      if (!owes) continue;
      if (!canCompleteDelivery()) return false;
      if (effect === null) {
        if (!asked) {
          // The step that issued this Cmd made the State it was restored from, so a State
          // that does not ask for it is a def whose `restore` is not the inverse of `keep`.
          // Confirming it would drop the work with nothing said, and the run would wait for
          // an answer that no one was asked for. The delivery stays owed, as a handler's failure leaves it.
          const error = new Error(
            `loggedCmd.restore gave no Cmd for delivery ${id}, which the step that issued it asked for. restore must be the inverse of keep over the State the Cmd was issued from, so the Cmd was not run and is still owed`,
          );
          failedHandler(error);
          throw error;
        }
        // On a wake or a repeat, restore found that the State no longer asks for this Cmd.
        await confirm(id);
        continue;
      }
      let recovery: ReturnType<typeof recoveryOf>;
      try {
        recovery = recoveryOf(effect);
      } catch (error) {
        const facts = undeclared({ id, effect }, error);
        if (again) {
          await leaveOwed(...facts);
          continue;
        }
        // A handler's failure, whose drive would otherwise wait for an answer to it.
        stand({ id, effect }, notice(...facts));
        failedHandler(error);
        throw error;
      }
      const outcomes = logged?.outcomes(effect);
      const reading = again && recovery.choice?._tag === "receipt";
      const kept = again
        ? await keptOrOwed({ id, effect }, recovery.key)
        : undefined;
      if (again && kept === undefined) continue;
      if (
        kept !== undefined &&
        !reading &&
        (kept.returned !== undefined ||
          (outcomes !== undefined && kept.sent.some(outcomes)))
      ) {
        // Nothing here says that sending again would give the same one.
        await leaveOwed(
          { id, effect },
          recovery.key,
          "the log already keeps an answer for it, so it was not sent again",
          `check that answer against the receiver; the store's confirmEffect(${id}) then closes it`,
        );
        continue;
      }
      let fault: { readonly error: unknown } | undefined;
      let answered = false;
      const own: Invocation = {
        id,
        failed: false,
        owed: false,
        closed: false,
        ordinal: 0,
        detached: [],
        admissions: [],
        fail: (error) => {
          own.failed = true;
          if (!again) return false;
          // The same refusal, passed on by a handler that awaited it, is said once.
          if (fault !== undefined) return fault.error === bare(error);
          fault = { error: bare(error) };
          return true;
        },
        ...(reading
          ? {
              edge: (_cmd: unknown, returned: unknown) => {
                // Work it did not return is still to say what came back.
                if (returned == null && (own.owed || own.detached.length > 0))
                  return undefined;
                const read =
                  logged === undefined
                    ? returned
                    : logged.recorded(effect, returned);
                answered = true;
                return read;
              },
            }
          : {}),
      };
      // A later send gives evidence about the first one, unless it is a `repeat`.
      const evidence = again && recovery.choice?._tag !== "repeat";
      const contradicted = (): void => {
        own.failed = true;
        fault ??= { error: new Error(ANOTHER_ANSWER) };
      };
      // What this call has given back of the log's answers.
      let gaveReturned = false;
      let settledReturn = false;
      let answers = 0;
      const admit = (msg: M, inputId: string, named = false): Promise<void> => {
        const repeated = turns.has(inputId);
        const turn = admitLogged(msg, "loop", inputId, undefined, reading);
        // A refused repeat is on the log all the same.
        const onLog = (error: unknown) =>
          error instanceof LogWriteFailure && error.kept;
        // A receipt the log cannot keep settles nothing, and the run goes on. Nor does a
        // later send whose answer was refused before it was compared.
        const taken = (error: unknown) =>
          (reading && error instanceof MessageRefusedError) ||
          (again && onLog(error));
        const settled = turn.admitted.catch((error) => {
          if (!named) own.refused = turn.admitted;
          if (named && !evidence && onLog(error)) return;
          if (!taken(error) || !own.fail(error)) throw error;
        });
        settled.catch(() => {});
        own.admissions.push(settled);
        // The log keeps the first Msg under an id, and hands it back here.
        if (evidence && (outcomes === undefined || outcomes(msg)))
          own.admissions.push(
            turn.kept.then(
              ({ appended, entry }) => {
                // What this call has just written is not compared with itself.
                if (appended && !repeated) return;
                const first = entry.record.msg;
                if (!sameAnswer(first, msg, outcomes !== undefined, retained))
                  contradicted();
              },
              () => {},
            ),
          );
        turn.folded.catch((error) => {
          if (!taken(error)) reportUndelivered(error);
        });
        return turn.admitted;
      };
      // A caller-chosen `part` names the answer's id; without one the id
      // follows send order, and a returned single Msg is answer 0.
      const send = (
        msg: M,
        single = false,
        part?: number,
      ): Promise<void> | undefined => {
        if (own.closed) {
          report(new Error("Callback after delivery completion"), "follow-up");
          return undefined;
        }
        if (gate !== "open") {
          own.failed = true;
          report(new DispatchDiscardedError(msg._tag), "discard");
          return undefined;
        }
        if (part !== undefined && !isAnswerPart(part)) {
          own.failed = true;
          report(new Error(answerPartMessage(part)), "follow-up");
          return undefined;
        }
        // A cell can also dispatch the outcome its receipt gave.
        if (reading && kept !== undefined && outcomes?.(msg)) {
          try {
            if (unkept(kept, [msg], true, outcomes, retained).length === 0)
              return Promise.resolve();
          } catch {
            contradicted();
            return Promise.resolve();
          }
        }
        // A hand-written cell's returned Msg was its whole answer. What it dispatches
        // before it returns again is that Msg or an earlier one, or contradicts it.
        if (
          reading &&
          outcomes === undefined &&
          kept?.returned !== undefined &&
          !settledReturn &&
          (part !== undefined || own.ordinal >= kept.sent.length)
        ) {
          const meet = (first: M | undefined): void => {
            if (first !== undefined && sameAnswer(first, msg, false, retained))
              return;
            if (
              first === undefined &&
              sameAnswer(kept.returned as M, msg, false, retained)
            )
              gaveReturned = true;
            else contradicted();
          };
          if (part === undefined) {
            meet(undefined);
            return Promise.resolve();
          }
          const met = session
            .admitted(answerPartId(id, part))
            .then((entry) => meet(entry?.msg));
          own.admissions.push(met);
          return met;
        }
        if (part !== undefined) return admit(msg, answerPartId(id, part), true);
        // Send order names this answer, so a caught refusal sent again would take the next
        // name. Nothing more is sent by order, and the delivery stays owed.
        if (own.refused !== undefined) return own.refused;
        return admit(msg, messageId("answer", id, single ? 0 : ++own.ordinal));
      };
      if (recoveredState !== undefined) {
        for (const ext of extensions)
          ext.recoveredDelivery?.(effect, recoveredState);
        if (!canCompleteDelivery()) return false;
      }
      invocation = own;
      try {
        const returned = await interpret(
          effect,
          (msg, part) => send(msg, false, part),
          own.fail,
          own.edge,
        );
        const follows = followUps<M>(returned);
        const single = !Array.isArray(returned);
        if (reading && kept !== undefined && gate === "open") {
          answers = follows.length;
          await Promise.all(own.admissions);
          if (
            !own.failed &&
            !own.owed &&
            (returned != null || own.detached.length === 0)
          ) {
            // What this call dispatched has the first numbers, as it had before.
            const from = own.ordinal;
            const left: KeptAnswers<M> = {
              returned:
                gaveReturned && answers === 0 ? undefined : kept.returned,
              sent: gaveReturned ? [] : kept.sent.slice(from),
            };
            await admitRead(id, effect, left, follows, single, from);
          }
          settledReturn = true;
        } else for (const follow of follows) send(follow, single);
      } catch (error) {
        // An earlier activation's work failing again is this delivery's news, not
        // the end of the run. A log that cannot be written is.
        const taken = own.fail(error);
        if (!again || session.poisoned()) {
          failedHandler(error);
          throw error;
        }
        if (!taken) report(error, "interpret");
      } finally {
        invocation = undefined;
        const completion = (async () => {
          await Promise.all(own.detached);
          own.closed = true;
          await Promise.all(own.admissions);
          // Work it did not return has now said all it will.
          if (
            reading &&
            outcomes === undefined &&
            kept !== undefined &&
            answers === 0 &&
            !own.owed &&
            !own.failed &&
            (kept.returned === undefined
              ? own.ordinal < kept.sent.length
              : !gaveReturned)
          )
            contradicted();
          if (reading && !own.owed && !answered && !own.failed)
            try {
              logged?.recorded(effect, undefined);
            } catch (error) {
              own.fail(error);
            }
          if (own.failed || !canCompleteDelivery()) return;
          if (!own.owed) return confirm(id);
          // Its answer may have arrived while the handler was still returning.
          if (!(await session.owes(id))) return;
          const said = notice(
            { id, effect },
            recovery.key,
            "its handler returned owed(), so its outcome is not known",
            recovery.choice?._tag === "hold"
              ? recovery.choice.check
              : `dispatch its answer with { answerTo: ${id} } once it is known; a restart also settles it as its cell declares`,
          );
          // The first call said so on purpose, so it is kept for a drive to end on. After a
          // restart it is news, unless the run has since dropped the work.
          stand({ id, effect }, said);
          if (again && stillAsked(effect)) report(said, "interpret");
        })();
        detachInFlight(
          !again
            ? completion
            : completion.finally(() => {
                if (!own.failed) return;
                return leaveOwed(
                  { id, effect },
                  recovery.key,
                  fault === undefined
                    ? "it was handed out again and no reply came back"
                    : `it was handed out again, and that settled nothing: ${describeError(fault.error)}`,
                  recovery.choice?._tag === "query"
                    ? ASKS_AGAIN
                    : "correct what failed; the next restart hands it out again as its cell declares",
                  fault?.error,
                );
              }),
        );
      }
    }
    return true;
  }

  /**
   * What the Cmd's cell declares, with the operation's key. Throws, before the
   * handler is called, for a cell that declares nothing (one `run` could not see at
   * start, or one a later render swapped in) and for a key that is not a string to
   * look up. A Cmd with no cell stays owed as before.
   */
  function recoveryOf(cmd: C): {
    readonly choice?: LoopRecovery;
    readonly key?: string;
  } {
    const { _tag: type } = cmd as { _tag: string };
    const choice = config.recoveryFor(type);
    if (choice === undefined) {
      if (config.handlerFor(type) === undefined) return {};
      throw new RecoveryUndeclaredError([type]);
    }
    if (choice._tag === "repeat") return { choice };
    const refusal = (what: string, cause?: unknown) =>
      new Error(
        `@kampus/tea: recover's \`key\` for "${type}" ${what}, so the operation could not be looked up again. Nothing was sent on this attempt`,
        cause === undefined ? undefined : { cause },
      );
    let key: unknown;
    try {
      key = choice.key(cmd as never);
    } catch (cause) {
      throw refusal(`threw: ${describeError(cause)}`, cause);
    }
    if (typeof key !== "string" || key === "") throw refusal("gave no key");
    return { choice, key };
  }

  /** What to say of a delivery whose cell {@link recoveryOf} could not read. */
  function undeclared(
    delivery: { readonly id: DeliveryId; readonly effect: C },
    error: unknown,
  ): Parameters<typeof notice> {
    return [
      delivery,
      undefined,
      describeError(error),
      "correct what its cell declares; the next restart reads it again",
      (error as Partial<Error> | null)?.cause ?? error,
    ];
  }

  // The operations this run knows are owed and is not working on. A drive that finds
  // nothing live ends on the first one.
  const standing = new Map<
    DeliveryId,
    { readonly said: UnresolvedDeliveryNotice; readonly effect: C }
  >();
  const owedHeard = new Set<() => void>();

  function stand(
    { id, effect }: { readonly id: DeliveryId; readonly effect: C },
    said: UnresolvedDeliveryNotice,
  ): void {
    standing.set(id, { said, effect });
    for (const heard of owedHeard) heard();
  }

  /** Whether the State still waits on it; one it cannot tell is still owed. */
  function stillAsked(effect: C): boolean {
    try {
      return logged?.restore(logged.keep(effect), state as S) !== null;
    } catch {
      return true;
    }
  }

  async function confirm(id: DeliveryId): Promise<void> {
    await session?.write((store) => store.confirmEffect(id));
    standing.delete(id);
  }

  function notice(
    delivery: { readonly id: DeliveryId; readonly effect: C },
    key: string | undefined,
    why: string,
    nextCheck: string,
    cause?: unknown,
  ): UnresolvedDeliveryNotice {
    return new UnresolvedDeliveryNotice(
      (delivery.effect as { _tag: string })._tag,
      delivery.id,
      key,
      why,
      nextCheck,
      cause === undefined ? undefined : { cause },
    );
  }

  /** Say that an operation is still owed, by its key and what would settle it. */
  function unresolved(...facts: Parameters<typeof notice>): void {
    const said = notice(...facts);
    stand(facts[0], said);
    report(said, "interpret");
  }

  /** {@link unresolved}, unless its answer arrived while this was being worked out. */
  async function leaveOwed(...facts: Parameters<typeof notice>): Promise<void> {
    if (session && canCompleteDelivery() && !(await session.owes(facts[0].id)))
      return;
    unresolved(...facts);
  }

  /** What the log would keep of a Msg the receiver gave. */
  const retained = (msg: M): unknown => session?.retained(msg);

  /** What the log keeps for a delivery. An answer a cell named itself is not in it. */
  async function keptAnswers(id: DeliveryId): Promise<KeptAnswers<M>> {
    const read = async (number: number) =>
      (await session?.admitted(messageId("answer", id, number)))?.msg;
    const sent: M[] = [];
    for (;;) {
      const msg = await read(sent.length + 1);
      if (msg === undefined) return { returned: await read(0), sent };
      sent.push(msg);
    }
  }

  /**
   * {@link keptAnswers}, or `undefined` once an unreadable log is reported: without the
   * first answer nothing can be compared with it, so the delivery stays owed.
   */
  async function keptOrOwed(
    delivery: { readonly id: DeliveryId; readonly effect: C },
    key: string | undefined,
  ): Promise<KeptAnswers<M> | undefined> {
    try {
      return await keptAnswers(delivery.id);
    } catch (error) {
      if (session?.poisoned()) throw error;
      unresolved(
        delivery,
        key,
        "the answers the log keeps for it could not be read, so nothing was sent or settled",
        "read this notice's cause; the next restart reads the log again",
        error instanceof StoreRefusedError ? (error.cause ?? error) : error,
      );
      return undefined;
    }
  }

  const ASKS_AGAIN = "the next restart asks the receiver again";

  /**
   * Put on the log what the receiver's first outcome adds to what it keeps. Throws,
   * with the log still usable, on what is no Msg, what contradicts a kept answer and
   * what the log's own check refuses. `from`: the numbers its cell already used.
   */
  async function admitRead(
    id: DeliveryId,
    effect: C,
    kept: KeptAnswers<M>,
    read: readonly M[],
    single: boolean,
    from = 0,
  ): Promise<void> {
    for (const msg of read)
      if (typeof (msg as Partial<M> | null)?._tag !== "string")
        throw new Error("the record is not a Msg, a list of them, or []");
    const fresh = unkept(
      kept,
      read,
      single,
      logged?.outcomes(effect),
      retained,
    );
    for (const [number, msg] of fresh) {
      // The ids a handler's own return gets, so a second reading meets the first.
      const inputId = messageId("answer", id, number === 0 ? 0 : from + number);
      const turn = admitLogged(msg, "loop", inputId, undefined, true);
      turn.folded.catch((error) => {
        if (!(error instanceof MessageRefusedError)) reportUndelivered(error);
      });
      await turn.admitted;
    }
  }

  /**
   * Settle a delivery with the outcome the receiver recorded for it, without calling
   * the handler. The record crosses the Cmd's own contract and the log's own check of
   * a Msg, each once. One that either refuses, or that contradicts an answer this
   * log already keeps for the delivery, proves nothing and leaves it owed.
   */
  async function settleRecorded(
    delivery: { readonly id: DeliveryId; readonly effect: C },
    key: string | undefined,
    record: unknown,
  ): Promise<void> {
    const { id, effect } = delivery;
    if (!session || !(await session.owes(id)) || !canCompleteDelivery()) return;
    const kept = await keptOrOwed(delivery, key);
    if (kept === undefined) return;
    try {
      const minted =
        logged === undefined ? record : logged.recorded(effect, record);
      await admitRead(
        id,
        effect,
        kept,
        followUps<M>(minted),
        !Array.isArray(minted),
      );
    } catch (error) {
      if (session.poisoned()) throw error;
      await leaveOwed(
        delivery,
        key,
        `the receiver's record could not be used: ${describeError(bare(error))}`,
        ASKS_AGAIN,
        bare(error),
      );
      return;
    }
    if (canCompleteDelivery()) await confirm(id);
  }

  /** What was thrown, with every marker on its way here taken off. */
  function bare(error: unknown): unknown {
    const thrown = error instanceof LogWriteFailure ? error.cause : error;
    return config.unwrapped === undefined ? thrown : config.unwrapped(thrown);
  }

  let owing = false;

  // The questions out to receivers. `stop()` ends them, so it never waits one out.
  const asking = new Set<(why: string) => void>();
  const STOPPED = "the run stopped before the receiver's answer was used";

  /**
   * Ask the receiver, for at most `withinMs`. A failure, the limit, a stop and an
   * answer that is not one are all the same thing: not known.
   */
  async function askReceiver(
    choice: Extract<LoopRecovery, { _tag: "query" }>,
    effect: C,
  ): Promise<RecoveryAnswer<unknown> & { readonly cause?: unknown }> {
    if (gate !== "open") return { _tag: "unknown", why: STOPPED };
    const ended = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let give: ((why: string) => void) | undefined;
    try {
      return await new Promise((resolve) => {
        give = (why) => {
          resolve({ _tag: "unknown", why });
          ended.abort();
        };
        asking.add(give);
        timer = setTimeout(
          give,
          choice.withinMs,
          `the receiver did not answer within ${choice.withinMs} ms`,
        );
        // In a `then`, so an `ask` that throws outright is a failed question too.
        Promise.resolve()
          .then(() => choice.ask(effect as never, handlerCtx, ended.signal))
          .then(
            (raw) => resolve(parseAnswer(raw)),
            (cause) =>
              resolve({
                _tag: "unknown",
                why: "asking the receiver failed",
                cause,
              }),
          );
      });
    } finally {
      clearTimeout(timer);
      if (give !== undefined) asking.delete(give);
    }
  }

  /**
   * Settle what an earlier activation may already have sent (`offered`), each as
   * its cell declares. Resolves to the send to make once fresh work is out, if
   * there is one. Fresh work never waits here: a held operation costs a report,
   * and a question runs off the queue.
   */
  async function redeliver(
    offered: OwedEffect<C>,
    at: S,
  ): Promise<(() => Promise<unknown>) | undefined> {
    const { id } = offered;
    let work: HandedWork<C>;
    try {
      // The State that issued it asked for it.
      work = restored(offered, at, true);
    } catch (cause) {
      owing = true;
      unresolved(
        offered,
        undefined,
        describeError(cause),
        `look it up by hand; the store's confirmEffect(${id}) then closes it`,
        cause,
      );
      return undefined;
    }
    // The State no longer asks for it: `runDeliveries` confirms it.
    const { effect } = work;
    if (effect === null) {
      await runDeliveries([work], at);
      return undefined;
    }
    owing = true;
    let declared: ReturnType<typeof recoveryOf>;
    try {
      declared = recoveryOf(effect);
    } catch (cause) {
      unresolved(...undeclared({ id, effect }, cause));
      return undefined;
    }
    const { choice, key } = declared;
    if (choice?._tag === "hold") {
      unresolved(
        { id, effect },
        key,
        "it may have been sent, and its cell says never to send it again",
        choice.check,
      );
      return undefined;
    }
    if (choice?._tag !== "query")
      return () => runDeliveries([work], at, undefined, true);
    detachInFlight(
      askReceiver(choice, effect).then((answer) => {
        // Back on the one queue, against the State of that moment: a cancel that
        // folded while the question was out is what `restore` reads there, and an
        // answer someone dispatched is on the ledger.
        const turn = tail.then(async () => {
          const now = state as S;
          const current = restored(offered, now, true);
          if (current.effect === null) {
            await runDeliveries([current], now);
            return;
          }
          const asked = { id, effect: current.effect };
          if (answer._tag === "unknown")
            return leaveOwed(asked, key, answer.why, ASKS_AGAIN, answer.cause);
          if (gate !== "open")
            return leaveOwed(asked, key, STOPPED, ASKS_AGAIN);
          if (answer._tag === "settled")
            return settleRecorded(asked, key, answer.answer);
          await runDeliveries([current], now, undefined, true);
        });
        // A read the store refused leaves it as owed as an answer that never came.
        tail = turn.catch((error) => {
          if (session?.poisoned())
            return reportHandlerFailure(error, "interpret");
          unresolved(offered, key, describeError(error), ASKS_AGAIN, error);
        });
        return tail;
      }),
    );
    return undefined;
  }

  // The logged twin of `commit`'s tail. A run `stop()` gave up on (ADR 0025) starts no Sub
  // (`reconcileSubs`) and no handler (`runDeliveries`) and makes no store call, but a State
  // that landed is still installed and told: observers, `onBoot` handlers and listeners
  // hear what the log holds (#311, #695).
  async function publishLogged(
    next: S,
    source: LogMessage<M> | undefined,
    owed: readonly OwedEffect<C>[],
    // Present on a wake: what the log already owed before this activation, so an
    // earlier one may have sent it. `owed` is then only what this boot committed.
    offered?: readonly OwedEffect<C>[],
  ): Promise<void> {
    const recovering = offered !== undefined;
    state = next;
    saveStatus = { _tag: "saved" };
    reconcileSubs();
    installed = next;
    for (const callback of installedCallbacks) callback();
    let cmds: readonly C[] = [];
    try {
      // A wake's deliveries are not this transition's Cmds, and their own State asked for them.
      if (owed.length > 0) owing = true;
      const handed = owed.map((work) =>
        restored(work, next, recovering ? true : undefined),
      );
      if (!recovering)
        cmds = handed.flatMap(({ effect }) =>
          effect === null ? [] : [effect],
        );
      const again: (() => Promise<unknown>)[] = [];
      // One operation that cannot be settled stays owed; the rest go on.
      const alone = async (use: () => unknown): Promise<void> => {
        try {
          await use();
        } catch (error) {
          if (session?.poisoned() || error instanceof StoreRefusedError)
            throw error;
          reportHandlerFailure(error, "interpret");
        }
      };
      for (const delivery of offered ?? [])
        await alone(async () => {
          const send = await redeliver(delivery, next);
          if (send !== undefined) again.push(send);
        });
      await runDeliveries(handed, recovering ? next : undefined, source?.id);
      for (const run of again) await alone(run);
    } finally {
      for (const callback of commitCallbacks) callback(source?.msg, next, cmds);
    }
  }

  async function stepLogged(
    source: LogMessage<M>,
    recovering = false,
  ): Promise<readonly OwedEffect<C>[]> {
    if (!session) return [];
    if (state === undefined) throw new Error("@kampus/tea: runtime not booted");
    if (session.poisoned()) throw session.poisoned();
    let transition: Transition<S, C> | null;
    refused = false;
    try {
      transition = update(state, source.msg);
      // A wake runs this message through update again (ADR 0049): catch an update
      // that would answer differently there, in development, before it is logged.
      if (__DEV__ && transition !== null) {
        const again = config.reduce(state, source.msg);
        if (
          again === null ||
          typeof again === "symbol" ||
          !deepEqual(again[0], transition[0])
        )
          throw new Error(
            `update is not pure: "${source.msg._tag}" gave two different States from one State and Msg. A wake replays it and would get another State`,
          );
        assertLoggedInverse(
          transition[1],
          transition[0],
          `"${source.msg._tag}"`,
        );
      }
    } catch (error) {
      await session.write((store) =>
        store.commitStep({
          _tag: "receipt",
          sourceId: source.id,
          disposition: "rejected",
          failure: {
            kind: refused ? "no_cell" : "reduce",
            message: String(error),
          },
        }),
      );
      throw error;
    }
    if (transition === null) {
      await session.write((store) =>
        store.commitStep({
          _tag: "receipt",
          sourceId: source.id,
          disposition: "ignored",
        }),
      );
      return [];
    }
    const [next, cmds] = transition;
    let committed: LogCommit<S, C>;
    try {
      committed = await session.write((store) =>
        store.commitStep({
          _tag: "applied",
          sourceId: source.id,
          state: next,
          ...logging(cmds),
          timers: [],
        }),
      );
    } catch (error) {
      saveStatus = { _tag: "failed", error };
      for (const ext of extensions) ext.saveFailed?.(next, error);
      throw error;
    }
    // Where the store wrote a State, continue from the State a wake would decode.
    state = committed.state === undefined ? next : committed.state;
    if (!recovering) await publishLogged(state, source, committed.owed);
    return committed.owed;
  }

  /** Hand out what a refused read kept a message's step from starting, if anything. */
  async function resume(sourceId: string): Promise<void> {
    const rest = unstarted.get(sourceId);
    if (rest === undefined) return;
    const handed = rest.map(({ owed, asked }) =>
      restored(owed, state as S, asked),
    );
    unstarted.delete(sourceId);
    // Not a recovery: observers heard of these Cmds when their step committed.
    const finished = await runDeliveries(handed, undefined, sourceId);
    // A write that failed since the repeat was sent ends this activation. What is left stays
    // owed for the next wake, so the repeat fails as that write did.
    const lost = session?.poisoned();
    if (!finished && lost) throw lost;
  }

  function admitLogged(
    msg: M,
    origin: "caller" | "loop",
    inputId: string,
    answerTo?: DeliveryId,
    // A record read back from a receiver: a store that refuses it goes on.
    refusable = false,
  ) {
    const existing = turns.get(inputId);
    if (existing && answerTo === undefined) {
      // The repeat shares the first admission and its fold. A guarded store still asks
      // its host whether this owner may: `admitted` waits for that alone, and `folded` for
      // the first fold too. Neither takes a turn on the tail, which another Cmd may hold.
      const repeat = session?.repeat;
      if (repeat === undefined && !unstarted.has(inputId)) return existing;
      const admitted =
        repeat === undefined
          ? existing.admitted
          : existing.admitted.then(repeat);
      const folded = admitted.then(async () => {
        const first = existing.folded;
        try {
          return await first;
        } catch (error) {
          // A failed turn is shared as it ended, unless a refused read left its work unstarted.
          if (existing.folded === first) {
            if (!unstarted.has(inputId) || gate !== "open") throw error;
            existing.folded = enqueueStep(msg, origin, () => resume(inputId));
          }
          return existing.folded;
        }
      });
      // `stop()` waits for the check, as it does for a queued save.
      const checked = admitted
        .catch(() => {})
        .finally(() => detachedWork.delete(checked));
      detachedWork.add(checked);
      return { admitted, folded, kept: existing.kept };
    }
    if (session === undefined)
      throw new Error("Durable admission requires a logged store");
    const at = Date.now();
    const append = () =>
      session.append(
        {
          _tag: "message",
          id: inputId,
          at,
          msg,
          ...(answerTo === undefined ? {} : { answerTo }),
        },
        refusable,
      );
    const prepareAnswer = async (id: DeliveryId) => {
      const parsed = integer(id, 1);
      // Boundary parsing uses the codec's existing positive-safe-integer rule.
      const parsers = {
        ok: () => {},
        invalid_integer: () => {
          throw new Error("Invalid answer delivery id");
        },
      } satisfies Record<ReturnType<typeof integer>["_tag"], () => void>;
      parsers[parsed._tag]();
      const answer = await session.answer(id, inputId);
      const results = {
        owed: (result) => {
          const prepare = extensions.find((ext) => ext.answer)?.answer;
          if (!prepare) throw new Error("Answer Cmd boundary missing");
          msg = prepare(result.delivery.effect, msg);
        },
        repeat: () => {},
        confirm: () => {},
        refused: (result) => {
          throw new Error(refusalMessage(result.refusal), {
            cause: result.refusal,
          });
        },
      } satisfies {
        [K in AnswerDecision<C>["_tag"]]: (
          result: Extract<AnswerDecision<C>, { _tag: K }>,
        ) => void;
      };
      results[answer._tag](answer as never);
    };
    const prepare = () =>
      answerTo === undefined ? append() : prepareAnswer(answerTo).then(append);
    const previous = lastAdmission;
    // Async answer parsing must not let the next source overtake this admission.
    const appended = admissionReady.then(() =>
      previous === undefined ? prepare() : previous.then(prepare, prepare),
    );
    lastAdmission = appended;
    const admitted = appended.then(() => {
      if (answerTo !== undefined) standing.delete(answerTo);
    });
    // Reserve the turn synchronously; append acknowledgement never waits for a fold.
    const folded = enqueueStep(msg, origin, async () => {
      const ack = await appended;
      // `appended: false` is either a repeat the log already applied, or a won retry:
      // the first write landed, its answer was lost, and the message is still pending.
      // No read tells them apart: one refused here would leave a message the next one
      // cannot be committed past.
      if (!ack.appended && ack.entry.seq <= consumed) return resume(inputId);
      consumed = ack.entry.seq;
      await stepLogged(ack.entry.record);
    });
    const kept = appended.then((ack) => ack);
    kept.catch(() => {});
    const turn = { admitted, folded, kept };
    turns.set(inputId, turn);
    admitted.catch(() => {
      if (turns.get(inputId) === turn) turns.delete(inputId);
    });
    return turn;
  }

  // Install State, then save → reconcile subs → tell `subscribe` listeners →
  // run Cmds → commit callbacks. Save-before-effects is the hard ordering; tests
  // pin it. Boot and every transition end here; boot passes no Msg.
  //
  // A listener hears here, once per transition, because it is the view: it
  // reads the new State while that State's Cmds run and never waits on them, as
  // in Elm (#695). A failed save returns before this point, so a listener never
  // hears unsaved State.
  //
  // The commit callbacks run in a `finally`: a Cmd handler that throws still
  // rejects the dispatch with its own error, but the State it left installed
  // and saved still reaches every observer, `on` handler, `done()` waiter and
  // the telemetry sink (#311). Those stay after the Cmds: `driveToDone` settles
  // on `observe`, so the Cmds of the State it settles on have finished by then.
  //
  // No store call starts once `stop()` has given up (ADR 0025). A step never
  // gets here abandoned, because the queued step in `enqueueDispatch` drops it
  // first; boot does, when `stop()` gave up while `store.load()` was pending and
  // the load returns afterwards. That boot installs the loaded State, so
  // `getState()` stays total, and saves nothing: the store may already belong
  // to a newer run. It starts no Sub and no handler either, as the gate rules.
  async function commit(
    next: S,
    msg: M | undefined,
    cmds: readonly C[],
    // The State is the store's own (a restored boot): nothing to write.
    saved = false,
  ): Promise<void> {
    state = next;
    saveStatus = { _tag: saved ? "saved" : "pending" };
    if (store && gate !== "abandoned" && !saved) {
      try {
        await store.save(next, msg);
        persisted = next;
        saveStatus = { _tag: "saved" };
      } catch (error) {
        persisted = undefined;
        saveStatus = { _tag: "failed", error };
        for (const ext of extensions) ext.saveFailed?.(next, error);
        throw error;
      }
    }
    reconcileSubs();
    installed = next;
    for (const callback of installedCallbacks) callback();
    try {
      await runCmds(cmds);
    } finally {
      for (const callback of commitCallbacks) callback(msg, next, cmds);
    }
  }

  // One full transition. A `null` from the fold is no transition at all, and
  // it RESOLVES the dispatch. A throw from the fold rejects it.
  async function stepDispatch(msg: M): Promise<void> {
    if (state === undefined) {
      throw new Error("@kampus/tea: runtime not booted");
    }
    const transition = update(state, msg);
    if (transition === null) return;
    await commit(transition[0], msg, transition[1]);
  }

  // With NO store there is nothing to read, so `init` runs IMMEDIATELY and
  // `getState()` is observable synchronously (what `useSyncExternalStore`
  // consumers need to render the first commit without a flicker); an `init`
  // throw leaves `run` itself. With a store, the read is the first thing boot
  // awaits; saved state it cannot restore rejects `ready` with a
  // `StoreRefusedError` before `init` runs, so nothing is saved over it.
  const storeless: Transition<S, C> | null =
    store === undefined ? config.init(null, config.ctx) : null;
  if (storeless !== null) state = storeless[0];

  async function boot(): Promise<void> {
    // Boundary parse (invariant 8): `store.load()` returns `unknown`;
    // `store.migrate(raw)` is the required parse — `S` on a recognized shape,
    // `null` when nothing was saved (boots fresh), a refusal otherwise.
    if (session) {
      const recovered = await session.recover();
      if (!recovered.birth) {
        const [initial, cmds] = config.init(null, config.ctx);
        if (__DEV__) assertLoggedInverse(cmds, initial, "init");
        const result = await session.write((store) =>
          store.commitStep({
            _tag: "birth",
            at: Date.now(),
            state: initial,
            ...logging(cmds),
            timers: [],
          }),
        );
        // The birth's State as a wake decodes it.
        state = result.state === undefined ? initial : result.state;
        admitReady();
        await publishLogged(state, undefined, result.owed);
        return;
      }
      // Before replay and before a waiting message is folded and written: a machine that cannot
      // run a Cmd the log owes refuses the wake, and the log stays as it was.
      for (const { id, effect } of recovered.owed) {
        const reason = logged?.refusal(effect) ?? null;
        if (reason !== null)
          throw new StoreRefusedError(`owed delivery ${id} ${reason}`);
      }
      // Everything on the log now is consumed below, before any admission.
      consumed = recovered.version;
      state = replayApplied(recovered.state, recovered.replay, config.reduce);
      // Pending sources can owe new work; hand it out only after all sources are consumed.
      const fresh: OwedEffect<C>[] = [];
      for (const source of recovered.pending)
        fresh.push(...(await stepLogged(source, true)));
      admitReady();
      await publishLogged(state, undefined, fresh, recovered.owed);
      return;
    }
    // `storeless` is null exactly when a store was handed over.
    let loaded: S | null = null;
    if (storeless === null) {
      loaded = await restore(store as Store<S>);
      persisted = loaded ?? undefined;
    }
    const [initial, cmds] = storeless ?? config.init(loaded, config.ctx);
    // A wake (`boot: "restored"`, ADR 0039): init's Cmds are not run, and the
    // State is written only if init moved it off what the store holds.
    const wake = config.boot === "restored" && loaded !== null;
    const started = wake ? [] : cmds;
    await commit(
      initial,
      undefined,
      started,
      wake && Object.is(initial, loaded),
    );
  }

  /**
   * Enqueue a dispatch on the tail — the single gate re-entrant handler and
   * runner calls also go through. Rejects when the gate is not open (with a
   * `DispatchDiscardedError` while `stop()` drains, a `RuntimeStoppedError`
   * once it has), boot failed, or the fold / save / sub start / handler throws.
   *
   * `origin` separates the two refusals an abandoned run makes. A Msg from the
   * loop's own producers is the late work `stop()` gave up on, so it is a
   * discard; a caller's dispatch is still a retired runtime being used. A Msg
   * accepted before `stop()` gave up is dropped when its turn comes, unfolded
   * and unsaved: a discard for a caller, and no word at all for a Msg with no
   * caller, since the notice already counted it (`enqueueStep`).
   */
  function enqueueDispatch(
    msg: M,
    origin: "caller" | "loop" = "caller",
    opts?: DispatchOptions,
  ): Promise<void> {
    if (gate !== "open") {
      return Promise.reject(
        gate === "draining" || (gate === "abandoned" && origin === "loop")
          ? new DispatchDiscardedError(msg._tag)
          : new RuntimeStoppedError(msg._tag),
      );
    }
    if (opts?.answerTo !== undefined && opts.id !== undefined)
      return Promise.reject(new Error("An answer cannot also set id"));
    if (session) {
      if (session.poisoned()) return Promise.reject(session.poisoned());
      return admitLogged(
        msg,
        origin,
        opts?.answerTo !== undefined
          ? messageId("answer", opts.answerTo, 0)
          : opts?.id === undefined
            ? messageId("generated", crypto.randomUUID())
            : messageId("caller", opts.id),
        opts?.answerTo,
      ).folded;
    }
    if (opts?.answerTo !== undefined)
      return Promise.reject(new Error("An answer needs a logged store"));
    return enqueueStep(msg, origin, stepDispatch);
  }

  /**
   * Put `step` on the tail, past the gate: the caller has already checked it.
   *
   * Every Msg dropped at its turn was on the line when `stop()` gave up, so the
   * `DrainTimeoutNotice` has already counted it. A caller holds a promise that
   * must settle, so it gets a `DispatchDiscardedError`. A Msg with no caller
   * goes without a word: an error here would reach the sink and count it twice.
   */
  function enqueueStep(
    msg: M,
    origin: "caller" | "loop" | "tell",
    step: (msg: M) => Promise<void> | undefined,
  ): Promise<void> {
    line.joined(msg._tag);
    const next = tail.then(() => {
      line.reachedTurn(msg._tag);
      if (gate === "abandoned") {
        if (origin === "caller") throw new DispatchDiscardedError(msg._tag);
        return;
      }
      if (bootError !== null) throw bootError;
      return step(msg);
    });
    // Swallow the rejection on the tail so one failing dispatch does NOT poison
    // every later one. The original `next` still rejects for the caller.
    tail = next.catch(() => {});
    return next;
  }

  /**
   * Put a Msg on the tail and answer at once, with no caller left to reject at.
   * The tail is extended synchronously, so two posts from one sender fold in
   * the order they were made. Whatever the step ends with goes to this run's
   * own sink, as for any Msg with no caller. The one exception is a cell that
   * is gone by the Msg's turn on a run with no logged store: the Msg is dropped
   * there, before any fold, so nothing is raised and the default sink has nothing
   * to rethrow. A logged run records the refusal on its log, and the
   * `NoCellError` goes to the sink. A `stop()` that gave up counts the Msg in its
   * notice instead (`enqueueStep`).
   */
  function postMsg(msg: M, takes: (state: S) => boolean): TellAnswer {
    if (gate !== "open") return "stopped";
    if (!takes(state as S)) return "no_cell";
    (session
      ? enqueueDispatch(msg, "loop")
      : enqueueStep(msg, "tell", (queued) =>
          takes(state as S) ? stepDispatch(queued) : undefined,
        )
    ).catch(reportUndelivered);
    return "queued";
  }

  /**
   * Drain the serial tail and detached work to quiescence. A follow-up
   * replaces `tail` before the work that enqueued it resolves, so checking
   * both accounts catches every transitively enqueued follow-up.
   * Bounded by `idleCap` — on cap REJECT with `QuiescenceTimeoutError`, keeping
   * a livelock distinguishable from quiescence (invariant 6).
   */
  async function drainToQuiescence(): Promise<void> {
    for (let i = 0; i < idleCap; i++) {
      const observed = tail;
      await observed;
      if (tail === observed && detachedWork.size === 0) return;
      await Promise.all(detachedWork);
    }
    throw new QuiescenceTimeoutError(idleCap);
  }

  /**
   * The public `dispatch`: await the Msg's OWN transition first (so its own
   * failure surfaces before any drain), then — unless `{ settle: "once" }` —
   * drain the transitive follow-up chain.
   */
  async function dispatchToQuiescence(
    msg: M,
    opts?: DispatchOptions,
  ): Promise<void> {
    await enqueueDispatch(msg, "caller", opts);
    if (opts?.settle === "once") return;
    await drainToQuiescence();
  }

  // The cancel Msg is chosen off the State, so it is built once boot has made
  // one. A stop that arrived before that is folded by `ready`, ahead of any Msg
  // the host sends once it resolves; a later one is queued at once.
  function cancelRun(): Promise<void> {
    if (cancellation === undefined || gate !== "open") return Promise.resolve();
    try {
      return enqueueDispatch(cancellation.cancel(state as S), "loop").catch(
        reportUndelivered,
      );
    } catch (error) {
      reportUndelivered(error);
      return Promise.resolve();
    }
  }

  function onAbort(): void {
    aborted = true;
    release();
    if (booted) void cancelRun();
  }

  async function bootedAfterCancel(): Promise<LoopHandle<S, M>> {
    booted = true;
    if (aborted) await cancelRun();
    return handle;
  }

  // Listening starts before boot does, so a signal that is already aborted
  // keeps boot's own Cmds from starting.
  if (cancellation?.signal.aborted === true) onAbort();
  else cancellation?.signal.addEventListener("abort", onAbort, { once: true });

  // `bootPromise` is the un-swallowed promise `ready` chains off (so callers
  // see the boot error directly); `tail` gets the swallowed branch so a failed
  // boot does not poison every later dispatch's chain (each surfaces
  // `bootError` in `enqueueDispatch`).
  const bootPromise = boot();
  tail = bootPromise.catch((err) => {
    bootError = err;
    refuseAdmission(err);
  });

  async function teardown(): Promise<void> {
    cancellation?.signal.removeEventListener("abort", onAbort);
    // Open the discard window unless the gate is already past it (a halt):
    // the gate only advances.
    if (gate === "open") gate = "draining";
    // Report BEFORE the drain: a drained tail leaves nothing in flight, and
    // the fact worth surfacing is what was outstanding at the moment the
    // host let go (#365).
    if (inFlight.size > 0) {
      report(new RuntimeDiscardedError(inFlight.size), "discard");
    }
    for (const give of [...asking]) give(STOPPED);
    // Drain in-flight work, up to `disposeTimeoutMs`. The gate refuses the
    // follow-ups those handlers return, so the tail ends once each handler
    // has returned; a handler that never returns is what the limit is for
    // (ADR 0025). Either way this resolves, and the teardown below runs.
    await drainTail();
    lastStateReached();
    stopSubs([...subRegistry.keys()]);
    // …then WAIT for the teardown still settling, up to the same limit (see
    // `drainDisposals`).
    await drainDisposals();
    // Flush final State. A save throw does not reject `stop()` (contract:
    // resolves regardless) but IS loss of the last write, so it reaches the
    // sink (invariant 6).
    // A `boot: "restored"` run skips this flush while the current State is the
    // one the store is known to hold, the loaded State or the last one a save
    // accepted: a second write is a second revision for a request that changed
    // nothing. After a refused save nothing is known, so it flushes as a
    // default run does (ADR 0039).
    const held = config.boot === "restored" && Object.is(state, persisted);
    if (
      !held &&
      !session &&
      store &&
      state !== undefined &&
      bootError === null
    ) {
      try {
        await store.save(state);
      } catch (error) {
        report(error, "stop-save");
      }
    }
    storeClosed = true;
    release();
  }

  // The teardown runs once. A second `stop()` — a host calling it again, or the
  // Effect engine's Scope closing after the handle's own `stop()` — gets the
  // first one's promise, so it reports nothing twice and, above all, runs no
  // second final save: that would be a store call after `stop()` has returned
  // (ADR 0025), over a store that may by then belong to a newer run.
  let stopped: Promise<void> | undefined;

  const core: LoopHandle<S, M> = {
    [liveWork]: () => ({ subs: subRegistry.size, cmds: inFlight.size }),
    [driveFailure]: watchForDrive,
    [wokeOwing]: () => owing,
    [post]: postMsg,
    [installedState]: () => installed,
    dispatch: dispatchToQuiescence,
    dispatchOnce: (msg, opts) => enqueueDispatch(msg, "caller", opts),
    getState(): S {
      // TOTAL. A booted handle is only obtainable by awaiting `ready`, which
      // resolves AFTER boot set `state`. That holds for a run `stop()` gave up
      // on mid-load too: its late boot installs the loaded State (`commit`).
      return state as S;
    },
    // A failed boot never hands out a handle. The forward reference resolves
    // at `.then` time, after `handle` below is built.
    ready: bootPromise.then(() =>
      cancellation === undefined ? handle : bootedAfterCancel(),
    ),
    idle: drainToQuiescence,
    stop(): Promise<void> {
      stopped ??= teardown();
      return stopped;
    },
  };
  const handle: LoopHandle<S, M> = Object.assign(
    core,
    ...extensions.map((ext) => ext.handle ?? {}),
  );
  return handle;
}
