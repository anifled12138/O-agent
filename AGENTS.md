# O-Agent V2 Engineering & Multi-Agent Collaboration Rules

These instructions apply to the whole repository (branch `v2/harness` and derived feature branches). More specific `AGENTS.md` files may add directory-local rules.

## Semantic completion

- Never equate an HTTP 2xx, a non-nil object, an in-memory assignment, or an LLM stopping tool calls with successful completion. Success means the user-visible effect is durable and the runtime that consumes it has observed/verified the new state.
- Do not return `ok`, `completed`, `enabled`, `installed`, `saved`, or similar labels until the final authoritative state has been read back or otherwise verified.
- If work stops because of an explicit user-configured budget limit (steps, tokens, wall-clock, consecutive failures, no-progress) or recoverable boundary (interrupted process, waiting approval/user), report an explicit non-complete terminal/suspended state (`budget_exhausted`, `interrupted`, `waiting_approval`, `waiting_user`, `cancelled`, `failed`). Never emit `task.completed` or CLI `ok: true` for partial work.
- Never swallow an error on a state-changing path (`catch {}`). Roll back, return the error, or record an explicit degraded/error state.

## Anti-Fantasy & Zero Arbitrary Limits (Permanent Engineering Standard)

- **No Invented Limits**: Every numeric ceiling in code (`maxTokens`, `contextWindow`, step/retry/batch/length/depth/count/timeout caps, `.slice()` truncations) MUST be justified by an actual physical, OS, security, or vendor-API syntax invariant and documented in a comment. Never invent magic constants (`8192`, `1024`, `400`, `2000`, `16`, `3`, `450 字`), and never "fix" a small arbitrary cap by swapping it for a larger arbitrary cap. When unbounded or large inputs occur, omit `max_tokens` (unless vendor syntax requires it), stream/paginate, or spill 100% losslessly to `.o-artifacts/` with exact file-path references.
- **Never Kill Runs on Recoverable Boundaries**: `finishReason === 'length'`, provider HTTP 400/413 context overflow, transient mid-stream drops, single tool failures, verification failures, or interactive retries MUST NOT hard-abort a run as `budget_exhausted` or `failed`. Handle via seamless continuation, reactive compaction + retry, evidence feedback, or advisory guidance; in interactive sessions, the user owns the Stop button unless they explicitly configured a run budget.
- **Literature & Production Reference First**: Before designing or changing core agent mechanics (context compaction, memory, scheduling, permissions, tools, evaluation), verify against published papers and mature production agents (Claude Code, OpenAI Codex, Manus, Factory.ai, JetBrains Research). Never design from guesswork.
- **KV-Cache-First Context Engineering**: Keep `system` prompts, tool declarations, and committed message prefixes strictly append-only during normal turns. Never inject per-turn dynamic lookups (wiki, mutable task state, dynamic scores) into message 0. Compaction must preserve cache locality (Dry-Run Stage 1 Observation Masking to avoid double cache invalidation; Prefix-Sharing Fork Compaction for Stage 2; calibrated from real provider `usage.promptTokens` + delta; anti-thrashing hysteresis).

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

### V4.1 Active Parallel Tracks (6-Track Full-Repo Hardening & Zero-Limit Matrix)

See `docs/V4_1_AUDIT_AND_PLAN.md` for line-verified issues and acceptance criteria.

| Track | Owner | Branch / Worktree | Exclusive Writable Paths |
|---|---|---|---|
| **Track A (Provider, KV Cache & Resilience)** | **Codex #1** | `feat/v41-provider-kv` (`D:\o-agent-wt\v41-provider-kv`) | `packages/provider/**` |
| **Track B (Runtime, 3-Stage Compaction & Continuation)** | **Codex #2** | `feat/v41-runtime-compact` (`D:\o-agent-wt\v41-runtime-compact`) | `packages/runtime/**` |
| **Track C (Kernel, Sandbox Security & Code-Intel)** | **Codex #3** | `feat/v41-kernel-sandbox-intel` (`D:\o-agent-wt\v41-kernel-sandbox-intel`) | `packages/kernel/**`, `packages/sandbox/**`, `packages/code-intel/**` |
| **Track D (Agents, DAG, Wiki & Memory)** | **Codex #4** | `feat/v41-agents-dag-memory` (`D:\o-agent-wt\v41-agents-dag-memory`) | `packages/agents/**`, `packages/dag/**`, `packages/wiki/**`, `apps/server/src/store-memory*.ts`, `apps/server/src/plugins/{memory,domain-wiki,failure-immunity}.ts`, `apps/server/tests/v3-unified-memory.test.ts` |
| **Track E (Server Control Plane, Permissions, Plugins & Routes)** | **Codex #5** | `feat/v41-server-control-plane` (`D:\o-agent-wt\v41-server-control-plane`) | `apps/server/src/{agent-runner*,approval.ts,compaction.ts,plugin-bundle.ts,tool-manager.ts}`, `apps/server/src/plugins/{context-compactor,meta-tools,vision-model,vision-bridge,browser,async-tasks,dag-runtime,acceptance-contract,worker-codex-cli,workspace-attribution,trace-crystallizer,branch-staging}.ts`, `apps/server/src/plugins/extensions/**`, `apps/server/src/routes/**`, `apps/server/tests/**` (except Track D memory tests) |
| **Track F (Web Workbench UI & Desktop Electron)** | **Antigravity** | `v2/harness` (frontend & desktop exclusive) | `apps/web/**`, `apps/desktop/**` |

> **Previous Phases (Merged into `v2/harness` @ `v4.0-production-ready`)**: Phase 1–7, V3 M1–M6, V4-01–V4-16.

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
- Whenever modifying `apps/web/**` UI copy, buttons, or navigation, ALSO run the browser UI E2E test locally (`HARNESS_BROWSER_UI=1 npx vitest run apps/server/tests/browser-ui.test.ts --no-file-parallelism`) because default `npm test` skips `HARNESS_BROWSER_UI=1` while Ubuntu CI enforces it.
- On Windows (`windows-latest` CI), `os.tmpdir()` may return an 8.3 short path (`RUNNER~1`) that differs from `fs.realpath()` (`runneradmin`). Always canonicalize both root and target paths symmetrically before containment or `path.relative` comparisons.
