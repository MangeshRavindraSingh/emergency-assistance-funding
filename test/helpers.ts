import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { openDatabase, TABLES, type Db } from "../src/db.ts";
import { resetDatabase } from "../src/reset.ts";

/** A temporary folder that is deleted when the current test ends. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "assistance-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A freshly seeded database that is closed and deleted when the current test ends. */
export function freshDatabase(): { db: Db; path: string } {
  const path = join(tempDir(), "assistance.db");
  resetDatabase(path);
  const db = openDatabase(path);
  onTestFinished(() => {
    db.close();
  });
  return { db, path };
}

/** Every row of every table, for comparing state before and after a call. */
export function snapshot(db: Db): Record<string, unknown[]> {
  return Object.fromEntries(TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]));
}

/** Spec 3.2: committed equals the sum of Approved requests, and paid the sum of Paid requests. */
export function expectBalanceInvariant(db: Db): void {
  const actual = db.prepare("SELECT id, committed_cents, paid_cents FROM funds ORDER BY id").all();
  const expected = db
    .prepare(
      `SELECT f.id,
              COALESCE(SUM(r.amount_cents) FILTER (WHERE r.status = 'Approved'), 0) AS committed_cents,
              COALESCE(SUM(r.amount_cents) FILTER (WHERE r.status = 'Paid'), 0)     AS paid_cents
         FROM funds f LEFT JOIN requests r ON r.fund_id = f.id
        GROUP BY f.id ORDER BY f.id`,
    )
    .all();
  expect(actual).toEqual(expected);
}
