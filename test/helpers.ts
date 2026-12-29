import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, onTestFinished } from "vitest";
import { openDatabase, TABLES, type Db } from "../src/db.ts";
import { resetDatabase } from "../src/reset.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * The folder holding the server under test. Only tests read TEST_SOURCE_DIR.
 * It lets T08 run on a deliberately weakened copy without changing the real code.
 */
export const sourceDir = resolve(projectRoot, process.env.TEST_SOURCE_DIR || "src");

// Starts the server given as arguments and appends its raw stdout to a file before passing it on.
const RECORD_STDOUT = `
  const [file, ...args] = process.argv.slice(1);
  const server = require("node:child_process").spawn(process.execPath, args, { stdio: ["inherit", "pipe", "inherit"] });
  server.stdout.on("data", (chunk) => {
    require("node:fs").appendFileSync(file, chunk);
    process.stdout.write(chunk);
  });
  server.on("close", (code) => (process.exitCode = code ?? 1));
`;

/**
 * Starts a server process for `staffId` and connects a real MCP client to it, until the current test ends.
 * `stdoutFile` receives everything the server prints, because the client silently skips lines that are not JSON.
 */
export async function connectServer(staffId: string, databasePath: string, stdoutFile?: string): Promise<Client> {
  const server = ["--import", "tsx", join(sourceDir, "server.ts")];
  const client = new Client({ name: "test", version: "1.0.0" });
  onTestFinished(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: stdoutFile === undefined ? server : ["-e", RECORD_STDOUT, "--", stdoutFile, ...server],
      cwd: projectRoot,
      env: { ASSISTANCE_STAFF_ID: staffId, ASSISTANCE_DB_PATH: databasePath },
      stderr: "ignore",
    }),
  );
  return client;
}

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
