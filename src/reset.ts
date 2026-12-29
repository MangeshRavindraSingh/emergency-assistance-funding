import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { configureConnection, databasePath, type Db } from "./db.ts";

const NONPROFITS = [
  { id: "np_cb", name: "Community Bridge" },
  { id: "np_hr", name: "Harbor Relief" },
];

const STAFF = [
  { id: "cb_case", nonprofit: "np_cb", name: "CB Case Worker", role: "case_worker" },
  { id: "cb_manager", nonprofit: "np_cb", name: "CB Program Manager", role: "program_manager" },
  { id: "cb_finance", nonprofit: "np_cb", name: "CB Finance", role: "finance" },
  { id: "hr_case", nonprofit: "np_hr", name: "HR Case Worker", role: "case_worker" },
  { id: "hr_manager", nonprofit: "np_hr", name: "HR Program Manager", role: "program_manager" },
  { id: "hr_finance", nonprofit: "np_hr", name: "HR Finance", role: "finance" },
];

const PARTICIPANTS = [
  { id: "par_cb_1", nonprofit: "np_cb", name: "CB Participant One" },
  { id: "par_cb_2", nonprofit: "np_cb", name: "CB Participant Two" },
  { id: "par_hr_1", nonprofit: "np_hr", name: "HR Participant One" },
  { id: "par_hr_2", nonprofit: "np_hr", name: "HR Participant Two" },
];

const FUNDS = [
  { id: "fund_cb_general", nonprofit: "np_cb", name: "CB General Fund", allocation: 1_000_000 },
  { id: "fund_cb_small", nonprofit: "np_cb", name: "CB Small Fund", allocation: 50_000 },
  { id: "fund_hr_general", nonprofit: "np_hr", name: "HR General Fund", allocation: 800_000 },
];

function seed(db: Db): void {
  const nonprofit = db.prepare("INSERT INTO nonprofits (id, name) VALUES (:id, :name)");
  const staff = db.prepare("INSERT INTO staff (id, nonprofit_id, name, role) VALUES (:id, :nonprofit, :name, :role)");
  const participant = db.prepare("INSERT INTO participants (id, nonprofit_id, name) VALUES (:id, :nonprofit, :name)");
  const fund = db.prepare(
    "INSERT INTO funds (id, nonprofit_id, name, allocation_cents) VALUES (:id, :nonprofit, :name, :allocation)",
  );
  for (const row of NONPROFITS) nonprofit.run(row);
  for (const row of STAFF) staff.run(row);
  for (const row of PARTICIPANTS) participant.run(row);
  for (const row of FUNDS) fund.run(row);
}

/** Deletes the database at `path` and replaces it with a freshly seeded one. */
export function resetDatabase(path: string): void {
  const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
  mkdirSync(dirname(path), { recursive: true });
  // The -wal and -shm files belong to the old database, so they go with it.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });

  const db = new Database(path);
  try {
    configureConnection(db);
    db.transaction(() => {
      db.exec(schema);
      seed(db);
    }).immediate();
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const path = resolve(databasePath());
  console.error(`WARNING: deleting all data in ${path}. Stop any running servers first.`);
  resetDatabase(path);
  console.error("Database reset to seed data.");
}
