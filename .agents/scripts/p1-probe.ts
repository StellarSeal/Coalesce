import { createProvider } from "../../apps/daemon/src/agent/provider";

const cfg = {
  apiKey: "sk-0440c697795fbdda-nw6mpq-6e3707a6",
  baseUrl: "http://localhost:20128/v1",
  model: "seul:/china",
};
const provider = createProvider(cfg);

// Test 1: multi-chunk streaming (longer response forces multiple SSE chunks)
console.log("=== Test 1: multi-chunk streaming ===");
const deltas1: string[] = [];
const streamed1 = await provider.chat(
  [{ role: "user", content: "Count from 1 to 20, one number per line, nothing else." }],
  undefined,
  (acc) => deltas1.push(acc)
);
const nonStreamed1 = await provider.chat([
  { role: "user", content: "Count from 1 to 20, one number per line, nothing else." },
]);
console.log(`Streamed: ${deltas1.length} deltas, content length ${streamed1.content?.length}`);
console.log(`Non-streamed content length: ${nonStreamed1.content?.length}`);
console.log(`Streamed == non-streamed: ${streamed1.content === nonStreamed1.content}`);
if (streamed1.content !== nonStreamed1.content) {
  console.log("STREAMED:", JSON.stringify(streamed1.content));
  console.log("NONSTREAMED:", JSON.stringify(nonStreamed1.content));
}

// Test 2: tool_calls fragmentation
console.log("\n=== Test 2: tool_calls fragmentation ===");
const tools = [
  {
    type: "function" as const,
    function: {
      name: "get_weather",
      description: "Get current weather for a city",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
];
const deltas2: string[] = [];
const streamed2 = await provider.chat(
  [{ role: "user", content: "What is the weather in Tokyo? Use the tool." }],
  tools,
  (acc) => deltas2.push(acc)
);
const nonStreamed2 = await provider.chat(
  [{ role: "user", content: "What is the weather in Tokyo? Use the tool." }],
  tools
);
console.log(`Streamed: ${deltas2.length} deltas, tool_calls=${streamed2.tool_calls?.length ?? 0}`);
console.log("Streamed tool_calls:", JSON.stringify(streamed2.tool_calls));
console.log("Non-streamed tool_calls:", JSON.stringify(nonStreamed2.tool_calls));
const stc = JSON.stringify(streamed2.tool_calls ?? null);
const nstc = JSON.stringify(nonStreamed2.tool_calls ?? null);
console.log(`Tool calls match: ${stc === nstc}`);
if (stc !== nstc) {
  console.log("MISMATCH — streamed:", stc);
  console.log("MISMATCH — non-streamed:", nstc);
}
