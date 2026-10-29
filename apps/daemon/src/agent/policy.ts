// Shared operational-target policy — one wording across native task, native chat,
// and external CLI prompt assembly. Prompt guidance only: it cannot isolate
// external CLI host capabilities (execution boundary is a separate increment).

import { renderCatalog } from "./mcp-catalog";

export const TARGET_POLICY = [
  'Target policy: any reference to "server", "my server", "máy chủ", "server của tôi", or operational details (files, logs, processes, ports, resources, configuration, restart requests) refers exclusively to the currently selected Pterodactyl-managed server identified below.',
  "Never interpret Coalesce, its desktop client, daemon, host machine, panel host, or node as the operational target.",
  "If the target is missing or ambiguous, ask for clarification before taking action; never fall back to the host machine.",
  "Coalesce per-server docs, cache, and memory are your operating record for this server: read them before acting, update them after. They describe the bound server; they are never a substitute for it.",
].join("\n");

/** Bound-target identity line. UUID is trusted context injected by Coalesce, never model output. */
export const targetLine = (uuid: string): string => `Bound server (Pterodactyl UUID): ${uuid}`;

/** CLI prompt prefix: policy + bound target + workspace setup, labelled Coalesce guidance. */
export function buildCliContextPrefix(
  uuid: string,
  setup: { description?: string; context?: string; conventions?: string; instructions?: string }
): string {
  return [
    TARGET_POLICY,
    targetLine(uuid),
    "The policy and bound server above are supplied by Coalesce as guidance for this task.",
    "Coalesce tools and resources available to you are listed in the operator message. Prefer them over guessing, and never substitute host-machine operations for server operations.",
    setup.description && `Server: ${setup.description}`,
    setup.context && `Known context: ${setup.context}`,
    setup.conventions && `Conventions: ${setup.conventions}`,
    setup.instructions && `Operator custom instructions:\n${setup.instructions}`,
    renderCatalog(),
  ]
    .filter(Boolean)
    .join("\n");
}
