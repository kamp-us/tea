import { type AgentTurn, defineAgent, tool } from "@kampus/tea/agent";
import { z } from "zod";

const lookup = tool(
  "lookup",
  {
    description: "Look up a colour's hex code",
    input: z.object({ colour: z.string() }),
    ok: z.object({ hex: z.string() }),
    err: [],
  },
  async (_args, _ctx, { ok }) => ok({ hex: "#2563eb" }),
);

// A scripted model, so this file needs no key. Replace it with your provider.
const script: AgentTurn[] = [
  {
    content: "Looking it up.",
    toolCalls: [{ callId: "c1", name: "lookup", args: { colour: "blue" } }],
  },
  { content: "Blue is #2563eb.", toolCalls: [] },
];
const agent = defineAgent({
  model: async () => script.shift() ?? { content: "", toolCalls: [] },
  tools: [lookup],
  instructions: "Answer with a hex code.",
});

// In a UI, set your view's state here instead of printing.
await agent.run("What is blue?", {
  onEvent: (event) => {
    if (event._tag === "ToolStarted") console.log("running", event.name);
    if (event._tag === "ToolSettled") console.log("settled", event.callId);
    if (event._tag === "TurnSettled") console.log("said:", event.turn.content);
    if (event._tag === "RunDone") console.log("ended:", event.status.kind);
  },
});

// Prints:
// said: Looking it up.
// running lookup
// settled c1
// said: Blue is #2563eb.
// ended: done
