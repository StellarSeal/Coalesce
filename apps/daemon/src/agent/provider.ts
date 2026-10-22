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
