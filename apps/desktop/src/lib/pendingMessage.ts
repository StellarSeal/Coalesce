import type { ChatMessage } from "@coalesce/shared";

/**
 * The operator's message is appended optimistically before the turn starts, but
 * a refetch or session switch rebuilds the transcript from durable rows. Keep
 * the pending text visible until a server-persisted row carries it.
 *
 * Returns the text to render, or null when the transcript already shows it.
 */
export function pendingOperatorText(
  pending: string | null,
  messages: Pick<ChatMessage, "role" | "content">[]
): string | null {
  if (!pending) return null;
  const text = pending.trim();
  if (!text) return null;
  const shown = messages.some((m) => m.role === "user" && m.content.trim() === text);
  return shown ? null : pending;
}