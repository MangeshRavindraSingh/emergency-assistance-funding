import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resetDatabase } from "./reset.ts";
import type { AssistanceRequest, Balances, RequestAndFund } from "./service.ts";

// The whole workflow through real MCP clients, on a temporary database.
// Each staff member gets a server process of their own. The JSON lines on stderr are the servers' logs.

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "assistance-demo-"));
const databasePath = join(folder, "assistance.db");
const clients: Client[] = [];

async function connect(staffId: string): Promise<Client> {
  const client = new Client({ name: "demo", version: "1.0.0" });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/server.ts"],
      cwd: projectRoot,
      env: { ASSISTANCE_STAFF_ID: staffId, ASSISTANCE_DB_PATH: databasePath },
    }),
  );
  return client;
}

async function call<Output>(client: Client, name: string, args: Record<string, unknown>): Promise<Output> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
  return result.structuredContent as Output;
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function show(step: string, balances: Balances): void {
  const [available, committed, paid] = [balances.available, balances.committed, balances.paid].map((amount) =>
    dollars.format(amount as `${number}`),
  );
  console.log(`${step}\n   Available ${available}, committed ${committed}, paid ${paid}`);
}

try {
  resetDatabase(databasePath);
  const caseWorker = await connect("cb_case");
  const manager = await connect("cb_manager");
  const finance = await connect("cb_finance");

  const { tools } = await caseWorker.listTools();
  console.log(`Found ${tools.length} tools: ${tools.map(({ name }) => name).join(", ")}\n`);

  const summary = () =>
    call<{ totals: Balances }>(caseWorker, "get_funding_summary", { fund_id: "fund_cb_general" });

  const { request } = await call<{ request: AssistanceRequest }>(caseWorker, "create_request", {
    participant_id: "par_cb_1",
    fund_id: "fund_cb_general",
    purpose: "Emergency rent assistance",
    amount: "300",
    idempotency_key: "demo-request-1",
  });
  show(`1. cb_case requested ${dollars.format(300)}: ${request.status}`, (await summary()).totals);

  const input = { request_id: request.id };
  const approved = await call<RequestAndFund>(manager, "approve_request", input);
  show(`2. cb_manager approved it: ${approved.request.status}`, approved.fund);

  const paid = await call<RequestAndFund>(finance, "record_payment", input);
  show(`3. cb_finance recorded the payment: ${paid.request.status}`, paid.fund);

  show("\nFinal summary of fund_cb_general", (await summary()).totals);
} finally {
  await Promise.all(clients.map((client) => client.close()));
  rmSync(folder, { recursive: true, force: true });
}
