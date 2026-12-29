# How AI was used

AI agents draft, build and test: Claude Desktop for the first version of the spec, and Claude Code for the planning, building and reviews. The author makes the decisions and approves every commit. This file is updated whenever the process changes.

## Current process

| Stage | What the AI does | What controls it |
|---|---|---|
| 1. Understand | Summarizes the brief as a flow diagram and component list | A second AI agent reviews it; each point is accepted or rejected with a reason |
| 2. Specify | Drafts `SPEC.md` v1.0 with the author (Claude Desktop), then reviews it for gaps (Claude Code) | Claims are tested by running code, not judged by reading alone |
| 3. Plan | Writes one short brief per step in `implementation-plan/` | The briefs point to the spec for rules, so there is one source of truth |
| 4. Build | A new session builds one step from the spec and its brief | It may not change the spec or plan, weaken tests, add dependencies or commit |
| 5. Review | A separate session reads the code, reruns every check and breaks the code on purpose to see whether the tests notice | The builder's report is not accepted as evidence |
| 6. Commit | Commits the step once the review is clean | The author approves it first |

**Why a new session per step:** it knows only what is written down, so it also tests whether the spec and plan are clear enough for someone else to build from.

**Known weakness:** the review session also wrote the plan and may use the same model as the builder, so it could share a blind spot. That is why reviews rely on commands that were run.

## Examples

### 1. Specification: a test that proved too little

- **Prompt:** "SPEC.md contains the specification, can you review it thoroughly?"
- **Finding:** spec v1.0 planned to prove the competing-approvals test (T08) by removing the balance check and confirming that T08 then failed.
- **Check:** with that check removed, a $500 fund was overspent even when two approvals ran one after the other. The proof said nothing about concurrency.
- **Correction:** T08 now forces two approvals to overlap, and its weakened copy fails only when they do. The finished code passes all 20 rounds, and the weakened copy overspends in all 20.
- **Second correction:** the reviewer had predicted the weakened copy's result from a prototype. In P5 the builder found the real code has one more safeguard, which hid the overspend, so the spec was corrected again (v1.5).

### 2. Planning: how the server is launched

- **Context:** writing the plan for the MCP server step (P4). MCP messages travel over stdout, so nothing else may be printed there.
- **Check:** running a small script through `npm start` showed npm printing its own banner to stdout. Launching `node` directly did not.
- **Change:** `p4.md` tells clients and tests to launch `node` directly.

### 3. Verification: reviewing step P4

- **Prompt:** "P4 is done, review it", with the builder's report that all 127 tests passed.
- **Check:** the review session broke copies of the code on purpose and followed the server's own startup advice.
- **Findings:** the tests still passed when `reject_request` was wired to the approve function, which would reserve money on a rejection. With a wrong database path, the server advised a reset that deleted an unrelated file. That advice came from a rule the reviewer had added to the spec.
- **Correction:** the builder fixed both, and the same checks then caught the wrong wiring and showed safe advice (spec v1.4).

## Step log

| Step | Built by | Review result |
|---|---|---|
| P1 | New session | Passed. One gap found in the spec, to be handled in P4. |
| P2 | New session | Passed with no code changes. About 10 million amounts matched a separate calculation, and the tests caught eight deliberate faults. One claim in the builder's report was wrong. |
| P3 | New session | Passed with no code changes. 19,200 random calls matched a separate model written from the spec, 40 races between two processes gave the right result, and the tests caught eight deliberate faults. The reviewer's first random test succeeded too rarely to mean much, so it was rebuilt and rerun. |
| P4 | New session | Sent back once. The tests still passed when `reject_request` was wired to the approve function, and the startup advice, which followed a spec rule from the P1 review, could make a user delete an unrelated file. Both were fixed and rechecked. |
| P5 | New session | Passed with no code changes. The builder found that the spec's prediction for the weakened copy was wrong: the real code has a third safeguard that the reviewer's earlier prototype did not have. The reviewer confirmed this with separately written weakened copies. |
| P6 | New session | Passed with no changes. Every README command and the client configuration worked in a fresh clone, in a folder with a space in its name. |

## Process changes

| Date | Change | Reason |
|---|---|---|
| 2026-12-29 | One session for the summary and the spec review | Starting point |
| 2026-12-29 | One plan file per step | The spec's plan had only one line per step |
| 2026-12-29 | A new session builds each step and a separate one reviews it | Tests the clarity of the spec and keeps building apart from checking |
