// Multi-panel Pterodactyl client resolver for Coalesce MCP.
// Resolves server identifiers via canonical DB rows + Credential Manager refs,
// falling back to COALESCE_PANEL_URL + COALESCE_PTERO_KEY/COALESCE_CRED_REF when running standalone.

import type { ServerProfile } from "@coalesce/shared";
import type { Db } from "../db";
import { listServers, resolveServer } from "../db/queries";
import { PterodactylClient } from "../api/pterodactyl";
import { getSecret } from "../security/secrets";

export interface FallbackPanelConfig {
  panelUrl: string;
  key?: string;
  credRef?: string;
}

export interface ClientResolverOptions {
  secretReader?: (ref: string) => Promise<string | null>;
  clientFactory?: (panelUrl: string, key: string) => PterodactylClient;
}

export interface PanelClientResolver {
  resolveClient(serverIdOrUuid: string): Promise<{ client: PterodactylClient; profile: ServerProfile | null; targetUuid: string }>;
  listAllServers(scopedServerUuid?: string): Promise<unknown>;
  hasFallback: boolean;
}

export function createPanelClientResolver(
  db: Db,
  fallback: FallbackPanelConfig | null = null,
  options: ClientResolverOptions = {}
): PanelClientResolver {
  const secretReader = options.secretReader ?? ((ref) => getSecret(ref));
  const clientFactory = options.clientFactory ?? ((url, key) => new PterodactylClient(url, key));
  const cache = new Map<string, PterodactylClient>();
  let fallbackClient: PterodactylClient | null = null;

  async function getFallbackClient(): Promise<PterodactylClient | null> {
    if (!fallback?.panelUrl) return null;
    if (fallbackClient) return fallbackClient;
    const key = fallback.key || (fallback.credRef ? await secretReader(fallback.credRef) : "");
    if (!key) return null;
    fallbackClient = clientFactory(fallback.panelUrl.replace(/\/+$/, ""), key);
    return fallbackClient;
  }

  async function clientForProfile(profile: ServerProfile): Promise<PterodactylClient> {
    const normalizedUrl = profile.panelUrl.replace(/\/+$/, "");
    const cacheKey = `${normalizedUrl}::${profile.credentialsRef}`;
    const existing = cache.get(cacheKey);
    if (existing) return existing;
    const key = await secretReader(profile.credentialsRef);
    if (!key) {
      throw new Error(`missing credential for server '${profile.name}' (ref: ${profile.credentialsRef})`);
    }
    const created = clientFactory(normalizedUrl, key);
    cache.set(cacheKey, created);
    return created;
  }

  async function resolveClient(serverIdOrUuid: string) {
    const profile = resolveServer(db, serverIdOrUuid);
    if (profile) {
      const client = await clientForProfile(profile);
      return {
        client,
        profile,
        targetUuid: profile.panelIdentifier || profile.uuid,
      };
    }
    const fb = await getFallbackClient();
    if (fb) {
      return { client: fb, profile: null, targetUuid: serverIdOrUuid };
    }
    throw new Error(`unknown server '${serverIdOrUuid}' and no fallback COALESCE_PANEL_URL configured`);
  }

  async function listAllServers(scopedServerUuid?: string): Promise<unknown> {
    const fb = await getFallbackClient();
    if (fb) {
      return fb.listServers();
    }
    const profiles = listServers(db).filter((p) => {
      if (!scopedServerUuid) return true;
      const resolved = resolveServer(db, scopedServerUuid);
      return resolved ? resolved.uuid === p.uuid : p.uuid === scopedServerUuid;
    });
    const out = profiles.map((p) => ({
      object: "server",
      attributes: {
        identifier: p.panelIdentifier || p.uuid,
        uuid: p.panelUuid || p.uuid,
        server_id: p.serverId || p.uuid,
        name: p.name,
        panel_url: p.panelUrl,
        environment: p.environment || "production",
        node: p.nodeId,
      },
    }));
    return { object: "list", data: out };
  }

  return {
    resolveClient,
    listAllServers,
    hasFallback: Boolean(fallback?.panelUrl && (fallback.key || fallback.credRef)),
  };
}
