import { defineMachine } from "@kampus/tea";
import {
  createJevAsk,
  type JevHttpReply,
  type JevSlice,
  type JevTimerMsg,
  jevQuestions,
} from "@kampus/tea/jev";
import { run } from "@kampus/tea/promise";

const questions = jevQuestions({
  category: {
    type: "choice",
    instructions: "Which budget line does this expense belong to?",
    criteria: { groceries: "Food shops", dining: "Restaurants and bars" },
  },
});
const ask = createJevAsk({ seed: "docs", questions });

interface State {
  readonly jev: JevSlice<typeof questions>;
}
type Msg =
  | {
      readonly _tag: "user_added_expense";
      readonly memo: string;
      readonly at: number;
    }
  | JevTimerMsg;

const expense = defineMachine({
  types: { model: {} as State, msg: {} as Msg },
  cmds: [ask.run],
  init: (loaded) => [loaded ?? { jev: ask.init() }, []],
  update: {
    user_added_expense: (s, m) => {
      const [jev, cmds] = ask.attempt(s.jev, "tx-1", m.memo, m.at);
      return [{ jev }, cmds];
    },
    resilient_run_ok: (s, m) => {
      const [jev, cmds] = ask.succeed(s.jev, m);
      return [{ jev }, cmds];
    },
    resilient_run_err: (s, m) => {
      const [jev, cmds] = ask.fail(s.jev, m);
      return [{ jev }, cmds];
    },
    deadline_exceeded: (s, m) => {
      const [jev, cmds] = ask.onTimer(s.jev, m);
      return [{ jev }, cmds];
    },
  },
  subs: [{ _tag: "timer", deps: (s: State) => ask.timer(s.jev) }],
});

// A scripted reply, so this file needs no key. Replace it with your `fetch`.
const callJev = async (): Promise<JevHttpReply> => ({
  status: 200,
  body: {
    model: "jev-1",
    answers: {
      category: {
        type: "choice",
        choice: "dining",
        confidence: 0.93,
        probabilities: { groceries: 0.07, dining: 0.93 },
      },
    },
    usage: { input_tokens: 9, output_tokens: 2 },
  },
});

const rt = await run(expense, {
  interpret: {
    resilient_run: async (cmd) => {
      try {
        return ask.decode(cmd.input, await callJev());
      } catch (cause) {
        return ask.rejected(cause);
      }
    },
  },
}).ready;
await rt.dispatch({
  _tag: "user_added_expense",
  memo: "PIZZA NAPOLI 24.10",
  at: 0,
});
await rt.stop();

const call = rt.getState().jev.calls["tx-1"];
if (call?.phase === "succeeded") {
  const { choice, confidence } = call.result.answers.category;
  console.log(choice, confidence); // `choice` is "groceries" | "dining"
}

// Prints:
// dining 0.93
