import { describe, expect, test } from "vitest";
import { IdentityError, resolveCaller } from "../src/identity.ts";
import { expectBalanceInvariant, freshDatabase, snapshot } from "./helpers.ts";

describe("resolveCaller", () => {
  test.each([
    ["cb_case", "case_worker", "np_cb"],
    ["cb_manager", "program_manager", "np_cb"],
    ["cb_finance", "finance", "np_cb"],
    ["hr_case", "case_worker", "np_hr"],
    ["hr_manager", "program_manager", "np_hr"],
    ["hr_finance", "finance", "np_hr"],
  ])("resolves %s to %s at %s", (staffId, role, nonprofitId) => {
    const { db } = freshDatabase();
    expect(resolveCaller(db, staffId)).toEqual({ staffId, role, nonprofitId });
    expectBalanceInvariant(db);
  });

  test.each([
    ["a missing ID", undefined, /not set/],
    ["an empty ID", "", /not set/],
    ["an unknown ID", "nobody", /"nobody" is not a known staff member/],
    ["an ID with extra spaces", " cb_case ", /not a known staff member/],
    ["an ID in another case", "CB_CASE", /not a known staff member/],
    ["a wildcard", "%", /not a known staff member/],
    ["SQL in the ID", "' OR '1'='1", /not a known staff member/],
  ])("T13 lookup: refuses %s", (_name, staffId, message) => {
    const { db } = freshDatabase();
    const before = snapshot(db);
    const resolve = () => resolveCaller(db, staffId);
    expect(resolve).toThrow(IdentityError);
    expect(resolve).toThrow(message);
    expect(snapshot(db)).toEqual(before);
    expectBalanceInvariant(db);
  });
});
