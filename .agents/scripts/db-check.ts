import { Database } from "bun:sqlite";
const db = new Database(`${process.env.APPDATA}/coalesce/coalesce.db`, { readonly: true });
console.log("access_points:", JSON.stringify(db.query("SELECT count(*) c FROM ptero_access_points").get()));
console.log("servers:", JSON.stringify(db.query("SELECT count(*) c FROM servers").get()));
console.log("settings:", JSON.stringify(db.query("SELECT key FROM app_settings").all()));
db.close();
