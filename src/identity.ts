import type { Db } from "./db.ts";

export type Role = "case_worker" | "program_manager" | "finance";

export interface Caller {
  staffId: string;
  role: Role;
  nonprofitId: string;
}

/** The configured staff ID is missing or unknown. The server turns this into exit code 2. */
export class IdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

/** Looks up who the server acts for. There is no default identity. */
export function resolveCaller(db: Db, staffId: string | undefined): Caller {
  if (!staffId) {
    throw new IdentityError("ASSISTANCE_STAFF_ID is not set.");
  }
  const caller = db
    .prepare<[string], Caller>("SELECT id AS staffId, role, nonprofit_id AS nonprofitId FROM staff WHERE id = ?")
    .get(staffId);
  if (!caller) {
    throw new IdentityError(`ASSISTANCE_STAFF_ID "${staffId}" is not a known staff member.`);
  }
  return caller;
}
