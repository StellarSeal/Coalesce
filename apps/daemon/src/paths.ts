import { homedir } from "node:os";
import { join } from "node:path";

export function dataDirectory(): string {
  return process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", "Coalesce")
    : join(process.env.APPDATA ?? ".", "coalesce");
}

export function databasePath(): string {
  return process.env.COALESCE_DB_PATH ?? join(dataDirectory(), "coalesce.db");
}
