// One-off: drop full-uuid server rows imported before the short-identifier fix
// (LuckyVN client API resolves short ids only). Re-import via panel-connect.ts.
import { Database } from "bun:sqlite";
const db = new Database(`${process.env.APPDATA}/coalesce/coalesce.db`);
db.exec("PRAGMA foreign_keys = ON;");
db.exec("DELETE FROM servers WHERE length(uuid) > 8");
console.log("servers left:", JSON.stringify(db.query("SELECT count(*) c FROM servers").get()));
db.close();
