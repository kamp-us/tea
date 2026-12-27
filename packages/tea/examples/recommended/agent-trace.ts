import { defineAgent } from "@kampus/tea/agent";
import { agentSpans } from "@kampus/tea/otel";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";

// Keeps spans in memory. Replace it with your backend's span processor.
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});

// A scripted model, so this file needs no key.
const agent = defineAgent({
  model: async () => ({ content: "done", toolCalls: [] }),
  tools: [],
  instructions: "Summarise the page.",
});

const spans = agentSpans({
  tracer: provider.getTracer("docs"),
  name: "summary",
});
try {
  await agent.run("https://example.com", { onEvent: spans.onEvent });
} finally {
  spans.end(); // A run that threw leaves spans open.
}
for (const span of exporter.getFinishedSpans()) console.log(span.name);

// Prints:
// chat.attempt
// chat
// invoke_agent summary
