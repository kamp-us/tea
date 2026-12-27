// @vitest-environment happy-dom
/**
 * `examples/live-search.ts` inside a component, through the public `useMachine`:
 * how many reads a redraw, a refresh, a hide and show, and an unmount and
 * remount start and clean up, and what their runners dispatch. `author` has its
 * answer before each test changes `title`, and must keep it. The machine's own rules are
 * tested in `src/examples-live-search.test.ts`.
 */

import type { Store } from "@kampus/tea";
import { memoryStore } from "@kampus/tea/mem";
import { run } from "@kampus/tea/promise";
import { useMachine } from "@kampus/tea/react";
import { Activity, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Field,
  type Find,
  type LiveMsg,
  liveRunners,
  liveSearch,
  type Search,
} from "../../../examples/live-search";
import {
  countDispatches,
  heldService,
  quiet,
} from "../../__fixtures__/held-service";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const countedRunners = (find: Find) =>
  countDispatches("search_service", liveRunners(find));

let root: Root;
let container: HTMLDivElement;
let service: ReturnType<typeof heldService>;
let runners: ReturnType<typeof countedRunners>;
let store: Store<Search>;
let send: (msg: LiveMsg) => void;
let draws: number;

const text = (field: Field) =>
  field._tag === "found" ? field.results.join() : field._tag;

function SearchBox() {
  const [state, dispatch] = useMachine(liveSearch, {
    run,
    ctx: undefined,
    subscribe: runners.subscribe,
    store,
  });
  send = dispatch;
  draws += 1;
  return `${text(state.title)} | ${text(state.author)}`;
}

const render = (node: ReactNode) =>
  act(async () => {
    root.render(node);
    await quiet();
  });
const dispatch = (msg: LiveMsg) =>
  act(async () => {
    send(msg);
    await quiet();
  });
const edit = (query: string) =>
  dispatch({ _tag: "user_edited", field: "title", query });
const answer = (nth: number, results: string[]) =>
  act(() => service.read(nth).answer(results));
/** Reads started, reads cleaned up, and Msgs their runners dispatched. */
const counts = () => [
  service.reads.length,
  service.cleanups(),
  runners.dispatched.length,
];
const shown = () => container.textContent;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  service = heldService();
  runners = countedRunners(service.find);
  store = memoryStore<Search>();
  draws = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** Read 1 answers `author`. Read 2 is `title`, still waiting. */
async function authorFoundTitleWaiting(node: ReactNode) {
  await render(node);
  await dispatch({ _tag: "user_edited", field: "author", query: "kay" });
  await answer(1, ["Alan Kay"]);
  await edit("tea");
  expect(shown()).toBe("waiting | Alan Kay");
  expect(counts()).toEqual([2, 1, 1]);
}

describe("live search in a component", () => {
  it("starts nothing on a redraw, and one read on an edit or a refresh", async () => {
    await authorFoundTitleWaiting(<SearchBox />);
    const before = draws;
    await render(<SearchBox />);
    await render(<SearchBox />);
    expect(draws).toBeGreaterThan(before);
    expect(counts()).toEqual([2, 1, 1]);

    await edit("team");
    expect(counts()).toEqual([3, 2, 1]);
    await answer(2, ["retired"]);
    expect(shown()).toBe("waiting | Alan Kay");
    expect(counts()).toEqual([3, 2, 1]);
    await answer(3, ["team"]);
    expect(shown()).toBe("team | Alan Kay");
    expect(counts()).toEqual([3, 3, 2]);

    await dispatch({ _tag: "user_refreshed", field: "title" });
    expect(service.queries()).toEqual(["kay", "tea", "team", "team"]);
    expect(shown()).toBe("waiting | Alan Kay");
    expect(counts()).toEqual([4, 3, 2]);
  });

  it("retires the read on a hide and starts it once on the show", async () => {
    const box = (visible: boolean) => (
      <Activity mode={visible ? "visible" : "hidden"}>
        <SearchBox />
      </Activity>
    );
    await authorFoundTitleWaiting(box(true));
    await render(box(false));
    expect(counts()).toEqual([2, 2, 1]);
    await render(box(true));
    expect(counts()).toEqual([3, 2, 1]);

    // Both title reads are attempt 1, so only the runner can silence the old one.
    await answer(2, ["retired"]);
    expect(shown()).toBe("waiting | Alan Kay");
    expect(counts()).toEqual([3, 2, 1]);
    await answer(3, ["shown"]);
    expect(shown()).toBe("shown | Alan Kay");
    expect(counts()).toEqual([3, 3, 2]);

    await render(box(false));
    await render(box(true));
    expect(shown()).toBe("shown | Alan Kay");
    expect(counts()).toEqual([3, 3, 2]);
  });

  it("retires the read on an unmount and restores the saved wait once", async () => {
    await authorFoundTitleWaiting(<SearchBox />);
    await render(null);
    expect(counts()).toEqual([2, 2, 1]);
    // With nothing mounted, a late answer still reaches no dispatch.
    await answer(2, ["retired"]);
    expect(counts()).toEqual([2, 2, 1]);

    await render(<SearchBox />);
    expect(shown()).toBe("waiting | Alan Kay");
    expect(service.queries()).toEqual(["kay", "tea", "tea"]);
    await answer(3, ["restored"]);
    expect(shown()).toBe("restored | Alan Kay");
    expect(counts()).toEqual([3, 3, 2]);
  });
});
