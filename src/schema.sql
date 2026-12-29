CREATE TABLE nonprofits (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
) STRICT;

CREATE TABLE staff (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  name         TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('case_worker','program_manager','finance')),
  UNIQUE (id, nonprofit_id)
) STRICT;

CREATE TABLE participants (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  name         TEXT NOT NULL,
  UNIQUE (id, nonprofit_id)
) STRICT;

CREATE TABLE funds (
  id               TEXT PRIMARY KEY,
  nonprofit_id     TEXT NOT NULL REFERENCES nonprofits(id),
  name             TEXT NOT NULL,
  allocation_cents INTEGER NOT NULL CHECK (allocation_cents >= 0),
  committed_cents  INTEGER NOT NULL DEFAULT 0 CHECK (committed_cents >= 0),
  paid_cents       INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  CHECK (committed_cents + paid_cents <= allocation_cents),
  UNIQUE (id, nonprofit_id)
) STRICT;

CREATE TABLE requests (
  id              TEXT PRIMARY KEY,
  nonprofit_id    TEXT NOT NULL REFERENCES nonprofits(id),
  participant_id  TEXT NOT NULL,
  fund_id         TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 999999999),
  purpose         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'Pending'
                  CHECK (status IN ('Pending','Approved','Rejected','Paid')),
  idempotency_key TEXT NOT NULL,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  decided_by      TEXT,
  decided_at      TEXT,
  UNIQUE (created_by, idempotency_key),
  UNIQUE (id, nonprofit_id, amount_cents),
  FOREIGN KEY (participant_id, nonprofit_id) REFERENCES participants(id, nonprofit_id),
  FOREIGN KEY (fund_id, nonprofit_id)        REFERENCES funds(id, nonprofit_id),
  FOREIGN KEY (created_by, nonprofit_id)     REFERENCES staff(id, nonprofit_id),
  FOREIGN KEY (decided_by, nonprofit_id)     REFERENCES staff(id, nonprofit_id)
) STRICT;

CREATE TABLE payments (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  request_id   TEXT NOT NULL UNIQUE,
  amount_cents INTEGER NOT NULL,
  recorded_by  TEXT NOT NULL,
  recorded_at  TEXT NOT NULL,
  FOREIGN KEY (request_id, nonprofit_id, amount_cents)
    REFERENCES requests(id, nonprofit_id, amount_cents),
  FOREIGN KEY (recorded_by, nonprofit_id) REFERENCES staff(id, nonprofit_id)
) STRICT;
