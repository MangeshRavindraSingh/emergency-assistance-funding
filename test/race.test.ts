import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";
import { expect, onTestFinished, test } from "vitest";
import { openDatabase } from "../src/db.ts";
import { resolveCaller } from "../src/identity.ts";
import { formatCents } from "../src/money.ts";
import { createRequest } from "../src/service.ts";
import { connectServer, expectBalanceInvariant, snapshot, sourceDir, tempDir } from "./helpers.ts";

const HOLD_MS = 300;
const ROUNDS_AT_ONCE = 4; // Eight server processes.

// The weakened copy has its own schema.sql, so the database must come from the same folder as the server.
const { resetDatabase }: typeof import("../src/reset.ts") = await import(join(sourceDir, "reset.ts"));

/** Approves a request and returns its new status, or the error that refused it. */
async function approve(client: Client, request_id: string) {
  const { isError, content, structuredContent } = await client.callTool({
    name: "approve_request",
    arguments: { request_id },
  });
  if (!isError) {
    const { request } = structuredContent as { request: { status: string } };
    return { request_id, outcome: request.status, details: undefined };
  }
  const text = content[0]?.type === "text" ? content[0].text : "";
  const { error } = JSON.parse(text);
  return { request_id, outcome: error.code as string, details: error.details };
}

async function playRound() {
  const path = join(tempDir(), "assistance.db");
  resetDatabase(path);
  // The third connection: it holds the lock, and reads the result afterwards.
  const db = openDatabase(path);
  onTestFinished(() => {
    db.close();
  });
  const [first, second] = ["race-key-1", "race-key-2"].map(
    (idempotency_key) =>
      createRequest(db, resolveCaller(db, "cb_case"), {
        participant_id: "par_cb_1",
        fund_id: "fund_cb_small",
        purpose: "Rent",
        amount: "400",
        idempotency_key,
      }).request.id,
  ) as [string, string];
  // Connected before the lock is taken, so the wait measures the approvals and not the startup.
  const [managerA, managerB] = await Promise.all([
    connectServer("cb_manager", path),
    connectServer("cb_manager", path),
  ]);
  const before = snapshot(db);

  let returned = 0;
  const count = () => {
    returned += 1;
  };
  db.exec("BEGIN IMMEDIATE");
  const approvals = Promise.all([
    approve(managerA, first).finally(count),
    approve(managerB, second).finally(count),
  ]);
  await sleep(HOLD_MS);
  const returnedBeforeRelease = returned;
  db.exec("ROLLBACK");
  const results = await approvals;

  const committed = db.prepare("SELECT committed_cents FROM funds WHERE id = 'fund_cb_small'").pluck().get() as number;
  return {
    db,
    before,
    results,
    summary: {
      returnedBeforeRelease,
      outcomes: results.map(({ outcome }) => outcome).sort(),
      committed: formatCents(committed),
    },
  };
}

test.each([1, 2, 3, 4, 5])("T08: two managers cannot both reserve the same money (batch %i of 5)", async () => {
  const rounds = await Promise.all(Array.from({ length: ROUNDS_AT_ONCE }, playRound));
  expect(rounds.map(({ summary }) => summary)).toEqual(
    rounds.map(() => ({
      returnedBeforeRelease: 0,
      outcomes: ["Approved", "INSUFFICIENT_FUNDS"],
      committed: "400.00",
    })),
  );

  for (const { db, before, results } of rounds) {
    const refused = results.find(({ outcome }) => outcome === "INSUFFICIENT_FUNDS");
    expect(refused?.details).toEqual({ available: "100.00", requested: "400.00" });
    // The refused request is exactly as it was, and nothing was paid.
    const row = (state: typeof before) =>
      state.requests?.find((request) => (request as { id: string }).id === refused?.request_id);
    const after = snapshot(db);
    expect(row(after)).toEqual(row(before));
    expect(row(after)).toMatchObject({ status: "Pending" });
    expect(after.payments).toEqual([]);
    expectBalanceInvariant(db);
  }
}, 30_000);
