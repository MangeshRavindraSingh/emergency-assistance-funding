import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { DatabaseNotReadyError, openDatabase, type Db } from "../src/db.ts";
import { expectBalanceInvariant, freshDatabase, snapshot, tempDir } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

function runResetCommand(path: string) {
  return promisify(execFile)("npm", ["run", "db:reset"], {
    cwd: projectRoot,
    env: { ...process.env, ASSISTANCE_DB_PATH: path },
  });
}

function read<T>(path: string, use: (db: Db) => T): T {
  const db = openDatabase(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const insertRequest = `
  INSERT INTO requests (id, nonprofit_id, participant_id, fund_id, amount_cents, purpose, status,
                        idempotency_key, created_by, created_at)
  VALUES (:id, :np, :participant, :fund, 30000, 'Rent', 'Paid', :key, :staff, '2026-01-01T00:00:00.000Z')`;
const validRequest = {
  id: "req_1", np: "np_cb", participant: "par_cb_1", fund: "fund_cb_general", key: "key-00001", staff: "cb_case",
};
const insertPayment = `
  INSERT INTO payments (id, nonprofit_id, request_id, amount_cents, recorded_by, recorded_at)
  VALUES (:id, 'np_cb', 'req_1', :amount, :staff, '2026-01-01T00:00:00.000Z')`;

/** Changes several tables, then leaves the -wal file behind as a crashed server would. Returns the changed state. */
function changeDataAndCrash(path: string) {
  const db = openDatabase(path);
  db.prepare(insertRequest).run(validRequest);
  db.prepare(insertPayment).run({ id: "pay_1", amount: 30000, staff: "cb_finance" });
  db.prepare("UPDATE funds SET paid_cents = 30000 WHERE id = 'fund_cb_general'").run();
  db.prepare("UPDATE participants SET name = 'Changed' WHERE id = 'par_cb_1'").run();
  db.prepare("DELETE FROM participants WHERE id = 'par_hr_2'").run();
  const changed = snapshot(db);
  const wal = readFileSync(`${path}-wal`);
  db.close();
  expect(wal.length).toBeGreaterThan(0);
  writeFileSync(`${path}-wal`, wal);
  return changed;
}

describe("npm run db:reset", () => {
  test("T21: gives the same seed state every time, whatever changed before", async () => {
    const path = join(tempDir(), "new-folder", "assistance.db");

    const { stdout, stderr } = await runResetCommand(path);
    expect(stderr).toContain("WARNING");
    expect(stdout).not.toContain("WARNING");
    const seed = read(path, snapshot);

    for (let run = 1; run <= 2; run++) {
      expect(changeDataAndCrash(path)).not.toEqual(seed);
      // Not reopened before the reset, because opening would clear the leftover -wal file.
      expect(existsSync(`${path}-wal`)).toBe(true);
      await runResetCommand(path);
      expect(read(path, snapshot)).toEqual(seed);
      read(path, expectBalanceInvariant);
    }
  }, 60_000);

  test("loads the seed data from spec section 7", () => {
    const { db } = freshDatabase();
    expect(db.prepare("SELECT id, name FROM nonprofits ORDER BY id").raw().all()).toEqual([
      ["np_cb", "Community Bridge"],
      ["np_hr", "Harbor Relief"],
    ]);
    expect(db.prepare("SELECT id, nonprofit_id, role FROM staff ORDER BY id").raw().all()).toEqual([
      ["cb_case", "np_cb", "case_worker"],
      ["cb_finance", "np_cb", "finance"],
      ["cb_manager", "np_cb", "program_manager"],
      ["hr_case", "np_hr", "case_worker"],
      ["hr_finance", "np_hr", "finance"],
      ["hr_manager", "np_hr", "program_manager"],
    ]);
    expect(db.prepare("SELECT id, nonprofit_id FROM participants ORDER BY id").raw().all()).toEqual([
      ["par_cb_1", "np_cb"],
      ["par_cb_2", "np_cb"],
      ["par_hr_1", "np_hr"],
      ["par_hr_2", "np_hr"],
    ]);
    expect(
      db.prepare("SELECT id, nonprofit_id, allocation_cents, committed_cents, paid_cents FROM funds ORDER BY id").raw().all(),
    ).toEqual([
      ["fund_cb_general", "np_cb", 1_000_000, 0, 0],
      ["fund_cb_small", "np_cb", 50_000, 0, 0],
      ["fund_hr_general", "np_hr", 800_000, 0, 0],
    ]);
    expect(snapshot(db)).toMatchObject({ requests: [], payments: [] });
    expectBalanceInvariant(db);
  });
});

describe("openDatabase", () => {
  test("refuses a missing database and creates no file or folder", () => {
    const dir = tempDir();
    expect(() => openDatabase(join(dir, "missing.db"))).toThrow(DatabaseNotReadyError);
    expect(() => openDatabase(join(dir, "missing-folder", "missing.db"))).toThrow(DatabaseNotReadyError);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("refuses a file without tables and leaves it unchanged", () => {
    const path = join(tempDir(), "empty.db");
    writeFileSync(path, "");
    expect(() => openDatabase(path)).toThrow(DatabaseNotReadyError);
    expect(readFileSync(path).length).toBe(0);
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  test("applies the three connection settings", () => {
    const { db } = freshDatabase();
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
  });
});

describe("schema", () => {
  test("refuses overspending, duplicates and records that cross nonprofits", () => {
    const { db } = freshDatabase();
    const request = db.prepare(insertRequest);
    const payment = db.prepare(insertPayment);
    const spend = db.prepare("UPDATE funds SET committed_cents = ? WHERE id = 'fund_cb_small'");

    expect(() => spend.run(50_001)).toThrow(/CHECK/);
    expect(() => request.run({ ...validRequest, participant: "par_hr_1" })).toThrow(/FOREIGN KEY/);
    expect(() => request.run({ ...validRequest, fund: "fund_hr_general" })).toThrow(/FOREIGN KEY/);
    expect(() => request.run({ ...validRequest, staff: "hr_case" })).toThrow(/FOREIGN KEY/);

    request.run(validRequest);
    expect(() => request.run({ ...validRequest, id: "req_2" })).toThrow(/UNIQUE/);
    expect(() => payment.run({ id: "pay_1", amount: 29_999, staff: "cb_finance" })).toThrow(/FOREIGN KEY/);
    expect(() => payment.run({ id: "pay_1", amount: 30_000, staff: "hr_finance" })).toThrow(/FOREIGN KEY/);
    payment.run({ id: "pay_1", amount: 30_000, staff: "cb_finance" });
    expect(() => payment.run({ id: "pay_2", amount: 30_000, staff: "cb_finance" })).toThrow(/UNIQUE/);

    // The helper must notice a Paid request that is missing from the fund's paid total.
    expect(() => expectBalanceInvariant(db)).toThrow();
    db.prepare("UPDATE funds SET paid_cents = 30000 WHERE id = 'fund_cb_general'").run();
    expectBalanceInvariant(db);
  });
});
