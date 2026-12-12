#!/usr/bin/env bun
// Register the Coalesce MCP server with external harnesses:
// Usage: bun run src/mcp/register.ts [claude|codex|opencode|crush|goose|all] [--project]

import {
  buildMcpRegistrationEnv,
  MCP_PROVIDERS,
  registerMcpProvider,
  type McpProvider,
} from "./register-lib";

const argv = process.argv.slice(2);
const project = argv.includes("--project");
const target = (argv.find((a) => !a.startsWith("--")) ?? "all").toLowerCase();

if (target !== "all" && !MCP_PROVIDERS.includes(target as McpProvider)) {
  throw new Error(`unknown provider: ${target} (${MCP_PROVIDERS.join(" | ")} | all)`);
}

const env = buildMcpRegistrationEnv({
  panelUrl: process.env.COALESCE_PANEL_URL,
  credRef: process.env.COALESCE_CRED_REF,
  allowDestructive: process.env.COALESCE_MCP_ALLOW_DESTRUCTIVE === "1",
  rawKeyCheck: process.env.COALESCE_PTERO_KEY,
});

const providers: McpProvider[] = target === "all" ? MCP_PROVIDERS : [target as McpProvider];
const written = providers.map((p) => `${p} → ${registerMcpProvider(p, { env, project })}`);
console.log(written.join("\n"));
