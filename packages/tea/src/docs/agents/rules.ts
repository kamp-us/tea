/**
 * The one list of recommendations. `docs:agents` renders it into `AGENTS.md` and
 * `docs/README.md`, and `docs:reference` links each named symbol back to it. A
 * tier is never written here: both indexes read it from the symbol's own
 * metadata (`recommendedSymbols` in `../reference/generate-reference.ts`).
 */
export interface Rule {
  /** The anchor of its row in `docs/README.md`. */
  readonly id: string;
  readonly when: string;
  readonly use: string;
  readonly from: string;
  readonly page: string;
  readonly instead?: string;
  /**
   * What a reader can run as printed. `steps`: the `ts` blocks of the page's
   * numbered sections 1 to `steps`, in order, are one program; a later section
   * can show fragments. A path: that file, printed on the reference entry of
   * the first rule naming it, ending in the `// Prints:` lines it is held to.
   * Omitted: both indexes label the page partial.
   */
  readonly example?:
    | { readonly steps: number }
    | `examples/recommended/${string}.ts`;
}

export const rules: readonly Rule[] = [
  {
    id: "lifecycle",
    when: "Existing code keeps a lifecycle in a status field or booleans, and each writer guards its own moves",
    use: "defineMachine, tryApplyCell",
    from: "@kampus/tea",
    page: "docs/how-to/turn-a-lifecycle-into-a-machine.md",
    instead:
      "per-writer guards and hidden states; send every writer through one transitions table",
    example: { steps: 5 },
  },
  {
    id: "late-answers",
    when: "One current request: replies arrive out of order and an old answer overwrites newer state; ignore late answers",
    use: "defineMachine, Identity",
    from: "@kampus/tea",
    page: "docs/how-to/ignore-a-late-answer.md",
    instead:
      "comparing request ids in every cell; give defineMachine an identity: { ofState, ofMsg }, one per machine, not per field",
    example: { steps: 4 },
  },
  {
    id: "late-answers-by-hand",
    when: "You step the machine yourself and must ignore late answers to its one current request",
    use: "applyCell",
    from: "@kampus/tea",
    page: "docs/how-to/ignore-a-late-answer.md#3-step-the-machine-in-your-own-host",
    instead: "a custom filter; applyCell drops what the identity drops",
    example: { steps: 4 },
  },
  {
    id: "journal-store",
    when: "Save to your own database or ledger that can append atomically and read in order",
    use: "Journal, eventSourcedStore",
    from: "@kampus/tea/persistence",
    page: "docs/how-to/make-durable.md",
    instead:
      "a Store with no log; eventSourcedStore retains owed work (one writer per stream)",
  },
  {
    id: "one-sql-row",
    when: "Save the latest State in one SQL row with compare-and-set",
    use: "rowStore",
    from: "@kampus/tea/persistence",
    page: "docs/reference/persistence.md#rowStore",
    instead:
      "hand-written revision fencing; use a RowPort and { fenced: true }",
    example: "examples/recommended/one-sql-row.ts",
  },
  {
    id: "two-writers",
    when: "Two processes may write the same machine's log",
    use: "FencedJournal, eventSourcedStore",
    from: "@kampus/tea/persistence",
    page: "docs/reference/persistence.md#eventSourcedStore",
    instead: "unchecked appends; use a FencedJournal and { fenced: true }",
  },
  {
    id: "check-a-journal",
    when: "Check that your storage driver keeps order and atomic batches",
    use: "journalConformance",
    from: "@kampus/tea/testing/pbt",
    page: "docs/reference/persistence.md#check-a-host-written-journal",
    instead: "your own driver tests; inspect failed and skipped cases",
  },
  {
    id: "long-work",
    when: "Work takes longer than one call or the platform's request limit",
    use: "owed",
    from: "@kampus/tea",
    page: "docs/how-to/make-durable.md#6-hand-long-work-to-an-external-owner",
    instead:
      "awaiting the whole job; hand off durably, return owed(), then dispatch(msg, { answerTo }) later (logged store only)",
  },
  {
    id: "recovery",
    when: "A log store refuses a run: an operation does not say what a restart may do",
    use: "recover",
    from: "@kampus/tea/promise",
    page: "docs/how-to/make-durable.md#8-say-what-a-restart-may-do-with-unanswered-work",
    instead:
      "repeat everywhere; choose repeat, receipt, query or hold by what the receiver does with a second request (agents: recovery on tool(), modelRecovery on defineAgent)",
  },
  {
    id: "pending-work",
    when: "List work still owed",
    use: "logOwed",
    from: "@kampus/tea",
    page: "docs/how-to/make-durable.md#list-what-a-run-still-owes",
    instead: "a full ledger read; call logOwed(store)",
  },
  {
    id: "stored-state",
    when: "Read a stored run's current State without waking it",
    use: "logState",
    from: "@kampus/tea",
    page: "docs/how-to/make-durable.md#5-end-each-call-and-return-the-next-alarm",
    instead:
      "folding the whole log; logState(machine, store) starts at the newest checkpoint",
  },
  {
    id: "restart",
    when: "Restart a Node process and see what its run owes before it acts",
    use: "fileJournal",
    from: "@kampus/tea/node",
    page: "docs/how-to/restart-a-node-run.md",
    instead:
      "your own pending list; run eventSourcedStore(fileJournal(dir), schemas), never the journal itself. logState and logLedger only read; run acts. One owner at a time: { fenced: true } guards only log writes, so fence or dedupe outside actions too",
    example: { steps: 3 },
  },
  {
    id: "host-deadline",
    when: "The host must wake the machine at its next deadline after the call ends",
    use: "deadline.subs, deadline.exceeded",
    from: "@kampus/tea/resilience",
    page: "docs/how-to/make-durable.md#5-end-each-call-and-return-the-next-alarm",
    instead:
      "an in-process timer after stop; share one deadline selector and set the platform alarm",
    example: "examples/recommended/object-deadline.ts",
  },
  {
    id: "typed-effect",
    when: "A Cmd needs typed success and error outcomes",
    use: "Cmd.define",
    from: "@kampus/tea",
    page: "docs/how-to/run-on-the-promise-engine.md",
    instead:
      "hand-written outcome Msgs; declare input and ok schemas and err tags. Plain Cmds and Subs may share a reply decoder",
  },
  {
    id: "saved-state-shape",
    when: "The saved State shape changed and old saves must still load",
    use: "schemaMigrate",
    from: "@kampus/tea",
    page: "docs/reference/tea.md#schemaMigrate",
    instead:
      "repeated boundary parsing; give Store.migrate a schemaMigrate(schema, upcast)",
  },
  {
    id: "logged-run-shape",
    when: "A logged run's Msg, State or Cmd shape changed and its old records must still read",
    use: "eventSourcedStore",
    from: "@kampus/tea/persistence",
    page: "docs/how-to/migrate-a-saved-state.md#5-read-a-logged-run-whose-shape-changed",
    instead: "rewriting the log; upgrade old records in the store's schemas",
  },
  {
    id: "accepted-now",
    when: "Check which Msgs the full current State accepts",
    use: "acceptedTypes",
    from: "@kampus/tea",
    page: "docs/reference/tea.md#acceptedTypes",
    example: "examples/recommended/ask-a-machine.ts",
  },
  {
    id: "accepted-in-a-phase",
    when: "Check which Msgs a named phase accepts, with no State in hand",
    use: "acceptsOf",
    from: "@kampus/tea",
    page: "docs/reference/tea.md#acceptsOf",
    example: "examples/recommended/ask-a-machine.ts",
  },
  {
    id: "all-messages",
    when: "List every Msg the whole machine handles",
    use: "msgKeysOf",
    from: "@kampus/tea",
    page: "docs/reference/tea.md#msgKeysOf",
    example: "examples/recommended/ask-a-machine.ts",
  },
  {
    id: "refusal-as-data",
    when: "Step once and read a refusal as data",
    use: "tryApplyCell",
    from: "@kampus/tea",
    page: "docs/how-to/turn-a-lifecycle-into-a-machine.md#4-ask-the-machine-from-wherever-the-decision-is-made-today",
    example: "examples/recommended/step-a-machine.ts",
  },
  {
    id: "checked-step",
    when: "Step once with development checks that the cell is pure",
    use: "applyCellChecked",
    from: "@kampus/tea",
    page: "docs/reference/tea.md#applyCellChecked",
    example: "examples/recommended/step-a-machine.ts",
  },
  {
    id: "replay-a-sequence",
    when: "Run a sequence of Msgs with no engine and check the result",
    use: "replay",
    from: "@kampus/tea",
    page: "docs/how-to/replay-in-a-test.md",
    example: "examples/recommended/step-a-machine.ts",
  },
  {
    id: "lost-draft",
    when: "Find which Msg lost data",
    use: "recorder, replayTrace",
    from: "@kampus/tea/persistence",
    page: "docs/how-to/find-a-lost-draft.md",
    example: { steps: 4 },
  },
  {
    id: "preview",
    when: "Recheck edits on delivery",
    use: "acceptedTypes, tryApplyCell",
    from: "@kampus/tea",
    page: "docs/how-to/preview-an-edit.md",
    example: { steps: 4 },
  },
  {
    id: "agent-progress",
    when: "Show an agent run's progress in a UI while it runs",
    use: "defineAgent",
    from: "@kampus/tea/agent",
    page: "docs/how-to/show-a-run-in-progress.md",
    instead:
      "driving the kernel loop; pass agent.run(input, { onEvent }). It reports this process's steps, each turn once it settles: no tokens, no steps from before a resume",
    example: "examples/recommended/agent-progress.ts",
  },
  {
    id: "agent-trace",
    when: "Trace an agent run with OpenTelemetry or Langfuse",
    use: "agentSpans",
    from: "@kampus/tea/otel",
    page: "docs/how-to/trace-an-agent-run-in-langfuse.md",
    instead:
      "hand-written spans; pass agent.run(input, { onEvent: spans.onEvent }) and call spans.end() in a finally",
    example: "examples/recommended/agent-trace.ts",
  },
  {
    id: "jev-question",
    when: "Classify text with Jev and get a typed answer",
    use: "createJevAsk",
    from: "@kampus/tea/jev",
    page: "docs/how-to/ask-jev-a-typed-question.md",
    instead:
      "parsing free text; call ask.attempt in update, list ask.run in cmds and return ask.decode(cmd.input, reply) from its handler. It has no deadline: time out there and return ask.rejected(cause)",
    example: "examples/recommended/jev-question.ts",
  },
] satisfies readonly Rule[];
