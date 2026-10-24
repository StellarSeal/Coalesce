// LLM provider: OpenAI-compatible chat via `openai` SDK (Bun-supported, per .agents/docs/bun-daemon-stack.md §2).
// Works with any vendor exposing an OpenAI-compatible baseURL.

import OpenAI from "openai";

export interface LlmConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export function createProvider(cfg: LlmConfig) {
  const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl });
  let lastUsage: number | undefined;
  const takeUsage = (u?: OpenAI.CompletionUsage | null) => {
    if (u?.prompt_tokens) lastUsage = u.prompt_tokens + (u.completion_tokens ?? 0);
  };
  return {
    /** prompt + completion tokens of the last chat() call, when the vendor reported usage. */
    usage: (): number | undefined => lastUsage,
    async chat(
      messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      tools?: OpenAI.Chat.Completions.ChatCompletionTool[],
      /** Live-text hook: receives the accumulated text so far. Present → the
       * request streams and the assembled message is returned at the end. */
      onDelta?: (text: string) => void,
      /** Abort the provider request (P2): fires when the requesting client is
       * gone — stops SSE iteration + billing. Propagates as an AbortError. */
      signal?: AbortSignal
    ): Promise<OpenAI.Chat.Completions.ChatCompletionMessage> {
      lastUsage = undefined;
      if (!onDelta) {
        const res = await client.chat.completions.create(
          {
            model: cfg.model,
            messages,
            ...(tools?.length ? { tools, tool_choice: "auto" as const } : {}),
          },
          { signal }
        );
        takeUsage(res.usage);
        return res.choices[0].message;
      }
      // Streaming path: accumulate content + tool-call fragments into one message.
      const stream = await client.chat.completions.create(
        {
          model: cfg.model,
          messages,
          ...(tools?.length ? { tools, tool_choice: "auto" as const } : {}),
          stream: true,
        },
        { signal }
      );
      let content = "";
      const toolCalls: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[] = [];
      for await (const chunk of stream) {
        // ponytail: no stream_options.include_usage (some compatible vendors reject it); usage used when sent anyway.
        takeUsage(chunk.usage);
        const delta = chunk.choices?.[0]?.delta as
          | {
              content?: string | null;
              tool_calls?: {
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }[];
            }
          | undefined;
        if (!delta) continue;
        if (delta.content) {
          content += delta.content;
          onDelta(content);
        }
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0;
          toolCalls[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
          if (tc.id) toolCalls[i].id = tc.id;
          if (tc.function?.name) toolCalls[i].function.name += tc.function.name;
          if (tc.function?.arguments) toolCalls[i].function.arguments += tc.function.arguments;
        }
      }
      return {
        role: "assistant",
        content,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      } as OpenAI.Chat.Completions.ChatCompletionMessage;
    },
  };
}

export type Provider = ReturnType<typeof createProvider>;

/** Onboarding probe: lists models against the configured base URL. Works for any OpenAI-compatible endpoint. */
export async function checkProvider(cfg: LlmConfig): Promise<{ ok: boolean; detail: string }> {
  const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl });
  try {
    const res = await client.models.list();
    return { ok: true, detail: `reachable — ${res.data?.length ?? 0} model(s) visible` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}
