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
  return {
    async chat(
      messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
      tools?: OpenAI.Chat.Completions.ChatCompletionTool[]
    ): Promise<OpenAI.Chat.Completions.ChatCompletionMessage> {
      const res = await client.chat.completions.create({
        model: cfg.model,
        messages,
        ...(tools?.length ? { tools, tool_choice: "auto" as const } : {}),
      });
      return res.choices[0].message;
    },
  };
}

export type Provider = ReturnType<typeof createProvider>;
