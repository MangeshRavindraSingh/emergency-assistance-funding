import { randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { AppError } from "./errors.ts";
import type { Caller, Role } from "./identity.ts";
import { formatCents, parseAmount } from "./money.ts";

// Every function takes (db, caller, input). Inputs already match the schemas in spec 5.1.
// Every query on nonprofit data filters by caller.nonprofitId, bound as :np.

const MAX_PURPOSE_LENGTH = 500;

export type RequestStatus = "Pending" | "Approved" | "Rejected" | "Paid";

export interface Participant {
  id: string;
  name: string;
}

export interface Balances {
  allocation: string;
  committed: string;
  paid: string;
  available: string;
}

export interface Fund extends Balances {
  id: string;
  name: string;
  currency: "USD";
}

export interface AssistanceRequest {
  id: string;
  participant_id: string;
  fund_id: string;
  purpose: string;
  amount: string;
  currency: "USD";
  status: RequestStatus;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  payment: { id: string; recorded_by: string; recorded_at: string } | null;
}

export interface RequestAndFund {
  request: AssistanceRequest;
  fund: Fund;
}

export interface RequestIdInput {
  request_id: string;
}

export interface CreateRequestInput {
  participant_id: string;
  fund_id: string;
  purpose: string;
  amount: string;
  idempotency_key: string;
}

interface BalanceCents {
  allocation_cents: number;
  committed_cents: number;
  paid_cents: number;
}

interface FundRow extends BalanceCents {
  id: string;
  name: string;
}

interface RequestRow {
  id: string;
  participant_id: string;
  fund_id: string;
  purpose: string;
  amount_cents: number;
  status: RequestStatus;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  payment_id: string | null;
  recorded_by: string | null;
  recorded_at: string | null;
}

const SELECT_FUNDS = `
  SELECT id, name, allocation_cents, committed_cents, paid_cents
    FROM funds
   WHERE nonprofit_id = :np`;

const SELECT_REQUESTS = `
  SELECT r.id, r.participant_id, r.fund_id, r.purpose, r.amount_cents, r.status,
         r.created_by, r.created_at, r.decided_by, r.decided_at,
         p.id AS payment_id, p.recorded_by, p.recorded_at
    FROM requests r
    LEFT JOIN payments p ON p.request_id = r.id AND p.nonprofit_id = r.nonprofit_id
   WHERE r.nonprofit_id = :np`;

// Shared parts

function requireRole(caller: Caller, role: Role): void {
  if (caller.role !== role) {
    throw new AppError("FORBIDDEN", "Your role may not use this tool.");
  }
}

/** The same error whether the record is missing or belongs to another nonprofit. */
function notFound(resource: "participant" | "fund" | "request"): AppError {
  return new AppError("NOT_FOUND", `No ${resource} with this ID was found.`, { resource });
}

function invalidState(status: RequestStatus): AppError {
  const message = status === "Pending" ? "Request is still Pending." : `Request is already ${status}.`;
  return new AppError("INVALID_STATE", message, { current_status: status });
}

function requireParticipant(db: Db, caller: Caller, id: string): void {
  const found = db
    .prepare("SELECT 1 FROM participants WHERE id = :id AND nonprofit_id = :np")
    .get({ id, np: caller.nonprofitId });
  if (!found) throw notFound("participant");
}

function findFund(db: Db, caller: Caller, id: string): FundRow {
  const row = db.prepare<unknown[], FundRow>(`${SELECT_FUNDS} AND id = :id`).get({ id, np: caller.nonprofitId });
  if (!row) throw notFound("fund");
  return row;
}

function findRequest(db: Db, caller: Caller, id: string): RequestRow {
  const row = db
    .prepare<unknown[], RequestRow>(`${SELECT_REQUESTS} AND r.id = :id`)
    .get({ id, np: caller.nonprofitId });
  if (!row) throw notFound("request");
  return row;
}

function availableCents(row: BalanceCents): number {
  return row.allocation_cents - row.committed_cents - row.paid_cents;
}

function toBalances(row: BalanceCents): Balances {
  return {
    allocation: formatCents(row.allocation_cents),
    committed: formatCents(row.committed_cents),
    paid: formatCents(row.paid_cents),
    available: formatCents(availableCents(row)),
  };
}

function toFund(row: FundRow): Fund {
  return { id: row.id, name: row.name, currency: "USD", ...toBalances(row) };
}

function toRequest(row: RequestRow): AssistanceRequest {
  const { payment_id, recorded_by, recorded_at } = row;
  return {
    id: row.id,
    participant_id: row.participant_id,
    fund_id: row.fund_id,
    purpose: row.purpose,
    amount: formatCents(row.amount_cents),
    currency: "USD",
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    payment:
      payment_id !== null && recorded_by !== null && recorded_at !== null
        ? { id: payment_id, recorded_by, recorded_at }
        : null,
  };
}

/** Reads both records again, so the result shows what the transaction wrote. */
function requestAndFund(db: Db, caller: Caller, { id, fund_id }: RequestRow): RequestAndFund {
  return { request: toRequest(findRequest(db, caller, id)), fund: toFund(findFund(db, caller, fund_id)) };
}

// Read tools, open to every role

export function listParticipants(db: Db, caller: Caller, input: { query?: string }): { participants: Participant[] } {
  // instr has no wildcards, unlike LIKE. SQLite's lower() changes ASCII letters only.
  const participants = db
    .prepare<unknown[], Participant>(
      `SELECT id, name FROM participants
        WHERE nonprofit_id = :np AND (:query IS NULL OR instr(lower(name), lower(:query)) > 0)
        ORDER BY name, id`,
    )
    .all({ np: caller.nonprofitId, query: input.query ?? null });
  return { participants };
}

export function listFunds(db: Db, caller: Caller, _input: Record<string, never>): { funds: Fund[] } {
  const rows = db.prepare<unknown[], FundRow>(`${SELECT_FUNDS} ORDER BY name, id`).all({ np: caller.nonprofitId });
  return { funds: rows.map(toFund) };
}

export function getRequest(db: Db, caller: Caller, input: RequestIdInput): { request: AssistanceRequest } {
  return { request: toRequest(findRequest(db, caller, input.request_id)) };
}

export function listRequests(
  db: Db,
  caller: Caller,
  input: { status?: RequestStatus; limit?: number; offset?: number },
): { requests: AssistanceRequest[]; total: number } {
  const { status = null, limit = 50, offset = 0 } = input;
  const np = caller.nonprofitId;
  // One read transaction, so the page and the total describe the same moment.
  return db
    .transaction(() => {
      const rows = db
        .prepare<unknown[], RequestRow>(
          `${SELECT_REQUESTS} AND (:status IS NULL OR r.status = :status)
           ORDER BY r.created_at DESC, r.id DESC LIMIT :limit OFFSET :offset`,
        )
        .all({ np, status, limit, offset });
      const { total } = db
        .prepare<unknown[], { total: number }>(
          "SELECT COUNT(*) AS total FROM requests WHERE nonprofit_id = :np AND (:status IS NULL OR status = :status)",
        )
        .get({ np, status })!;
      return { requests: rows.map(toRequest), total };
    })
    .deferred();
}

export function getFundingSummary(
  db: Db,
  caller: Caller,
  input: { fund_id?: string },
): { currency: "USD"; funds: Fund[]; totals: Balances } {
  const rows =
    input.fund_id === undefined
      ? db.prepare<unknown[], FundRow>(`${SELECT_FUNDS} ORDER BY name, id`).all({ np: caller.nonprofitId })
      : [findFund(db, caller, input.fund_id)];
  const totals: BalanceCents = { allocation_cents: 0, committed_cents: 0, paid_cents: 0 };
  for (const row of rows) {
    totals.allocation_cents += row.allocation_cents;
    totals.committed_cents += row.committed_cents;
    totals.paid_cents += row.paid_cents;
  }
  return { currency: "USD", funds: rows.map(toFund), totals: toBalances(totals) };
}

// Write tools. Each runs in one immediate transaction, which takes the write lock before reading.
// Throwing inside the transaction rolls everything back.

export function createRequest(
  db: Db,
  caller: Caller,
  input: CreateRequestInput,
): { request: AssistanceRequest; replayed: boolean } {
  requireRole(caller, "case_worker");
  const amount = parseAmount(input.amount);
  if (amount === 0) {
    throw new AppError("VALIDATION_ERROR", "Amount must be greater than zero.", { field: "amount" });
  }
  const purpose = input.purpose.trim();
  if (purpose.length < 1 || purpose.length > MAX_PURPOSE_LENGTH) {
    throw new AppError("VALIDATION_ERROR", `Purpose must be 1 to ${MAX_PURPOSE_LENGTH} characters.`, {
      field: "purpose",
    });
  }

  return db
    .transaction(() => {
      // Checked before the participant and fund, so a retry always gets the original request.
      const original = db
        .prepare<unknown[], RequestRow>(
          `${SELECT_REQUESTS} AND r.created_by = :staff AND r.idempotency_key = :key`,
        )
        .get({ np: caller.nonprofitId, staff: caller.staffId, key: input.idempotency_key });
      if (original) {
        const sameDetails =
          original.participant_id === input.participant_id &&
          original.fund_id === input.fund_id &&
          original.amount_cents === amount &&
          original.purpose === purpose;
        if (!sameDetails) {
          throw new AppError("CONFLICT", "This idempotency_key was already used with different details.");
        }
        return { request: toRequest(original), replayed: true };
      }

      requireParticipant(db, caller, input.participant_id);
      findFund(db, caller, input.fund_id);
      const id = `req_${randomUUID()}`;
      db.prepare(
        `INSERT INTO requests (id, nonprofit_id, participant_id, fund_id, amount_cents, purpose,
                               idempotency_key, created_by, created_at)
         VALUES (:id, :np, :participant, :fund, :amount, :purpose, :key, :staff, :now)`,
      ).run({
        id,
        np: caller.nonprofitId,
        participant: input.participant_id,
        fund: input.fund_id,
        amount,
        purpose,
        key: input.idempotency_key,
        staff: caller.staffId,
        now: new Date().toISOString(),
      });
      return { request: toRequest(findRequest(db, caller, id)), replayed: false };
    })
    .immediate();
}

/** Moves a Pending request to its decision. Must run inside the caller's transaction. */
function decide(db: Db, caller: Caller, request: RequestRow, decision: "Approved" | "Rejected"): void {
  const { changes } = db
    .prepare(
      `UPDATE requests SET status = :decision, decided_by = :staff, decided_at = :now
        WHERE id = :id AND nonprofit_id = :np AND status = 'Pending'`,
    )
    .run({
      decision,
      staff: caller.staffId,
      now: new Date().toISOString(),
      id: request.id,
      np: caller.nonprofitId,
    });
  if (changes === 0) throw invalidState(request.status);
}

export function approveRequest(db: Db, caller: Caller, input: RequestIdInput): RequestAndFund {
  requireRole(caller, "program_manager");
  return db
    .transaction(() => {
      const request = findRequest(db, caller, input.request_id);
      decide(db, caller, request, "Approved");
      const { changes } = db
        .prepare(
          `UPDATE funds SET committed_cents = committed_cents + :amount
            WHERE id = :fund AND nonprofit_id = :np
              AND allocation_cents - committed_cents - paid_cents >= :amount`,
        )
        .run({ amount: request.amount_cents, fund: request.fund_id, np: caller.nonprofitId });
      if (changes === 0) {
        const fund = findFund(db, caller, request.fund_id);
        throw new AppError("INSUFFICIENT_FUNDS", "The fund does not have enough available to approve this request.", {
          available: formatCents(availableCents(fund)),
          requested: formatCents(request.amount_cents),
        });
      }
      return requestAndFund(db, caller, request);
    })
    .immediate();
}

export function rejectRequest(db: Db, caller: Caller, input: RequestIdInput): RequestAndFund {
  requireRole(caller, "program_manager");
  return db
    .transaction(() => {
      const request = findRequest(db, caller, input.request_id);
      decide(db, caller, request, "Rejected");
      return requestAndFund(db, caller, request);
    })
    .immediate();
}

export function recordPayment(db: Db, caller: Caller, input: RequestIdInput): RequestAndFund {
  requireRole(caller, "finance");
  return db
    .transaction(() => {
      const request = findRequest(db, caller, input.request_id);
      const np = caller.nonprofitId;
      const amount = request.amount_cents;
      const paid = db
        .prepare("UPDATE requests SET status = 'Paid' WHERE id = :id AND nonprofit_id = :np AND status = 'Approved'")
        .run({ id: request.id, np });
      if (paid.changes === 0) throw invalidState(request.status);

      const moved = db
        .prepare(
          `UPDATE funds SET committed_cents = committed_cents - :amount, paid_cents = paid_cents + :amount
            WHERE id = :fund AND nonprofit_id = :np AND committed_cents >= :amount`,
        )
        .run({ amount, fund: request.fund_id, np });
      // Not an AppError: the stored balances are wrong, which the client cannot fix.
      if (moved.changes === 0) {
        throw new Error(`Fund ${request.fund_id} has less committed than Approved request ${request.id}.`);
      }

      db.prepare(
        `INSERT INTO payments (id, nonprofit_id, request_id, amount_cents, recorded_by, recorded_at)
         VALUES (:payment, :np, :id, :amount, :staff, :now)`,
      ).run({
        payment: `pay_${randomUUID()}`,
        np,
        id: request.id,
        amount,
        staff: caller.staffId,
        now: new Date().toISOString(),
      });
      return requestAndFund(db, caller, request);
    })
    .immediate();
}
