// Live client-key probe: per-server ops against the real panel (list route 404s on
// LuckyVN, but per-server routes must work — every agent tool depends on them).
// Usage: bun .agents/scripts/panel-probe.ts [uuid]
import { PterodactylClient } from "../../apps/daemon/src/api/pterodactyl";
import { getSecret } from "../../apps/daemon/src/security/secrets";

const uuid = process.argv[2] ?? "4ebe1ae4"; // LUCKYSMP short identifier (this panel resolves short only)
const panelUrl = "http://115.146.123.238";
const key = await getSecret("ptero/115.146.123.238/client");
const c = new PterodactylClient(panelUrl, key);

const s = (await c.getServer(uuid)) as { attributes?: { name?: string; node?: string; status?: string } };
console.log(`getServer: ${s.attributes?.name} node=${s.attributes?.node} status=${s.attributes?.status}`);

const res = (await c.getResources(uuid)) as { attributes?: { current_state?: string; resources?: Record<string, number> } };
console.log(`resources: state=${res.attributes?.current_state} ${JSON.stringify(res.attributes?.resources)}`);

const files = (await c.listFiles(uuid, "/")) as { data?: { attributes?: { name: string; is_file: boolean; size?: number } }[] };
console.log(`listFiles /: ${files.data?.length ?? 0} entries — ${(files.data ?? []).slice(0, 8).map((f) => f.attributes?.name + (f.attributes?.is_file ? "" : "/")).join(", ")}`);

const log = await c.readFile(uuid, "logs/latest.log");
const lines = log.split(/\r?\n/);
console.log(`readFile logs/latest.log: ${lines.length} lines`);
console.log("first line:", JSON.stringify(lines[0]));
console.log("last line:", JSON.stringify(lines[lines.length - 1]));
