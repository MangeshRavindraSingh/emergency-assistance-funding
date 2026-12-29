# Emergency Assistance Funding MCP Server

A local MCP server that lets nonprofit staff submit, approve and pay assistance requests without overspending a fund. [SPEC.md](SPEC.md) defines the behavior, assumptions (section 1) and design decisions (section 8).

## Run it

You need Node 24.21 or later in the 24 line. From the project folder:

```sh
npm ci
npm run db:reset
npm run typecheck
npm test
npm run demo
```

`db:reset` creates `data/assistance.db` with synthetic data. The tests and demo use temporary databases. The demo creates, approves and pays a $300 request through real MCP clients, one per role.

`npm ci` warns that it skipped the install scripts of `better-sqlite3`, `esbuild` and `fsevents`. Everything here worked without them.

## Connect an MCP client

Run `db:reset` first, then replace `/path/to/project` with the absolute path of this folder:

```json
{
  "mcpServers": {
    "assistance-case-worker": {
      "command": "node",
      "args": [
        "--import",
        "/path/to/project/node_modules/tsx/dist/loader.mjs",
        "/path/to/project/src/server.ts"
      ],
      "env": {
        "ASSISTANCE_STAFF_ID": "cb_case",
        "ASSISTANCE_DB_PATH": "/path/to/project/data/assistance.db"
      }
    }
  }
}
```

If the client cannot find `node`, use the full path that `which node` prints. Do not use `npm start` here: npm prints to stdout, which MCP needs for its messages.

Each entry acts as one staff member. To approve and pay, add entries for `cb_manager` and `cb_finance`. [SPEC.md section 7](SPEC.md#7-operation) lists all the seed data.

## Test results

Run on 2026-12-29 in a fresh clone, on macOS with Node 24.21.0:

```text
npm run typecheck   no errors
npm test            7 files passed, 133 tests passed, 0 failed, 0 skipped
npm run demo        Available $9,700.00, committed $0.00, paid $300.00
```

[SPEC.md section 2](SPEC.md#2-requirements) maps each requirement to its code and tests. Test names contain the same IDs; T02 is part of `T01 to T04`.

## Competing approvals

An approval takes SQLite's write lock before it reads anything. One transaction then changes the request and reserves the money, only if the fund still has enough. A competing approval waits, then sees the new balance. A database constraint is a second barrier.

T08 makes two manager processes approve different $400 requests on a $500 fund at the same moment, 20 times. To show that T08 can detect a race, it was also run separately on a deliberately weakened copy ([SPEC.md section 9](SPEC.md#9-acceptance-criteria)), which is not in the repository.

| | T05, one approval at a time | T08, two at once |
|---|---|---|
| Real code | Passes | Passes all 20 rounds: one approved, one refused, 400.00 committed |
| Weakened copy | Passes | Fails: both approved, 800.00 committed |

## AI use

[AI_WORKFLOW.md](AI_WORKFLOW.md) describes the process, with three examples.

## Time, limitations and next steps

**Total active time:** roughly 3 hours.

**Known limitations**

- `db:reset` deletes whatever file is at `ASSISTANCE_DB_PATH`.
- Whoever launches the server is trusted, and chooses the staff identity.
- One process serves one identity.
- OAuth is a design only ([SPEC.md section 11](SPEC.md#11-production-security-design-only)).
- Only macOS with Node 24 was tested.

**Next priorities**

1. Make `db:reset` refuse files that are not this server's database.
2. Run the tests on Linux and Windows.
3. Settle the open questions in [SPEC.md section 12](SPEC.md#12-open-questions-and-change-log) with the business.
4. Add HTTP hosting with OAuth, following section 11.
