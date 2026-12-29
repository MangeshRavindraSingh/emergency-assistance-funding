import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJSONRPCMessage, type Client } from "@modelcontextprotocol/client";
import { expect, test } from "vitest";
import { connectServer, expectBalanceInvariant, freshDatabase, tempDir } from "./helpers.ts";

const TOOLS = [
  "approve_request",
  "create_request",
  "get_funding_summary",
  "get_request",
  "list_funds",
  "list_participants",
  "list_requests",
  "record_payment",
  "reject_request",
];

test("T19: discover, create, approve, pay and read the summary, with one process per identity", async () => {
  const { db, path } = freshDatabase();
  const logs = tempDir();
  const servers: { client: Client; stdoutFile: string }[] = [];

  async function connect(staffId: string): Promise<Client> {
    const stdoutFile = join(logs, `${servers.length}-${staffId}.log`);
    const client = await connectServer(staffId, path, stdoutFile);
    servers.push({ client, stdoutFile });
    return client;
  }
  async function call(client: Client, name: string, args: Record<string, unknown>) {
    const { isError, content, structuredContent } = await client.callTool({ name, arguments: args });
    expect(isError ?? false, JSON.stringify(content)).toBe(false);
    return structuredContent;
  }

  const caseWorker = await connect("cb_case");
  const manager = await connect("cb_manager");
  const finance = await connect("cb_finance");

  for (const client of [caseWorker, manager, finance]) {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(TOOLS);
    for (const { inputSchema, outputSchema } of tools) {
      expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(outputSchema).toMatchObject({ type: "object", properties: expect.any(Object) });
    }
  }

  const created = await call(caseWorker, "create_request", {
    participant_id: "par_cb_1",
    fund_id: "fund_cb_general",
    purpose: "Rent",
    amount: "300",
    idempotency_key: "e2e-request-1",
  });
  expect(created).toMatchObject({ request: { status: "Pending", amount: "300.00" }, replayed: false });
  const input = { request_id: (created as { request: { id: string } }).request.id };

  expect(await call(manager, "approve_request", input)).toMatchObject({
    request: { status: "Approved", decided_by: "cb_manager" },
    fund: { available: "9700.00", committed: "300.00", paid: "0.00" },
  });
  expect(await call(finance, "record_payment", input)).toMatchObject({
    request: { status: "Paid", payment: { recorded_by: "cb_finance" } },
    fund: { available: "9700.00", committed: "0.00", paid: "300.00" },
  });

  // Every server stops and a new one reads the summary, so the balances must come from the file (R15).
  await Promise.all(servers.map(({ client }) => client.close()));
  const restarted = await connect("cb_case");
  const balances = { allocation: "10000.00", available: "9700.00", committed: "0.00", paid: "300.00" };
  expect(await call(restarted, "get_funding_summary", { fund_id: "fund_cb_general" })).toEqual({
    currency: "USD",
    funds: [{ id: "fund_cb_general", name: "CB General Fund", currency: "USD", ...balances }],
    totals: balances,
  });
  await restarted.close();

  expect(db.prepare("SELECT request_id, amount_cents FROM payments").all()).toEqual([
    { request_id: input.request_id, amount_cents: 30_000 },
  ]);
  expectBalanceInvariant(db);

  expect(servers).toHaveLength(4);
  for (const { stdoutFile } of servers) {
    const lines = readFileSync(stdoutFile, "utf8").split("\n");
    expect(lines.pop()).toBe(""); // The last line is complete.
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(() => parseJSONRPCMessage(JSON.parse(line)), `stdout line: ${line}`).not.toThrow();
    }
  }
}, 20_000);
