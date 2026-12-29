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

## Multi-Agent Parallel Development Guardrails (7-Track Ownership Matrix)

Both **Windows Desktop** and **Linux Cloud unattended server** are co-equal P0 deployment targets.
All parallel work runs in isolated `git worktree` checkouts branched from `v2/harness` (never share a single dirty checkout):

| Track | Owner | Branch / Worktree | Exclusive Writable Paths |
|---|---|---|---|
| **Track 1** | **Antigravity** | `feat/t1-ui-workbench` (`D:\o-agent-wt\t1-ui`) | `apps/web/**` |
| **Track 2** | **Codex #1** | `feat/t2-code-intel-git` (`D:\o-agent-wt\t2-code-git`) | `packages/code-intel/**`, `packages/kernel/src/plugins/{git,lsp,patch}.ts`, `apps/server/src/routes/git.ts`, `apps/server/src/plugins/extensions/track2-code-git.ts`, `apps/server/src/store-git.ts` |
| **Track 3** | **Codex #2** | `feat/t3-subagent-tier` (`D:\o-agent-wt\t3-agents`) | `packages/agents/**`, `packages/provider/**`, `packages/runtime/src/request-budget.ts`, `apps/server/src/routes/{providers,agents}.ts`, `apps/server/src/plugins/extensions/track3-agents.ts`, `apps/server/src/store-agents.ts` |
| **Track 4** | **Codex #3** | `feat/t4-browser-vision` (`D:\o-agent-wt\t4-browser`) | `apps/server/src/plugins/{browser,live-preview,vision-bridge,vision-model,acceptance-contract}.ts`, `apps/server/src/routes/browser.ts`, `apps/server/tests/browser*.test.ts`, `apps/server/tests/vision-model.test.ts` |
| **Track 5** | **Codex #4** | `feat/t5-memory-auto` (`D:\o-agent-wt\t5-memory`) | `packages/wiki/**`, `apps/server/src/plugins/{domain-wiki,trace-crystallizer,failure-immunity,memory}.ts`, `apps/server/src/routes/{evolution,memory}.ts`, `apps/server/src/plugins/extensions/track5-memory.ts`, `apps/server/src/store-memory.ts` |
| **Track 6** | **Codex #5** | `feat/t6-a2a-mcp` (`D:\o-agent-wt\t6-a2a-mcp`) | `packages/a2a/**`, `apps/server/src/mcp-manager.ts`, `apps/server/src/routes/{a2a,mcp}.ts`, `apps/server/src/plugins/extensions/track6-a2a.ts`, `apps/server/src/store-a2a.ts` |
| **Track 7** | **Codex #6** | `feat/t7-eval-release` (`D:\o-agent-wt\t7-eval-ops`) | `packages/eval/**`, `apps/desktop/**`, `deploy/**`, `.github/workflows/**`, `benchmarks/**`, `apps/server/src/routes/eval.ts` |

### Strict Parallel Rules
1. **Frozen Shared Files** (do NOT edit inside parallel track branches; if a contract change is needed, merge a tiny dedicated PR on `v2/harness` first and rebase):
   - `apps/server/src/app.ts`, `apps/server/src/store.ts`, `apps/server/src/plugin-center.ts`, `apps/server/src/agent-runner.ts`, `apps/server/src/routes/index.ts`, `apps/server/src/routes/context.ts`
   - `packages/protocol/src/index.ts`, `packages/protocol/src/api/**` (must remain 100% browser-safe with zero `node:*` imports)
   - Root `package.json`, `tsconfig.typecheck.json`, `vitest.config.ts`, `apps/server/package.json`
2. **Use Pre-Wired Extension Slots**:
   - HTTP routes: implement inside your track's pre-mounted `apps/server/src/routes/<track>.ts`.
   - Kernel plugins & hooks: register inside `apps/server/src/plugins/extensions/track<N>-*.ts`.
   - SQLite tables: define inside `apps/server/src/store-<domain>.ts` (mounted on `store.git` / `store.agents` / `store.memory` / `store.a2a`).
   - System prompt augmentation: provide `prompt.contributor.{memory,code_intel,agents,a2a}` via `kernel.provideService`.
   - Subagent execution override: provide `agents.runner` via `kernel.provideService`.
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
