import { describe, expect, it } from "vitest";
import { owedCallsOf } from "../internal/owed-calls";
import { cmdContractOver } from "../pure/core";
import {
  brainRun,
  brainRunFrom,
  errOf,
  type LlmCall,
  type LlmFailMsg,
} from "./call";

// ---------------------------------------------------------------------------
// The brain call's typed failure and its run Cmd. The slice that tracks the call
// is `internal/call-slice`, tested there.
// ---------------------------------------------------------------------------

const call: LlmCall<"act"> = { purpose: "act", payload: { prompt: "go" } };

describe("errOf", () => {
  const fail = (cause: unknown): LlmFailMsg<"act"> => ({
    _tag: "resilient_run_err",
    cmd: { _tag: "resilient_run", key: "act", input: call },
    error: { _tag: "port_rejected", cause },
    at: 5,
  });

  it("reads a settled failure back as the typed, purpose-tagged LlmErr", () => {
    const boom = new Error("provider 503");
    expect(errOf(fail(boom))).toEqual({
      key: "act",
      purpose: "act",
      reason: "provider 503",
      error: boom,
      // Logged before the handler wrote a type: the fallback.
      type: "_OTHER",
    });
  });

  it("reads the failure's class: the handler's type, or the kernel's own tag", () => {
    const written: LlmFailMsg<"act"> = {
      ...fail("x"),
      error: { _tag: "port_rejected", cause: "x", reason: "x", type: "429" },
    };
    const late: LlmFailMsg<"act"> = {
      ...fail("x"),
      error: { _tag: "deadline_exceeded" },
    };
    const malformed: LlmFailMsg<"act"> = {
      ...fail("x"),
      error: { _tag: "malformed_result", issues: [] },
    };
    expect(errOf(written).type).toBe("429");
    expect(errOf(late).type).toBe("deadline_exceeded");
    expect(errOf(malformed).type).toBe("malformed_result");
  });
});

describe("the run Cmd", () => {
  it("is Cmd.define'd: the engine mints resilient_run_ok / _err from the handler's outcome", () => {
    expect(brainRun.cmdType).toBe("resilient_run");
    expect(brainRun.okType).toBe("resilient_run_ok");
    expect(brainRun.errType).toBe("resilient_run_err");
    expect(brainRun.errTags).toContain("port_rejected");
  });

  it("settles carrying the call, not its prompt, and is checked against the full issued Cmd", () => {
    const contract = cmdContractOver([brainRun], () => 0);
    const prompt = { history: "x".repeat(10_000) };
    const issued = {
      _tag: "resilient_run",
      key: "act",
      input: { purpose: "act", payload: prompt },
    } as const;
    const answer = {
      _tag: "resilient_run_err",
      cmd: issued,
      error: { _tag: "port_rejected", cause: "x" },
      at: 4,
    };
    const settled = contract.answer(issued, answer);
    expect(settled).toEqual({
      ...answer,
      cmd: {
        _tag: "resilient_run",
        key: "act",
        input: { purpose: "act", payload: null },
      },
    });
    expect(JSON.stringify(settled).length).toBeLessThan(1_000);
    expect(issued.input.payload).toEqual(prompt);
    expect(() =>
      contract.answer(issued, {
        ...answer,
        cmd: { ...issued, input: { ...issued.input, payload: null } },
      }),
    ).toThrow("Answer Cmd mismatch");
  });

  it("hands a logged full prompt out as written, without building it again, only while its call is awaited", () => {
    const { logged } = cmdContractOver(
      [
        brainRunFrom({
          awaits: (state, id) => state === id,
          requestOf: () => {
            throw new Error("a prompt the log holds is not built again");
          },
        }),
      ],
      () => 0,
    );
    const full = { _tag: "resilient_run", key: "act", id: "a", input: call };
    expect(logged.restore(full, "a")).toBe(full);
    expect(logged.restore(full, "b")).toBeNull();
  });

  it("speaks for the agent's two model calls and leaves every other Cmd alone", () => {
    const calls = owedCallsOf([
      brainRunFrom({
        awaits: (state, id) => state === id,
        requestOf: () => call,
      }),
    ]);
    const said = (_tag: string, id?: string) => {
      const owed = { _tag, ...(id === undefined ? {} : { id }) };
      return [calls?.refusal(owed) ?? null, calls?.awaited(owed, "a")];
    };
    for (const tag of ["resilient_run", "compact_run"]) {
      expect(said(tag, "a")).toEqual([null, true]);
      expect(said(tag, "b")).toEqual([null, false]);
      expect(said(tag)[0]).toContain(`("${tag}") logged without a call id`);
    }
    expect(said("send_email")).toEqual([null, true]);
    expect(said("send_email", "b")).toEqual([null, true]);
  });
});
