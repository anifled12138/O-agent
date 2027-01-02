# Phase 2A: session projections and shared DTOs

`SessionsStore` owns the session row. Production callers create rows with
`createSession`; existing rows are changed through field-specific operations.

| Operation | Persisted fields (plus `updated_at`) |
| --- | --- |
| `saveRunSession` | Status; conditional initialization of an untouched title |
| `updateSessionStatus` | Status |
| `updateSessionTitle` | Title |
| `updateSessionSettings` | Only supplied provider, model, permission profile, compression threshold |
| `updateSessionPlanSteps` | Plan steps, retaining the existing DAG ownership checks |
| `updateSessionBranch` | Active branch ID |
| `updateSessionWorkspace` | Only supplied workspace directory, execution node, manifest |
| `saveCompaction` / `clearCompaction` | Summary and message cutoff |

Mutations check the affected row or use `RETURNING`. PATCH reads the persisted
session back inside its transaction. Plan/checkpoint and branch/workspace changes
retain their existing transaction and rollback boundaries. Run status writes
refresh the in-memory title and permission profile from persistence without
writing stale settings, plans, compaction, or snapshots.
Migration 5 records title ownership separately from its text. A user rename to
the default placeholder is still user-owned and cannot be replaced by a delayed
first-turn title initializer, including after restart.

The deprecated `saveSession` adapter remains for test fixtures. A regression test
rejects production callers outside the store facade. Runtime recovery SQL already
projects only status; DAG transitions project only plan JSON with authoritative
readback. Provider model renaming updates only matching provider/model rows.
Those operations retain their existing transaction owners.

Browser-safe contracts live in `packages/protocol/src/api/workbench.ts`, exported
through the API barrel and package root. Existing protocol runtime, attachment,
memory and node contracts are reused. Server stores, brokers, provider model
types, DAG manifests, kernel diffs and web API types import or re-export the same
definitions. Web keeps only `DesktopBridge` and its local `EnabledModelEntry`.
The existing relative source import convention works with both Vite and the web
TypeScript configuration; no resolver change is needed.

Protocol hashing uses the existing synchronous SHA-256 contract through
`@noble/hashes`, and ID entropy uses Web Crypto. Digest compatibility and a complete
browser bundle are tested; protocol source has no Node built-in imports.

`arch-p2a-session-projection.test.ts` covers stale turn projections across two
SQLite connections, reopening after all connections close, rollback, concurrent
HTTP PATCH during a real turn, shared types, browser bundling, and the production
write boundary. Existing failure-injection tests target the corresponding new
mutation methods.
