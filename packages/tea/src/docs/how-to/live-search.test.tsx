// @vitest-environment happy-dom
/**
 * `examples/live-search.ts` inside a component, through the public `useMachine`:
 * how many reads a redraw, a refresh, a hide and show, and an unmount and
 * remount start and clean up. The machine's own rules are tested in
 * `src/examples-live-search.test.ts`.
 */

import type { Store } from "@kampus/tea";
import { memoryStore } from "@kampus/tea/mem";
import { run } from "@kampus/tea/promise";
import { useMachine } from "@kampus/tea/react";
import { Activity, act, type ReactNode, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type LiveMsg,
  liveRunners,
  liveSearch,
  type Search,
} from "../../../examples/live-search";
import { heldService, quiet } from "./live-search-service";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let service: ReturnType<typeof heldService>;
let store: Store<Search>;
let send: (msg: LiveMsg) => void;
let draws: number;

function SearchBox() {
  const subscribe = useMemo(() => liveRunners(service.find), []);
  const [state, dispatch] = useMachine(liveSearch, {
    run,
    ctx: undefined,
    subscribe,
    store,
  });
  send = dispatch;
  draws += 1;
  const { title } = state;
  return title._tag === "found" ? title.results.join() : title._tag;
}

const render = (node: ReactNode) =>
  act(async () => {
    root.render(node);
    await quiet();
  });
const edit = (query: string) =>
  act(async () => {
    send({ _tag: "edited", field: "title", query });
    await quiet();
  });
const answer = (nth: number, results: string[]) =>
  act(() => service.read(nth).answer(results));
const counts = () => ({
  starts: service.reads.length,
  cleanups: service.cleanups(),
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  service = heldService();
  store = memoryStore<Search>();
  draws = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("live search in a component", () => {
  it("starts nothing on a redraw, and one read on a refresh", async () => {
    await render(<SearchBox />);
    await edit("tea");
    expect(counts()).toEqual({ starts: 1, cleanups: 0 });

    const before = draws;
    await render(<SearchBox />);
    await render(<SearchBox />);
    expect(draws).toBeGreaterThan(before);
    expect(counts()).toEqual({ starts: 1, cleanups: 0 });

    await answer(1, ["one"]);
    await render(<SearchBox />);
    expect(container.textContent).toBe("one");
    expect(counts()).toEqual({ starts: 1, cleanups: 1 });

    await act(async () => {
      send({ _tag: "refreshed", field: "title" });
      await quiet();
    });
    expect(service.queries()).toEqual(["tea", "tea"]);
    expect(counts()).toEqual({ starts: 2, cleanups: 1 });
  });

  it("retires the read on a hide and starts it once on the show", async () => {
    const shown = (visible: boolean) => (
      <Activity mode={visible ? "visible" : "hidden"}>
        <SearchBox />
      </Activity>
    );
    await render(shown(true));
    await edit("tea");
    await render(shown(false));
    expect(counts()).toEqual({ starts: 1, cleanups: 1 });
    await render(shown(true));
    expect(counts()).toEqual({ starts: 2, cleanups: 1 });

    // Both reads carry attempt 1, so the retired runner is what stays silent.
    await answer(1, ["retired"]);
    expect(container.textContent).toBe("waiting");
    await answer(2, ["shown"]);
    expect(container.textContent).toBe("shown");
    expect(counts()).toEqual({ starts: 2, cleanups: 2 });

    await render(shown(false));
    await render(shown(true));
    expect(counts()).toEqual({ starts: 2, cleanups: 2 });
  });

  it("retires the read on an unmount and restores it once on a remount", async () => {
    await render(<SearchBox />);
    await edit("tea");
    await render(null);
    expect(counts()).toEqual({ starts: 1, cleanups: 1 });

    await render(<SearchBox />);
    expect(counts()).toEqual({ starts: 2, cleanups: 1 });
    await answer(1, ["retired"]);
    expect(container.textContent).toBe("waiting");
    await answer(2, ["restored"]);
    expect(container.textContent).toBe("restored");
    expect(counts()).toEqual({ starts: 2, cleanups: 2 });
  });
});
