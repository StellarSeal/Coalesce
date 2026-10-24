// Headless panel onboarding — mirrors OnboardingWizard.handleConnect exactly.
// Creds via env (PANEL_URL, PTLC_KEY, PTLA_KEY): never hardcoded, never logged.
// Usage: bun .agents/scripts/panel-connect.ts  (from repo root, env set)
import { join } from "node:path";
import { initDb } from "../../apps/daemon/src/db";
import { storeSecret, getSecret } from "../../apps/daemon/src/security/secrets";
import { fetchPanelServers } from "../../apps/daemon/src/api/pterodactyl";
import { upsertServer, addAccessPoint, listAccessPoints, listServers } from "../../apps/daemon/src/db/queries";

const panelUrl = (process.env.PANEL_URL ?? "").replace(/\/+$/, "");
const clientKey = process.env.PTLC_KEY ?? "";
const appKey = process.env.PTLA_KEY ?? "";
if (!/^https?:\/\//.test(panelUrl) || !clientKey) {
  throw new Error("PANEL_URL (http(s)) + PTLC_KEY env required");
}

const slug = new URL(panelUrl).hostname.replace(/[^a-z0-9.-]/gi, "") || "panel";
const clientKeyRef = `ptero/${slug}/client`;
const appKeyRef = appKey ? `ptero/${slug}/app` : null;

// Same store the daemon owns — no COALESCE_DB_PATH override, default appdata path.
const db = initDb(join(process.env.APPDATA ?? ".", "coalesce", "coalesce.db"));

// 1. Verify keys live against the panel BEFORE storing anything.
const r = await fetchPanelServers(panelUrl, clientKey, appKey || undefined);
console.log(`panel: ${panelUrl} — ${r.servers.length} server(s), appKeyUsed=${r.appKeyUsed}`);
if (r.clientKeyError) console.log(`  client list: ${r.clientKeyError}`);
if (r.appKeyError) console.log(`  app list: ${r.appKeyError}`);
for (const s of r.servers) console.log(`  - ${s.name} (${s.uuid}) node=${s.nodeId}`);

// 2. Store creds (JWT+DPAPI) under the same refs the GUI writes.
await storeSecret(clientKeyRef, clientKey);
if (appKeyRef) await storeSecret(appKeyRef, appKey);
if ((await getSecret(clientKeyRef)) !== clientKey) throw new Error("client key roundtrip failed");
console.log(`creds stored: ${clientKeyRef}${appKeyRef ? `, ${appKeyRef}` : ""}`);

// 3. Import servers (upsert by uuid) + access point (skip if panelUrl already present).
for (const s of r.servers) {
  upsertServer(db, { name: s.name, panelUrl, uuid: s.uuid, credentialsRef: clientKeyRef, nodeId: s.nodeId });
}
if (!listAccessPoints(db).some((a) => a.panelUrl === panelUrl)) {
  addAccessPoint(db, { name: slug, panelUrl, clientKeyRef, appKeyRef });
}
console.log(`db: ${listServers(db).length} server(s), ${listAccessPoints(db).length} access point(s)`);
db.close();
