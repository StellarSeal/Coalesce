// Server profile CRUD. Row ↔ camelCase mapping lives here; rest of daemon sees ServerProfile.

import type { Db } from "./index";
import type { ServerProfile } from "@coalesce/shared";

interface ServerRow {
  id: number;
  name: string;
  panel_url: string;
  node_id: number | null;
  uuid: string;
  credentials_ref: string;
}

function toProfile(r: ServerRow): ServerProfile {
  return {
    id: r.id,
    name: r.name,
    panelUrl: r.panel_url,
    nodeId: r.node_id,
    uuid: r.uuid,
    credentialsRef: r.credentials_ref,
  };
}

export function listServers(db: Db): ServerProfile[] {
  return (db.query("SELECT * FROM servers ORDER BY id").all() as ServerRow[]).map(toProfile);
}

export function getServer(db: Db, uuid: string): ServerProfile | null {
  const row = db.query("SELECT * FROM servers WHERE uuid = ?").get(uuid) as ServerRow | null;
  return row ? toProfile(row) : null;
}

export interface UpsertServerInput {
  name: string;
  panelUrl: string;
  nodeId?: number | null;
  uuid: string;
  credentialsRef: string;
}

export function upsertServer(db: Db, input: UpsertServerInput): ServerProfile {
  db.query(
    `INSERT INTO servers (name, panel_url, node_id, uuid, credentials_ref)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(uuid) DO UPDATE SET
       name = excluded.name,
       panel_url = excluded.panel_url,
       node_id = excluded.node_id,
       credentials_ref = excluded.credentials_ref`
  ).run(input.name, input.panelUrl, input.nodeId ?? null, input.uuid, input.credentialsRef);
  return getServer(db, input.uuid)!;
}

export function deleteServer(db: Db, uuid: string): boolean {
  return db.query("DELETE FROM servers WHERE uuid = ?").run(uuid).changes > 0;
}
