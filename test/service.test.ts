import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { openDatabase, type Db } from "../src/db.ts";
import { AppError } from "../src/errors.ts";
import { resolveCaller } from "../src/identity.ts";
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
  type CreateRequestInput,
  type RequestStatus,
} from "../src/service.ts";
import { expectBalanceInvariant, freshDatabase, snapshot } from "./helpers.ts";

let db: Db;
let path: string;
let lastKey = 0;

beforeEach(() => {
  ({ db, path } = freshDatabase());
});

// Spec section 9: every test ends by checking the invariant for every fund.
afterEach(() => {
  expectBalanceInvariant(db);
});

const as = (staffId: string) => resolveCaller(db, staffId);

function details(changes: Partial<CreateRequestInput> = {}): CreateRequestInput {
  return {
    participant_id: "par_cb_1",
    fund_id: "fund_cb_general",
    purpose: "Rent",
    amount: "300",
    idempotency_key: `test-key-${++lastKey}`,
    ...changes,
  };
}

function create(changes: Partial<CreateRequestInput> = {}, staffId = "cb_case") {
  return createRequest(db, as(staffId), details(changes)).request;
}

/** Creates a Community Bridge request and moves it to `status` through the real functions. */
function requestIn(status: RequestStatus): { request_id: string } {
  const input = { request_id: create().id };
  if (status === "Rejected") rejectRequest(db, as("cb_manager"), input);
  if (status === "Approved" || status === "Paid") approveRequest(db, as("cb_manager"), input);
  if (status === "Paid") recordPayment(db, as("cb_finance"), input);
  return input;
}

const fund = (fund_id: string, staffId = "cb_case") => getFundingSummary(db, as(staffId), { fund_id }).funds[0];
const count = (table: "requests" | "payments") => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();

/** Expects a business error and no change to any table. Returns what a client would see. */
function refused(call: () => unknown, code: string, errorDetails?: Record<string, string>) {
  const before = snapshot(db);
  let error: unknown;
  try {
    call();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(AppError);
  const { code: actualCode, message, details: actualDetails } = error as AppError;
  expect({ code: actualCode, details: actualDetails }).toEqual({ code, details: errorDetails });
  expect(snapshot(db)).toEqual(before);
  return { code: actualCode, message, details: actualDetails };
}

describe("request lifecycle", () => {
  test("T01 to T04: create, approve and pay", () => {
    const { request, replayed } = createRequest(db, as("cb_case"), details());
    expect(replayed).toBe(false);
    expect(request).toEqual({
      id: expect.stringMatching(/^req_[0-9a-f-]{36}$/),
      participant_id: "par_cb_1",
      fund_id: "fund_cb_general",
      purpose: "Rent",
      amount: "300.00",
      currency: "USD",
      status: "Pending",
      created_by: "cb_case",
      created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      decided_by: null,
      decided_at: null,
      payment: null,
    });
    const untouched = {
      id: "fund_cb_general",
      name: "CB General Fund",
      currency: "USD",
      allocation: "10000.00",
      committed: "0.00",
      paid: "0.00",
      available: "10000.00",
    };
    expect(fund("fund_cb_general")).toEqual(untouched);

    const input = { request_id: request.id };
    const approved = approveRequest(db, as("cb_manager"), input);
    expect(approved).toEqual({
      request: { ...request, status: "Approved", decided_by: "cb_manager", decided_at: expect.any(String) },
      fund: { ...untouched, available: "9700.00", committed: "300.00" },
    });
    expect(count("payments")).toBe(0);

    const paid = recordPayment(db, as("cb_finance"), input);
    expect(paid).toEqual({
      request: {
        ...approved.request,
        status: "Paid",
        payment: {
          id: expect.stringMatching(/^pay_[0-9a-f-]{36}$/),
          recorded_by: "cb_finance",
          recorded_at: expect.any(String),
        },
      },
      fund: { ...untouched, available: "9700.00", paid: "300.00" },
    });
    expect(count("payments")).toBe(1);
    expect(getRequest(db, as("cb_case"), input)).toEqual({ request: paid.request });
  });

  test("T03: rejecting leaves the balances unchanged", () => {
    const { funds } = listFunds(db, as("cb_manager"), {});
    const request = create();
    const result = rejectRequest(db, as("cb_manager"), { request_id: request.id });
    expect(result.request).toEqual({
      ...request,
      status: "Rejected",
      decided_by: "cb_manager",
      decided_at: expect.any(String),
    });
    expect(funds).toContainEqual(result.fund);
    expect(listFunds(db, as("cb_manager"), {})).toEqual({ funds });
  });

  test("T05: refuses one cent too much, then allows exactly the last cent", () => {
    const tooMuch = create({ fund_id: "fund_cb_small", amount: "500.01" });
    const exact = create({ fund_id: "fund_cb_small", amount: "500.00" });
    refused(() => approveRequest(db, as("cb_manager"), { request_id: tooMuch.id }), "INSUFFICIENT_FUNDS", {
      available: "500.00",
      requested: "500.01",
    });
    expect(getRequest(db, as("cb_manager"), { request_id: tooMuch.id }).request).toEqual(tooMuch);

    const { request, fund: small } = approveRequest(db, as("cb_manager"), { request_id: exact.id });
    expect(request.status).toBe("Approved");
    expect(small).toMatchObject({ available: "0.00", committed: "500.00" });
  });

  test("money already paid cannot be reserved again", () => {
    const first = { request_id: create({ fund_id: "fund_cb_small", amount: "400" }).id };
    approveRequest(db, as("cb_manager"), first);
    recordPayment(db, as("cb_finance"), first);
    const second = { request_id: create({ fund_id: "fund_cb_small", amount: "100.01" }).id };
    refused(() => approveRequest(db, as("cb_manager"), second), "INSUFFICIENT_FUNDS", {
      available: "100.00",
      requested: "100.01",
    });
  });

  test.each(["Approved", "Rejected", "Paid"] as const)("T06: a request that is %s cannot be decided again", (status) => {
    const input = requestIn(status);
    refused(() => approveRequest(db, as("cb_manager"), input), "INVALID_STATE", { current_status: status });
    refused(() => rejectRequest(db, as("cb_manager"), input), "INVALID_STATE", { current_status: status });
  });

  test.each([
    ["Pending", 0],
    ["Rejected", 0],
    ["Paid", 1],
  ] as const)("T07: a request that is %s cannot be paid", (status, payments) => {
    const input = requestIn(status);
    refused(() => recordPayment(db, as("cb_finance"), input), "INVALID_STATE", { current_status: status });
    expect(count("payments")).toBe(payments);
  });

  test("a payment that finds broken balances fails without changing anything", () => {
    const input = requestIn("Approved");
    const setCommitted = db.prepare("UPDATE funds SET committed_cents = ? WHERE id = 'fund_cb_general'");
    setCommitted.run(29_999);
    const before = snapshot(db);
    let error: unknown;
    try {
      recordPayment(db, as("cb_finance"), input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppError);
    expect(snapshot(db)).toEqual(before);
    setCommitted.run(30_000);
  });
});

describe("retries", () => {
  test("T09: the same key and details return the original request", () => {
    const input = details();
    const first = createRequest(db, as("cb_case"), input);
    const before = snapshot(db);
    expect(createRequest(db, as("cb_case"), input)).toEqual({ request: first.request, replayed: true });
    // The same details written differently.
    const rewritten = { ...input, amount: "300.00", purpose: "  Rent\n" };
    expect(createRequest(db, as("cb_case"), rewritten)).toEqual({ request: first.request, replayed: true });
    expect(snapshot(db)).toEqual(before);
    expect(count("requests")).toBe(1);
  });

  test("T09: a retry shows the current state of the original request", () => {
    const input = details();
    const { request } = createRequest(db, as("cb_case"), input);
    approveRequest(db, as("cb_manager"), { request_id: request.id });
    const paid = recordPayment(db, as("cb_finance"), { request_id: request.id });
    const before = snapshot(db);
    expect(createRequest(db, as("cb_case"), input)).toEqual({ request: paid.request, replayed: true });
    expect(snapshot(db)).toEqual(before);
  });

  test.each<[string, Partial<CreateRequestInput>]>([
    ["amount", { amount: "300.01" }],
    ["purpose", { purpose: "Food" }],
    ["participant", { participant_id: "par_cb_2" }],
    ["fund", { fund_id: "fund_cb_small" }],
    // CONFLICT and not NOT_FOUND, because the key is checked first.
    ["unknown participant", { participant_id: "par_made_up" }],
  ])("T10: the same key with a different %s is a conflict", (_name, change) => {
    const input = details();
    createRequest(db, as("cb_case"), input);
    refused(() => createRequest(db, as("cb_case"), { ...input, ...change }), "CONFLICT");
    expect(count("requests")).toBe(1);
  });

  test("two staff members can use the same key", () => {
    const input = details();
    const first = createRequest(db, as("cb_case"), input);
    db.prepare("INSERT INTO staff (id, nonprofit_id, name, role) VALUES ('cb_case_2', 'np_cb', 'CB Two', 'case_worker')").run();
    const second = createRequest(db, as("cb_case_2"), input);
    expect(second).toMatchObject({ replayed: false, request: { created_by: "cb_case_2" } });
    expect(second.request.id).not.toBe(first.request.id);
  });
});

describe("validation", () => {
  test("T12: refuses zero and keeps amounts exact", () => {
    for (const amount of ["0", "0.00"]) {
      refused(() => create({ amount }), "VALIDATION_ERROR", { field: "amount" });
    }
    // More than the fund holds, which is allowed until approval (A2).
    expect(create({ amount: "9999999.99" })).toMatchObject({ status: "Pending", amount: "9999999.99" });
    for (const amount of ["0.29", "4.35"]) {
      approveRequest(db, as("cb_manager"), { request_id: create({ amount }).id });
    }
    expect(fund("fund_cb_general")).toMatchObject({ committed: "4.64", available: "9995.36" });
  });

  test("T22: trims the purpose, then requires 1 to 500 characters", () => {
    refused(() => create({ purpose: "   " }), "VALIDATION_ERROR", { field: "purpose" });
    refused(() => create({ purpose: "x".repeat(501) }), "VALIDATION_ERROR", { field: "purpose" });
    const request = create({ purpose: `  ${"x".repeat(500)}  ` });
    expect(request).toMatchObject({ status: "Pending", purpose: "x".repeat(500) });
    expect(db.prepare("SELECT purpose FROM requests").pluck().all()).toEqual(["x".repeat(500)]);
  });
});

describe("roles", () => {
  const writes = {
    create_request: (staffId: string) => createRequest(db, as(staffId), details()),
    approve_request: (staffId: string) => approveRequest(db, as(staffId), requestIn("Pending")),
    reject_request: (staffId: string) => rejectRequest(db, as(staffId), requestIn("Pending")),
    record_payment: (staffId: string) => recordPayment(db, as(staffId), requestIn("Approved")),
  };

  test.each([
    ["create_request", "cb_manager"],
    ["create_request", "cb_finance"],
    ["approve_request", "cb_case"],
    ["approve_request", "cb_finance"],
    ["reject_request", "cb_case"],
    ["reject_request", "cb_finance"],
    ["record_payment", "cb_case"],
    ["record_payment", "cb_manager"],
  ] as const)("T15: %s refuses %s", (tool, staffId) => {
    const pending = requestIn("Pending");
    const approved = requestIn("Approved");
    const call = {
      create_request: () => createRequest(db, as(staffId), details()),
      approve_request: () => approveRequest(db, as(staffId), pending),
      reject_request: () => rejectRequest(db, as(staffId), pending),
      record_payment: () => recordPayment(db, as(staffId), approved),
    }[tool];
    refused(call, "FORBIDDEN");
  });

  test.each([
    ["create_request", "cb_case"],
    ["approve_request", "cb_manager"],
    ["reject_request", "cb_manager"],
    ["record_payment", "cb_finance"],
  ] as const)("%s allows %s", (tool, staffId) => {
    expect(() => writes[tool](staffId)).not.toThrow();
  });

  test("the role is checked before values and records", () => {
    refused(() => create({ amount: "0", purpose: "" }, "cb_finance"), "FORBIDDEN");
    refused(() => approveRequest(db, as("cb_case"), { request_id: "req_made_up" }), "FORBIDDEN");
    refused(() => rejectRequest(db, as("cb_case"), { request_id: "req_made_up" }), "FORBIDDEN");
    refused(() => recordPayment(db, as("cb_case"), { request_id: "req_made_up" }), "FORBIDDEN");
  });
});

describe("separation of nonprofits", () => {
  test("T16: another nonprofit's records look exactly like made-up ones", () => {
    const pending = requestIn("Pending");
    const approved = requestIn("Approved");
    const madeUp = { request_id: "req_made_up" };
    const request = { resource: "request" };
    const manager = as("hr_manager");
    const finance = as("hr_finance");

    for (const [call, theirs] of [
      [(input: typeof madeUp) => getRequest(db, manager, input), pending],
      [(input: typeof madeUp) => approveRequest(db, manager, input), pending],
      [(input: typeof madeUp) => rejectRequest(db, manager, input), pending],
      [(input: typeof madeUp) => recordPayment(db, finance, input), approved],
    ] as const) {
      expect(refused(() => call(theirs), "NOT_FOUND", request)).toEqual(
        refused(() => call(madeUp), "NOT_FOUND", request),
      );
    }

    const summary = (fund_id: string) =>
      refused(() => getFundingSummary(db, manager, { fund_id }), "NOT_FOUND", { resource: "fund" });
    expect(summary("fund_cb_general")).toEqual(summary("fund_made_up"));
  });

  test("T17: a request cannot use another nonprofit's participant or fund", () => {
    const participant = (participant_id: string) =>
      refused(() => create({ participant_id }), "NOT_FOUND", { resource: "participant" });
    const fundId = (fund_id: string) => refused(() => create({ fund_id }), "NOT_FOUND", { resource: "fund" });
    expect(participant("par_hr_1")).toEqual(participant("par_made_up"));
    expect(fundId("fund_hr_general")).toEqual(fundId("fund_made_up"));
  });

  test("T18: every role can use every read tool, and sees only its own nonprofit", () => {
    requestIn("Paid");
    requestIn("Approved");
    const own = {
      cb: { request: requestIn("Pending").request_id, requests: 3, participants: 2, funds: 2 },
      hr: {
        request: create({ participant_id: "par_hr_1", fund_id: "fund_hr_general" }, "hr_case").id,
        requests: 1,
        participants: 2,
        funds: 1,
      },
    };
    const before = snapshot(db);
    for (const nonprofit of ["cb", "hr"] as const) {
      for (const role of ["case", "manager", "finance"]) {
        const caller = as(`${nonprofit}_${role}`);
        const expected = own[nonprofit];
        const results = {
          participants: listParticipants(db, caller, {}).participants,
          funds: listFunds(db, caller, {}).funds,
          request: getRequest(db, caller, { request_id: expected.request }).request,
          list: listRequests(db, caller, {}),
          summary: getFundingSummary(db, caller, {}),
        };
        expect(results.participants).toHaveLength(expected.participants);
        expect(results.funds).toHaveLength(expected.funds);
        expect(results.request.id).toBe(expected.request);
        expect(results.list.requests).toHaveLength(expected.requests);
        expect(results.list.total).toBe(expected.requests);
        expect(results.summary.funds).toEqual(results.funds);

        const other = nonprofit === "cb" ? "hr" : "cb";
        expect(JSON.stringify(results)).not.toMatch(new RegExp(`${other}_|_${other}`));
      }
    }
    expect(snapshot(db)).toEqual(before);
  });
});

describe("read tools", () => {
  test("lists are sorted by name", () => {
    expect(listParticipants(db, as("cb_case"), {}).participants).toEqual([
      { id: "par_cb_1", name: "CB Participant One" },
      { id: "par_cb_2", name: "CB Participant Two" },
    ]);
    db.prepare("UPDATE participants SET name = 'ZZ' WHERE id = 'par_cb_1'").run();
    db.prepare("UPDATE funds SET name = 'ZZ' WHERE id = 'fund_cb_general'").run();
    expect(listParticipants(db, as("cb_case"), {}).participants.map(({ id }) => id)).toEqual(["par_cb_2", "par_cb_1"]);
    expect(listFunds(db, as("cb_case"), {}).funds.map(({ id }) => id)).toEqual(["fund_cb_small", "fund_cb_general"]);
  });

  test("T24: the name search has no wildcards and ignores ASCII case", () => {
    const search = (query: string) =>
      listParticipants(db, as("cb_case"), { query }).participants.map(({ id }) => id);
    expect(search("%")).toEqual([]);
    expect(search("_")).toEqual([]);
    expect(search("pANT oNE")).toEqual(["par_cb_1"]);
    expect(search("participant")).toEqual(["par_cb_1", "par_cb_2"]);

    db.prepare("UPDATE participants SET name = '100%_É' WHERE id = 'par_cb_2'").run();
    expect(search("%")).toEqual(["par_cb_2"]);
    expect(search("_É")).toEqual(["par_cb_2"]);
    expect(search("_é")).toEqual([]);
  });

  test("T24: paging shows requests with the same time exactly once", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00.000Z") });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ids = [create().id, create().id, create().id];
    const page = (offset: number) => listRequests(db, as("cb_case"), { limit: 2, offset });
    const pages = [page(0), page(2), page(4)];
    expect(pages.map(({ requests }) => requests.length)).toEqual([2, 1, 0]);
    expect(pages.map(({ total }) => total)).toEqual([3, 3, 3]);
    const seen = pages.flatMap(({ requests }) => requests);
    expect(new Set(seen.map(({ created_at }) => created_at)).size).toBe(1);
    expect(seen.map(({ id }) => id)).toEqual(ids.sort().reverse());

    // A newer request comes first, whatever its ID.
    vi.setSystemTime(new Date("2026-01-01T00:00:00.001Z"));
    const newest = create();
    expect(page(0).requests[0]).toEqual(newest);
  });

  test("requests can be filtered by status, 50 at a time by default", () => {
    const pending = requestIn("Pending");
    const paid = requestIn("Paid");
    const list = (status: RequestStatus) => {
      const { requests, total } = listRequests(db, as("cb_case"), { status });
      return { ids: requests.map(({ id }) => id), total };
    };
    expect(list("Pending")).toEqual({ ids: [pending.request_id], total: 1 });
    expect(list("Paid")).toEqual({ ids: [paid.request_id], total: 1 });
    expect(list("Rejected")).toEqual({ ids: [], total: 0 });

    for (let extra = 0; extra < 49; extra++) create();
    const all = listRequests(db, as("cb_case"), {});
    expect(all.requests).toHaveLength(50);
    expect(all.total).toBe(51);
  });

  test("the summary adds up all funds, or shows one", () => {
    requestIn("Paid");
    approveRequest(db, as("cb_manager"), { request_id: create({ fund_id: "fund_cb_small", amount: "0.29" }).id });
    const all = getFundingSummary(db, as("cb_finance"), {});
    expect(all.currency).toBe("USD");
    expect(all.funds.map(({ id }) => id)).toEqual(["fund_cb_general", "fund_cb_small"]);
    expect(all.totals).toEqual({ allocation: "10500.00", committed: "0.29", paid: "300.00", available: "10199.71" });

    const one = getFundingSummary(db, as("cb_finance"), { fund_id: "fund_cb_small" });
    expect(one.funds).toEqual([all.funds[1]]);
    expect(one.totals).toEqual({ allocation: "500.00", committed: "0.29", paid: "0.00", available: "499.71" });
  });
});

describe("transactions", () => {
  test("every write takes the write lock before it reads", () => {
    const madeUp = { request_id: "req_made_up" };
    const other = openDatabase(path);
    onTestFinished(() => {
      other.close();
    });
    db.pragma("busy_timeout = 0");
    const before = snapshot(db);
    other.exec("BEGIN IMMEDIATE");
    // If a write read first, it would report NOT_FOUND here and not a busy database.
    for (const call of [
      () => create({ participant_id: "par_made_up" }),
      () => approveRequest(db, as("cb_manager"), madeUp),
      () => rejectRequest(db, as("cb_manager"), madeUp),
      () => recordPayment(db, as("cb_finance"), madeUp),
    ]) {
      expect(call).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
    }
    other.exec("ROLLBACK");
    expect(snapshot(db)).toEqual(before);
  });
});
