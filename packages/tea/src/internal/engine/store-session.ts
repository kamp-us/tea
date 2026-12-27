/** Serialized logged-store mutations owned by one engine activation. */
import type { DeliveryId } from "../../pure/core";
import type { LoggedStore, LogMessage, Store } from "../../runtime-types";
import { isLoggedStore, StoreRefusedError } from "../../runtime-types";
import { viewOf } from "../persistence/durable-log/format";
import { MessageRefusedError } from "../persistence/durable-log/refusals";

const jsonOf = (msg: unknown): unknown => {
  const bytes = JSON.stringify(msg);
  return bytes === undefined ? undefined : JSON.parse(bytes);
};

/** A failed durable mutation, carried to the engine edge with its original cause. */
export class LogWriteFailure {
  constructor(
    readonly cause: unknown,
    /** The log already kept what was saved, so nothing was written and nothing was lost. */
    readonly kept = false,
  ) {}
}

/** Open the optional logged session without wrapping or altering snapshot stores. */
export function storeSession<S, M, C>(
  store: Store<S> | undefined,
  open: () => boolean,
) {
  if (store === undefined || !isLoggedStore<S, M, C>(store)) return undefined;
  const logged: LoggedStore<S, M, C> = store;
  let tail: Promise<unknown> = Promise.resolve();
  let failed: LogWriteFailure | undefined;
  const view = viewOf(logged);
  const refusing = async <T>(read: () => Promise<T>, what: string) => {
    try {
      return await read();
    } catch (cause) {
      throw new StoreRefusedError(what, { cause });
    }
  };
  const write = <T>(
    use: (store: LoggedStore<S, M, C>) => Promise<T>,
    keeps: () => boolean = () => false,
    refusable = false,
  ): Promise<T> => {
    const next = tail.then(async () => {
      if (failed) throw failed;
      if (!open()) throw new Error("Durable store session is closed");
      const kept = keeps();
      try {
        return await use(logged);
      } catch (cause) {
        if (refusable && cause instanceof MessageRefusedError) throw cause;
        // Only a failed mutation poisons (ADR 0038). This session is the store's one writer,
        // so what the log kept before the call is what the call found.
        const failure = new LogWriteFailure(cause, kept);
        if (!failure.kept) failed = failure;
        throw failure;
      }
    });
    tail = next.catch(() => {});
    return next;
  };
  const { check } = view;
  return {
    /**
     * Ask a guarded store's guard about a repeated save, behind every write already queued.
     * Its refusal has a save's shape but wrote nothing, so it does not poison (ADR 0038).
     */
    repeat:
      check &&
      (() =>
        tail.then(async () => {
          if (failed) throw failed;
          if (!open()) throw new Error("Durable store session is closed");
          try {
            await check();
          } catch (cause) {
            throw new LogWriteFailure(cause, true);
          }
        })),
    owes: (id: DeliveryId) =>
      refusing(() => view.owes(id), "durable ledger could not be read"),
    recover: () =>
      refusing(() => view.recover(), "durable log could not be read"),
    answer: (id: DeliveryId, inputId: string) =>
      refusing(() => view.answer(id, inputId), "durable log could not be read"),
    // Behind every write already queued, so a read after an admission sees it.
    admitted: (inputId: string) =>
      refusing(
        () => tail.then(() => view.admitted(inputId)),
        "durable log could not be read",
      ),
    /** What the log would hand back for this Msg. It writes and reads nothing. */
    retained: (msg: M): unknown =>
      view.retained === undefined ? jsonOf(msg) : view.retained(msg),
    write,
    /**
     * Admit a message. A refused repeat of one the log keeps wrote nothing, and fails alone.
     * `refusable`: so does a {@link MessageRefusedError}, which came before any write.
     */
    append: (message: LogMessage<M>, refusable = false) =>
      write(
        (store) => store.appendMessage(message),
        () => view.keeps?.(message) ?? false,
        refusable,
      ),
    poisoned: () => failed,
  };
}

/** Invocation-local failure signal used by engine adapters for interrupted work. */
export const handlerFailed: unique symbol = Symbol("tea.handlerFailed");

/** Invocation-local signal of a cell whose detached work ended in `owed()`. */
export const handlerOwed: unique symbol = Symbol("tea.handlerOwed");

/**
 * Set on the ctx of a handler called again to read back the receiver's first
 * outcome (`receipt`). What it gives is evidence about the earlier send, so a cell
 * that would settle a throw as a failure lets the throw through instead. A shared
 * symbol: the tool's cell can come from another installed copy than the engine.
 */
export const readsReceipt: unique symbol = Symbol.for(
  "@kampus/tea:reads-receipt",
) as never;

/** Whether this call reads a receipt back; see {@link readsReceipt}. */
export function isReadingReceipt(ctx: unknown): boolean {
  return typeof ctx === "object" && ctx !== null && readsReceipt in ctx;
}

/** End this invocation as `owed()` does, for work its cell did not return. */
export function oweHandler(ctx: unknown): void {
  const owe =
    typeof ctx === "object" && ctx !== null
      ? (ctx as { [handlerOwed]?: () => void })[handlerOwed]
      : undefined;
  if (owe === undefined) throw new Error("Owed requires a logged invocation");
  owe();
}

/** Mark an interrupted handler without turning it into successful void. */
export function failHandler(ctx: unknown): void {
  if (typeof ctx === "object" && ctx !== null)
    (ctx as { [handlerFailed]?: () => void })[handlerFailed]?.();
}

/**
 * Read the answer this delivery already keeps under a caller-chosen part
 * (#1060): the Msg on the log, or `undefined` when the part holds none. Only a
 * logged delivery's ctx carries it.
 */
export type KeptAnswer<M> = (part: number) => Promise<M | undefined>;

/** Invocation-local key for a logged delivery's {@link KeptAnswer} read. */
export const keptAnswer: unique symbol = Symbol("tea.keptAnswer");

/** This invocation's {@link KeptAnswer} read, when it is a logged delivery. */
export function keptAnswerOf<M>(ctx: unknown): KeptAnswer<M> | undefined {
  return typeof ctx === "object" && ctx !== null
    ? (ctx as { [keptAnswer]?: KeptAnswer<M> })[keptAnswer]
    : undefined;
}
