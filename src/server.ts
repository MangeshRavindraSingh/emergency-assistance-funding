import {
  McpServer,
  type CallToolResult,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
  type ToolCallback,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { databasePath, DatabaseNotReadyError, openDatabase, type Db } from "./db.ts";
import { AppError } from "./errors.ts";
import { IdentityError, resolveCaller, type Caller } from "./identity.ts";
import { logCall, logError } from "./log.ts";
import { AMOUNT_PATTERN } from "./money.ts";
import {
  approveRequest,
  createRequest,
  getFundingSummary,
  getRequest,
  listFunds,
  listParticipants,
  listRequests,
  recordPayment,
  rejectRequest,
} from "./service.ts";

// Schemas from spec 5.1

const Id = z.string().min(1).max(100);
const Money = z.string().regex(/^\d+\.\d{2}$/);
const AmountInput = z.string().regex(AMOUNT_PATTERN);
const Status = z.enum(["Pending", "Approved", "Rejected", "Paid"]);

const Participant = z.object({ id: Id, name: z.string() }).strict();
const Balances = { allocation: Money, committed: Money, paid: Money, available: Money };
const Fund = z.object({ id: Id, name: z.string(), currency: z.literal("USD"), ...Balances }).strict();
const Request = z
  .object({
    id: Id,
    participant_id: Id,
    fund_id: Id,
    purpose: z.string(),
    amount: Money,
    currency: z.literal("USD"),
    status: Status,
    created_by: Id,
    created_at: z.string(),
    decided_by: Id.nullable(),
    decided_at: z.string().nullable(),
    payment: z.object({ id: Id, recorded_by: Id, recorded_at: z.string() }).strict().nullable(),
  })
  .strict();

const RequestIdInput = z.object({ request_id: Id }).strict();
const RequestAndFund = z.object({ request: Request, fund: Fund }).strict();

// Client hints from spec 5. They describe the tools. The service enforces the rules.

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const CREATE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const FINAL_WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/** Runs one tool call. Nothing thrown here may reach the SDK, which would send its text to the client. */
function callTool(tool: string, caller: Caller, run: () => Record<string, unknown>): CallToolResult {
  const started = performance.now();
  let code = "OK";
  try {
    const output = run();
    return { structuredContent: output, content: [{ type: "text", text: JSON.stringify(output) }] };
  } catch (thrown) {
    let error: { code: string; message: string; details?: Record<string, string> | undefined };
    if (thrown instanceof AppError) {
      error = { code: thrown.code, message: thrown.message, details: thrown.details };
    } else {
      logError(thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown));
      error = { code: "INTERNAL_ERROR", message: "Something went wrong on the server. Nothing was changed." };
    }
    code = error.code;
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] };
  } finally {
    logCall(tool, caller.staffId, code, performance.now() - started);
  }
}

function createServer(db: Db, caller: Caller): McpServer {
  const server = new McpServer({ name: "emergency-assistance-mcp", version: "1.0.0" });

  function register<Input extends StandardSchemaWithJSON, Output extends z.ZodObject>(
    name: string,
    description: string,
    annotations: ToolAnnotations,
    inputSchema: Input,
    outputSchema: Output,
    operation: (db: Db, caller: Caller, input: StandardSchemaWithJSON.InferOutput<Input>) => z.output<Output>,
  ): void {
    const handler = (input: StandardSchemaWithJSON.InferOutput<Input>) =>
      callTool(name, caller, () => operation(db, caller, input));
    // The cast is needed because TypeScript cannot resolve ToolCallback while Input is generic.
    server.registerTool(name, { description, annotations, inputSchema, outputSchema }, handler as ToolCallback<Input>);
  }

  register(
    "list_participants",
    "List participants in your nonprofit, optionally filtered by name.",
    READ,
    z.object({ query: z.string().min(1).max(100).optional() }).strict(),
    z.object({ participants: z.array(Participant) }).strict(),
    listParticipants,
  );
  register(
    "list_funds",
    "List your nonprofit's funds and current balances.",
    READ,
    z.object({}).strict(),
    z.object({ funds: z.array(Fund) }).strict(),
    listFunds,
  );
  register(
    "get_request",
    "Get one assistance request by ID.",
    READ,
    RequestIdInput,
    z.object({ request: Request }).strict(),
    getRequest,
  );
  register(
    "list_requests",
    "List assistance requests, newest first, optionally by status.",
    READ,
    z
      .object({
        status: Status.optional(),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      })
      .strict(),
    z.object({ requests: z.array(Request), total: z.number().int() }).strict(),
    listRequests,
  );
  register(
    "get_funding_summary",
    "Get allocation, committed, paid and available totals for one fund or all funds.",
    READ,
    z.object({ fund_id: Id.optional() }).strict(),
    z.object({ currency: z.literal("USD"), funds: z.array(Fund), totals: z.object(Balances).strict() }).strict(),
    getFundingSummary,
  );
  register(
    "create_request",
    "Submit a Pending assistance request. Does not reserve money. Reuse the same idempotency_key when retrying.",
    CREATE,
    z
      .object({
        participant_id: Id,
        fund_id: Id,
        purpose: z.string().max(2000),
        amount: AmountInput,
        idempotency_key: z.string().min(8).max(100),
      })
      .strict(),
    z.object({ request: Request, replayed: z.boolean() }).strict(),
    createRequest,
  );
  register(
    "approve_request",
    "Approve a Pending request and reserve its full amount. Cannot be undone.",
    FINAL_WRITE,
    RequestIdInput,
    RequestAndFund,
    approveRequest,
  );
  register(
    "reject_request",
    "Reject a Pending request. Cannot be undone.",
    FINAL_WRITE,
    RequestIdInput,
    RequestAndFund,
    rejectRequest,
  );
  register(
    "record_payment",
    "Record the one simulated full payment for an Approved request. Cannot be undone.",
    FINAL_WRITE,
    RequestIdInput,
    RequestAndFund,
    recordPayment,
  );
  return server;
}

function start(): void {
  // Checked before the database, so a missing ID is always reported as a missing ID.
  const staffId = process.env.ASSISTANCE_STAFF_ID;
  if (!staffId) throw new IdentityError("ASSISTANCE_STAFF_ID is not set.");

  const db = openDatabase(databasePath());
  process.on("exit", () => db.close());
  const caller = resolveCaller(db, staffId);
  serveStdio(() => createServer(db, caller), {
    // Only the type of error: the message can contain what the client sent.
    onerror: (error) => logError(`MCP connection error: ${error.name}`),
  });
}

try {
  start();
} catch (error) {
  if (error instanceof IdentityError) process.exitCode = 2;
  else if (error instanceof DatabaseNotReadyError) process.exitCode = 3;
  else throw error;
  logError(error.message);
}
