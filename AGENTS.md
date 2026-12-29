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
| `packages/protocol` | Shared types, crypto digests, events, capability/DAG/runtime/policy contracts, and browser-safe `api/*` DTO contracts | Authoritative |
| `packages/runtime` | Standalone Agent Runtime: run state machine, budgets, Context Manager, steering/follow-up queue, lifecycle hooks, failure classifier, verification gate | Authoritative |
| `packages/kernel` | Microkernel (`Scope`/`Disposer`, `Epoch`, `TurnLease`, `EventStore`, `ServiceRegistry`) & substrate plugins | Authoritative |
| `packages/dag` | CAS incremental workspace snapshots, conflict detection, real file-change local recovery | Authoritative |
| `packages/sandbox` | Static auditor, L1/L3 worker runners, `HostResourceBroker` | Authoritative |
| `packages/provider` | Multi-provider LLM streaming clients, model policy, reasoning effort & `SecretVault` | Authoritative |
| `packages/bootstrap` | 3-tier capability self-bootstrapping & replay verification | Authoritative |
| `packages/code-intel` | LSP diagnostics, AST repo-map, multi-file patch & Git Worktree pool (Track 2) | Active (Track 2) |
| `packages/agents` | Writable multi-agent subagent orchestration & custom role profiles (Track 3) | Active (Track 3) |
| `packages/a2a` | Standard Agent-to-Agent (A2A) Server/Client protocol bridge (Track 6) | Active (Track 6) |
| `apps/server` | Thin HTTP/SSE/WS Control Plane (`routes/*` modularized), SQLite store, CLI, Scheduler | Active |
| `apps/web` | React 19 + Vite 6 + Tailwind v4 Minimalist Task Workbench UI | Active (Track 1 / Antigravity) |
| `apps/desktop` | Electron wrapper for Windows desktop | Active (Track 7) |
| `packages/wiki` | Structured SOP retrieval over versioned SQLite notes & auto-distillation (Track 5) | Active (Track 5) |
| `packages/eval` | Paired experiments, live-model E2E golden-loop benchmarks & headless evaluation (Track 7) | Active (Track 7) |
| `packages/sync`, `apps/local-daemon` | Research/experimental modules; do not wire new production dependencies here without explicit architectural decision | Frozen / Experimental |

## Multi-Agent Parallel Development Guardrails

Both **Windows Desktop** and **Linux Cloud unattended server** are co-equal P0 deployment targets.
All parallel work runs in isolated `git worktree` checkouts branched from `v2/harness` (never share a single dirty checkout).

### Phase 2 Active Parallel Tracks (4-Track Ownership Matrix)

| Track | Owner | Branch / Worktree | Exclusive Writable Paths |
|---|---|---|---|
| **Track P2-UI** | **Antigravity** | `feat/p2-frontend-platform` (`D:\o-agent-wt\p2-frontend`) | `apps/web/**` |
| **Track 8B** | **Codex #1** | `feat/t8-ui-plugins-backend` (`D:\o-agent-wt\t8-ui-backend`) | `apps/server/src/routes/ui-plugins.ts`, `apps/server/src/plugins/extensions/track8-ui-plugins.ts`, `apps/server/src/plugins/ui-plugin-*.ts`, `apps/server/tests/ui-plugins*.test.ts` |
| **Track 9B** | **Codex #2** | `feat/t9-plugin-lifecycle` (`D:\o-agent-wt\t9-plugin-lifecycle`) | `apps/server/src/plugin-bundle.ts`, `apps/server/src/store-plugins.ts`, `apps/server/src/routes/plugin-lifecycle.ts`, `apps/server/src/plugins/extensions/track9-plugin-lifecycle.ts`, `apps/server/tests/plugin-lifecycle*.test.ts` |
| **Track 10B** | **Codex #3** | `feat/t10-cloud-ops` (`D:\o-agent-wt\t10-cloud-ops`) | `apps/server/src/store-ops.ts`, `apps/server/src/routes/ops.ts`, `apps/server/src/plugins/extensions/track10-ops.ts`, `apps/server/src/ops/**`, `apps/server/tests/ops-*.test.ts` |

> **Phase 1 (Merged into `v2/harness` @ `v2.2-phase1-merged`)**: Track 1 (`apps/web`), Track 2 (`packages/code-intel`), Track 3 (`packages/agents`, `packages/provider`), Track 4 (`browser`, `vision-bridge`, `acceptance-contract`), Track 5 (`packages/wiki`, `memory`, `evolution`), Track 6 (`packages/a2a`, `mcp`), Track 7 (`packages/eval`, `apps/desktop`, `deploy`, `benchmarks`).

### Strict Parallel Rules
1. **Frozen Shared Files** (do NOT edit inside parallel track branches; if a contract change is needed, merge a tiny dedicated PR on `v2/harness` first and rebase):
   - `apps/server/src/app.ts`, `apps/server/src/store.ts`, `apps/server/src/plugin-center.ts`, `apps/server/src/agent-runner.ts`, `apps/server/src/approval.ts`, `apps/server/src/interaction.ts`, `apps/server/src/routes/index.ts`, `apps/server/src/routes/context.ts`, `apps/server/src/plugins/extensions/index.ts`, `apps/server/src/plugins/extensions/types.ts`
   - `packages/protocol/src/index.ts`, `packages/protocol/src/api/**` (must remain 100% browser-safe with zero `node:*` imports)
   - Root `package.json`, `tsconfig.typecheck.json`, `vitest.config.ts`, `apps/server/package.json`
2. **Use Pre-Wired Extension Slots**:
   - HTTP routes: implement inside your track's pre-mounted `apps/server/src/routes/{ui-plugins,plugin-lifecycle,ops}.ts`.
   - Kernel plugins & hooks: register inside `apps/server/src/plugins/extensions/track{8,9,10}-*.ts`.
   - SQLite tables: define inside `apps/server/src/store-{plugins,ops}.ts` (mounted as `store.plugins` / `store.ops`; Track 9B must preserve `PluginsStore`'s `kvGet`/`kvSet`/`kvDelete`/`kvList`/`kvPurge`/`kvUsageBytes` methods consumed by Track 8B).
   - Plugin bundle contract: Track 9B must preserve `PluginBundleManager`'s `listBundles()`, `getBundle()`, `importBundle()`, and `subscribe()` signatures consumed by Track 8B.
   - Public signed endpoints (such as `/plugin-ui/:ticket/*`, `/hooks/:triggerId`, `/ops/callback/:token`) live outside `/api/v2/*` and MUST enforce their own cryptographic capability ticket / HMAC verification and never expose `HARNESS_AUTH_TOKEN`.
3. Ignore untracked legacy V1 directories (`/backend/`, `/frontend/`, `/desktop/`) if present locally — they are obsolete and gitignored.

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
