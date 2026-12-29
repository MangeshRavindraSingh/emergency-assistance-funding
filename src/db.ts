import { existsSync } from "node:fs";
import Database from "better-sqlite3";

export type Db = Database.Database;

export const TABLES = ["nonprofits", "staff", "participants", "funds", "requests", "payments"] as const;

const BUSY_TIMEOUT_MS = 5000;

/** The database file is missing or has no schema. The server turns this into exit code 3. */
export class DatabaseNotReadyError extends Error {
  constructor(reason: string) {
    super(`${reason} Run "npm run db:reset" to create the database.`);
    this.name = "DatabaseNotReadyError";
  }
}

export function databasePath(): string {
  // "||" and not "??": SQLite treats an empty path as a throwaway temporary database.
  return process.env.ASSISTANCE_DB_PATH || "./data/assistance.db";
}

/** Every connection needs these. SQLite leaves foreign keys off by default. */
export function configureConnection(db: Db): void {
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
}

/** Opens an existing, initialized database. Never creates a file or a schema. */
export function openDatabase(path: string): Db {
  if (!existsSync(path)) {
    throw new DatabaseNotReadyError(`Database not found at ${path}.`);
  }
  const db = new Database(path, { fileMustExist: true });
  try {
    // Checked before configuring, because switching to WAL writes to the file.
    const found = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all());
    const missing = TABLES.filter((table) => !found.has(table));
    if (missing.length > 0) {
      throw new DatabaseNotReadyError(`Database at ${path} is missing tables: ${missing.join(", ")}.`);
    }
    configureConnection(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
