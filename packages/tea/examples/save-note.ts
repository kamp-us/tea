import { Cmd, defineMachine, type OnError, Outcome } from "@kampus/tea";
import { eventSourcedStore, type Journal } from "@kampus/tea/persistence";
import { recover, run } from "@kampus/tea/promise";
import { z } from "zod";

// One entry per request, kept after its answer: this is what a wake reads to
// tell a completed save from an uncertain one.
const request = z.discriminatedUnion("status", [
  z.object({
    // "needs_reconciling": a reply came, but it does not say if the note exists.
    status: z.enum(["saving", "rejected", "needs_reconciling"]),
    text: z.string(),
  }),
  z.object({
    status: z.literal("saved"),
    text: z.string(),
    note: z.number(),
  }),
]);
const notebookState = z.object({ requests: z.record(z.string(), request) });
export type NotebookState = z.infer<typeof notebookState>;
// Prefixed, so an id such as "toString" or "__proto__" never names a property
// every object already has.
const keyOf = (requestId: string) => `request:${requestId}`;
const record = (
  s: NotebookState,
  requestId: string,
  entry: z.infer<typeof request>,
): NotebookState => ({
  requests: { ...s.requests, [keyOf(requestId)]: entry },
});

const saveInput = z.object({ requestId: z.string(), text: z.string() });
export const save = Cmd.define("save", {
  input: saveInput,
  ok: z.object({ note: z.number() }),
  err: ["rejected"],
  loggedCmd: {
    keep: (cmd) => cmd, // The log writes the whole Cmd.
    restore: (cmd, state) => {
      const { requests } = state as NotebookState;
      const status = requests[keyOf(cmd.requestId)]?.status;
      // Retire only this request's answered work. With no answer in the
      // State, the write may or may not have happened: hand the Cmd out again.
      return status === undefined || status === "saving" ? cmd : null;
    },
  },
});
export type SaveCmd = ReturnType<typeof save>;

const userRequestedSave = z.object({
  _tag: z.literal("user_requested_save"),
  ...saveInput.shape,
});

export const notebook = defineMachine({
  types: {
    model: {} as NotebookState,
    msg: {} as z.infer<typeof userRequestedSave>,
  },
  cmds: [save],
  init: (loaded) => [loaded ?? { requests: {} }, []],
  update: {
    user_requested_save: (s, { requestId, text }) =>
      s.requests[keyOf(requestId)] === undefined
        ? [
            record(s, requestId, { status: "saving", text }),
            [save({ requestId, text })],
          ]
        : [s, []], // A repeated request reads the entry it already has.
    save_ok: (s, { cmd: { requestId, text }, value }) => [
      record(s, requestId, { status: "saved", text, note: value.note }),
      [],
    ],
    save_err: (s, { cmd: { requestId, text }, error }) => [
      record(s, requestId, {
        // Only a declared rejection says that nothing was written.
        status: error._tag === "rejected" ? "rejected" : "needs_reconciling",
        text,
      }),
      [],
    ],
  },
});

const saveCommand = z.object({ _tag: z.literal("save"), ...saveInput.shape });
const notebookMessage = z.discriminatedUnion("_tag", [
  userRequestedSave,
  z.object({
    _tag: z.literal("save_ok"),
    cmd: saveCommand,
    value: z.object({ note: z.number() }),
    at: z.number(),
  }),
  z.object({
    _tag: z.literal("save_err"),
    cmd: saveCommand,
    error: z.discriminatedUnion("_tag", [
      z.object({ _tag: z.literal("rejected") }),
      z.object({
        _tag: z.literal("malformed_result"),
        issues: z.array(z.object({ path: z.string(), message: z.string() })),
      }),
    ]),
    at: z.number(),
  }),
]);

export const notebookStore = (journal: Journal, snapshotEvery = 100) =>
  eventSourcedStore(journal, {
    state: notebookState,
    message: notebookMessage,
    command: saveCommand,
    snapshotEvery,
  });

/** The note's number, or `"rejected"` when the service definitely refused it. */
export type SaveReply = number | "rejected";
export const saveOutcome = (reply: SaveReply) =>
  reply === "rejected"
    ? Outcome.err({ _tag: "rejected" as const })
    : Outcome.ok({ note: reply });

/**
 * Your notes service. It writes the `requestId`, the text and its first reply
 * together, gives that reply again for the same text, and throws on another text.
 * If it throws, `onError` hears of it and the save stays owed for the next wake.
 */
export const openNotebook = (
  journal: Journal,
  saveOnce: (requestId: string, text: string) => Promise<SaveReply>,
  onError: OnError = (error, { phase }) =>
    console.error(`notebook, ${phase}:`, error),
) =>
  run(notebook, {
    store: notebookStore(journal),
    onError,
    interpret: {
      save: recover(
        async (cmd: SaveCmd) =>
          saveOutcome(await saveOnce(cmd.requestId, cmd.text)),
        { _tag: "receipt", key: (cmd) => cmd.requestId },
      ),
    },
  }).ready;
