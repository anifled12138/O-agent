# O-Agent V2 Engineering & Multi-Agent Collaboration Rules

These instructions apply to the whole repository (branch `v2/harness` and derived feature branches). More specific `AGENTS.md` files may add directory-local rules.

## Semantic completion

- Never equate an HTTP 2xx, a non-nil object, an in-memory assignment, or an LLM stopping tool calls with successful completion. Success means the user-visible effect is durable and the runtime that consumes it has observed/verified the new state.
- Do not return `ok`, `completed`, `enabled`, `installed`, `saved`, or similar labels until the final authoritative state has been read back or otherwise verified.
- If work stops because of a budget limit (steps, tokens, wall-clock, consecutive failures, no-progress) or recoverable boundary (interrupted process, waiting approval/user), report an explicit non-complete terminal/suspended state (`budget_exhausted`, `interrupted`, `waiting_approval`, `waiting_user`, `cancelled`, `failed`). Never emit `task.completed` or CLI `ok: true` for partial work.
- Never swallow an error on a state-changing path (`catch {}`). Roll back, return the error, or record an explicit degraded/error state.

## One source of truth

- Configuration shown in the UI must be persisted by the backend and consumed by the execution path. Browser-only state is allowed only for presentation.
- Avoid parallel booleans for configured, enabled, running, and healthy. When they are genuinely different, expose all relevant states and name them precisely.
- Defaults, validation limits, runtime limits, UI copy, and tests must agree.
- **No parallel re-implementations**: Do not duplicate domain engines inside `apps/server` when a canonical package exists under `packages/*`. `apps/server` is a thin Control Plane (HTTP/SSE/WS/Auth/Settings); core agent execution lives in `packages/runtime`, workspace snapshot/DAG recovery lives in `packages/dag`, tool primitives live in `packages/kernel`, isolation lives in `packages/sandbox`, and model adapters live in `packages/provider`.

## V2 Authoritative Architecture Map

| Package / App | Responsibility | Status |
|---|---|---|
| `packages/protocol` | Shared types, crypto digests, events, capability/DAG/runtime/policy contracts | Authoritative |
| `packages/runtime` | Standalone Agent Runtime: run state machine, budgets, Context Manager, steering/follow-up queue, lifecycle hooks, failure classifier, verification gate | Authoritative (Track A) |
| `packages/kernel` | Microkernel (`Scope`/`Disposer`, `Epoch`, `TurnLease`, `EventStore`) & substrate plugins | Authoritative (Track B) |
| `packages/dag` | CAS incremental workspace snapshots, conflict detection, real file-change local recovery | Authoritative (Track B) |
| `packages/sandbox` | Static auditor, L1/L3 worker runners, `HostResourceBroker` | Authoritative (Track B) |
| `packages/provider` | Multi-provider LLM streaming clients & `SecretVault` | Authoritative (Track B) |
| `packages/bootstrap` | 3-tier capability self-bootstrapping & replay verification | Authoritative |
| `apps/server` | Thin HTTP/SSE/WS Control Plane, SQLite store, CLI, Scheduler | Active |
| `apps/web` | React 19 + Vite 6 + Tailwind v4 Web UI | Active |
| `apps/desktop` | Electron wrapper for Windows desktop | Active |
| `packages/wiki` | Structured SOP knowledge and revision history. ExperienceNote migration pending. ImmunityCard remains a separate fingerprint layer. | Active research |
| `packages/eval` | Paired experiments and headless evaluation | Active research |
| `packages/sync`, `apps/local-daemon` | Research/experimental modules; do not wire new production dependencies here without explicit architectural decision | Frozen / Experimental |

## Multi-Agent Parallel Development Guardrails

Codex handles development across all packages and apps, including the Web UI. Antigravity handles discussion with the user. If the user delegates concurrent coding work again:
1. Always work on separate git branches / worktrees branched from `v2/harness` (never share a single dirty checkout).
2. Respect file-ownership locks: never edit shared aggregation files (`apps/server/src/app.ts`, `apps/server/src/store.ts`, `packages/protocol/src/index.ts`) simultaneously across parallel tracks. Place new schemas/DAOs in dedicated files (`packages/protocol/src/runtime.ts`, `packages/protocol/src/workspace-policy.ts`, `apps/server/src/store-runtime.ts`, `apps/server/src/store-workspace.ts`).
3. Coordinate shared protocol changes with the corresponding server and Web UI consumers.
4. Ignore untracked legacy V1 directories (`/backend/`, `/frontend/`, `/desktop/`) if present locally — they are obsolete and gitignored.

## Verification

- Before finishing any change, run the full single-source verification suite:
  ```bash
  npm run typecheck
  npm test
  npm run build
  ```
- Tests for mutations must assert the downstream effect, not just the response.
- Add a restart/persistence test for durable settings/runs and a failure/rollback test for multi-step state changes.
- Tool and API descriptions are contracts. Update them in the same change as behavior, especially around lossiness, permissions, limits, and completion.
