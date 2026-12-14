// Approval bridge for MCP writes made during a CLI turn.
//
// The MCP server is a separate process, so it cannot raise the daemon's
// in-memory interactive prompt. Instead the daemon issues a per-turn token
// scoped to one run + one server, the MCP process presents it, and the daemon
// raises the same approval prompt the native loop uses and returns the answer.
//
// The token is not the IPC bearer token: it opens exactly one door (ask for
// approval of a destructive tool on this server, while this turn runs), it dies
// when the turn ends, and a plan-mode turn can never be approved.

import type { PermissionMode } from "@coalesce/shared";
import type { Db } from "../db";
import { getServer } from "../db/queries";
import { isDestructiveMcpTool } from "../capabilities/registry";
import { autoApproveForRun, requestInteractiveApproval, denyPendingForRun } from "./approval";

interface TurnGrant {
  serverUuid: string;
  serverId?: string;
  sessionId?: string;
  runId: string;
  planMode: boolean;
  permissionMode?: PermissionMode;
}

const grants = new Map<string, TurnGrant>();

/** Issue a token for one CLI turn. Revoke it in a finally. */
export function issueTurnToken(grant: TurnGrant): string {
  const token = crypto.randomUUID() + crypto.randomUUID();
  grants.set(token, grant);
  return token;
}

/** End the turn: the token stops working and any approval still waiting is denied. */
export function revokeTurnToken(token: string): void {
  const g = grants.get(token);
  grants.delete(token);
  if (g) denyPendingForRun(g.runId);
}

/** The panel may be addressed by short id or full uuid; the profile stores one of them. */
const sameServer = (profileUuid: string, given: string): boolean =>
  given === profileUuid || given.startsWith(profileUuid + "-") || profileUuid.startsWith(given + "-");

export interface McpApprovalResult {
  status: number;
  body: { approved: boolean; reason?: string };
}

/** Handle POST /mcp/approve. Never throws: any doubt answers "not approved". */
export async function handleMcpApproval(db: Db, input: unknown, timeoutMs = 60_000): Promise<McpApprovalResult> {
  const no = (status: number, reason: string): McpApprovalResult => ({ status, body: { approved: false, reason } });
  if (!input || typeof input !== "object") return no(400, "json body required");
  const { token, tool, args } = input as { token?: unknown; tool?: unknown; args?: unknown };
  if (typeof token !== "string" || typeof tool !== "string" || !args || typeof args !== "object" || Array.isArray(args)) {
    return no(400, "token, tool and args required");
  }
  const grant = grants.get(token);
  if (!grant) return no(401, "unknown or expired turn token");
  if (grant.planMode) return no(403, "plan mode is on");
  if (!isDestructiveMcpTool(tool)) return no(400, `${tool} is not a destructive MCP tool`);
  const profile = getServer(db, grant.serverUuid);
  if (!profile) return no(404, "server no longer exists");
  const target = (args as Record<string, unknown>).uuid;
  if (typeof target !== "string" || !sameServer(profile.uuid, target)) {
    return no(403, "call targets a different server than this turn is bound to");
  }
  if (grant.permissionMode === "autonomous") {
    const approved = autoApproveForRun(db, {
      serverUuid: grant.serverUuid,
      serverId: grant.serverId,
      sessionId: grant.sessionId,
      runId: grant.runId,
      tool,
      args: args as Record<string, unknown>,
    });
    if (approved) return { status: 200, body: { approved: true } };
    // High-risk capabilities declined by autoApproveForRun fall through to 1-click interactive approval.
  }
  const approved = await requestInteractiveApproval(
    grant.serverUuid,
    grant.runId,
    tool,
    args as Record<string, unknown>,
    timeoutMs,
    { db, sessionId: grant.sessionId, serverId: grant.serverId }
  );
  return { status: 200, body: { approved } };
}
