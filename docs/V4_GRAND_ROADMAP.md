# O-Agent V4 Grand Refactor, Hardening & Flagship Campaign Roadmap

> Baseline: `v2/harness` @ `v3.6-m6-regression-bundles` (`34d2b11`)
> Target Platforms: Windows Desktop (`@harness/desktop`) & Linux Cloud Unattended Server (`1.15.153.41` / `jump-myserver`)
> Campaign Scale: 4 Acts, 16 Milestones (`V4-01` to `V4-16`), designed for continuous multi-window autonomous Codex execution with zero busywork.

---

## 1. Execution & Delegation Protocol

### 1.1 Role Split (User-Mandated)
- **Codex CLI (`gpt-6.3-astra --effort high`) = Primary Code Implementer** (both backend `packages/**`, `apps/server/**`, `apps/desktop/**` AND frontend `apps/web/**` refactoring/features):
  - Binary: `C:\Users\lx\AppData\Local\OpenAI\Codex\bin\61932a3e1699bb65\codex.exe`
  - Invocation: `codex exec -m gpt-6.3-astra --effort high -s danger-full-access -C <worktree> -o <report.md> -`
  - Isolation: EVERY Codex task runs in an isolated `git worktree` under `D:\o-agent-wt\<v4-xx-slug>` branched from `v2/harness`.
  - **Windows Safe Worktree Removal**: Always remove every nested `ReparsePoint` junction under `<wt>\node_modules` BEFORE deleting `<wt>`, then run `git worktree prune` and `git branch -d <branch>`.
- **Antigravity = Chief Architect, Task Designer, Reviewer, Merger & Live Verifier**:
  - Audits current code before each milestone to write concrete, unambiguous, contract-first Codex prompts (with exact file paths, target line caps, invariants, and required real tests).
  - Independently reviews every Codex diff (`git diff`, `npm run typecheck`, `npm test`, `npm run build`), runs live no-mock browser E2E, live Linux cloud verification (`1.15.153.41`), and Windows desktop packaging smoke tests.
  - Only makes minimal surgical fixes directly when patching tiny integration mismatches discovered during live verification; delegates all substantial implementation to Codex.

### 1.2 Anti-Fantasy & Semantic Completion Rules
1. Follow [AGENTS.md](../AGENTS.md): never claim done/fixed/verified from mocks or HTTP 2xx alone; always read back authoritative durable state.
2. Keep Turn-1 core tools `<= 12` (including `tool_search`) and schema tokens `<= 2,000`; keep L1 system prompt prefix 100% stable across multi-turn L2 recalls.
3. No middle dot character anywhere in UI copy, docs, telemetry, or status reports.
4. Preserve all existing 490+ tests while steadily raising coverage, chaos resilience, and security assertions.

### 1.3 Cockpit Tools Auto-Switch & Sleep Loop
- CLI: `C:\Users\lx\AppData\Local\Cockpit Tools\cockpit-cli-bundled.exe`
- Accounts:
  - `codex_44e6fbc29ec46c9a66f32d88852e0c62` (`luox4399@gmail.com`)
  - `codex_e1a632f5248e4e1c5325258185258c7c` (`cookout_lodger.58+xhleq@icloud.com`)
- Before EVERY `codex exec` dispatch:
  1. Check active binding (`account codex-status --json`) and refresh quota (`account quota codex <id> --refresh --json`).
  2. If `hourly.remainingPercent <= 5` or `weekly.remainingPercent <= 2` (or Codex exits due to quota/rate-limit), refresh all accounts and switch to the highest-quota eligible account via `account switch codex <target> --json`, verifying `boundAccountId === target`.
  3. If ALL accounts have `hourly.remainingPercent <= 5` (or weekly exhausted), compute `earliestResetAt - now + 60` seconds, set a one-shot `schedule(DurationSeconds=...)` wakeup timer, and end the turn cleanly (zero token burn while waiting). On wakeup, refresh, switch to the refreshed account, and resume seamlessly.

### 1.4 Release Cadence
- **Every Milestone (`V4-01`..`V4-16`)**: `npm run typecheck`, `npm test`, `npm run build`, milestone-specific live/real verification, update Progress Ledger below, commit + push + tag `v4.<N>-<slug>` on `origin/v2/harness`.
- **Cloud Atomic Deploy (`1.15.153.41`) + Windows Desktop Package (`O-Agent-Setup-x64.exe`)**: Executed at the end of every Act: **`V4-04`**, **`V4-08`**, **`V4-12`**, and **`V4-16`**.

---

## 2. Four-Act, 16-Milestone Execution Plan

### Act 1: Architecture Surgery & Zero-Debt Core (`V4-01` – `V4-04`)

#### V4-01: Repo Hygiene, Dead Code Elimination & Frontend De-Mocking
- Remove 19 stale historical worktrees under `D:\o-agent-wt\*` (preserving safe ReparsePoint deletion) and prune merged historical local branches; remove dead experimental packages `packages/sync` and `apps/local-daemon` from default workspace build (or archive cleanly if unreferenced).
- Delete orphaned V2 frontend components (`apps/web/src/components/RightPanel.tsx`, `apps/web/src/components/ChatComposer.tsx`).
- Completely remove outdated preview-mock layer (`contractMock.ts`, `platformMock.ts`, all "等待 Track X 后端合并 / 开启契约预览" fallbacks across 40+ files) so UI always talks to live backend APIs and surfaces real errors honestly.
- Consolidate duplicated HTTP/auth/error handling across `api.ts`, `workbenchApi.ts`, and `platformApi.ts` onto a single shared `httpClient.ts` + clean domain API modules.
- **Hard Gate**: Net `-1,800+` lines of dead/mock bloat removed; full suite green; live browser E2E verifies all main tabs (`工作台`, `工具与生态`, `记忆与知识`, `设置与设备`) render cleanly with 0 console/page errors.

#### V4-02: Runtime Core Pipeline Decomposition
- Decompose 1,384-line `packages/runtime/src/runner.ts` into clean, testable pipeline modules (`prompt-assembler.ts`, `tool-dispatcher.ts`, `stream-consumer.ts`, `approval-gate.ts`, `compaction-bridge.ts`, `verification-loop.ts`), keeping `runner.ts <= 350` lines.
- Decompose 776-line `apps/server/src/agent-runner.ts` and 917-line `apps/server/src/routes/sessions.ts` into focused sub-modules (each `<= 400` lines).
- Add dedicated unit contract tests for each pipeline stage.
- **Hard Gate**: `runner.ts <= 350` lines; all 490+ tests + new pipeline unit tests green; `v3-regression` 5/5 PASS (KV prefix 100% identical).

#### V4-03: Multi-Provider Protocol Refactor & Edge-Case Hardening
- Decompose 1,120-line `packages/provider/src/client.ts` into dedicated adapter modules under `packages/provider/src/adapters/` (`openai-chat.ts`, `openai-responses.ts`, `anthropic.ts`, `local-discovery.ts`, `retry-policy.ts`, `capability-probe.ts`, `mock.ts`), each `<= 350` lines.
- Harden protocol fidelity: Anthropic explicit cache-control breakpoints & cache usage telemetry, OpenAI Responses fragmented tool-call & reasoning stream assembly, 429/529 Retry-After backoff, mid-stream truncation/error recovery, multimodal non-vision graceful fallback.
- **Hard Gate**: `>= 35` real local HTTP protocol edge-case tests green; `typecheck` / `test` / `build` green.

#### V4-04: Server Control Plane, SQLite Storage Refactor & Act 1 Release
- Decompose 1,168-line `apps/server/src/store.ts` into versioned SQLite schema migrations (`migrations.ts`) + focused domain repositories (`store-sessions.ts`, `store-providers.ts`, `store-approvals.ts`), keeping `store.ts <= 350` lines.
- Decompose 838-line `apps/server/src/app.ts` into bootstrap/DI, HTTP middleware, and graceful shutdown lifecycle modules (`app.ts <= 250` lines).
- Remove obsolete v1/legacy custom-tool compatibility bloat (`>= 80%` of legacy markers) from `plugin-bundle.ts` (1,049 lines) and `tool-manager.ts` (754 lines) while preserving clean DB upgrade safety & rollback tests.
- **Hard Gate**: Schema migration upgrade + restart read-back tests green; full suite green; **Act 1 Cloud (`1.15.153.41`) atomic deploy + live `v3-regression` 5/5 + Windows desktop package smoke verified**.

---

### Act 2: Flagship Coding & Autonomous Orchestration (`V4-05` – `V4-08`)

#### V4-05: Multi-Language Code-Intel 2.0 (LSP + Real AST Repo-Map)
- Upgrade `packages/code-intel`: auto-detect and manage language servers for TypeScript (`typescript-language-server` / TS server), Python (`pyright-langserver` / `pylsp`), Go (`gopls`), and Rust (`rust-analyzer`) with graceful degradation when a binary is absent.
- Add workspace symbol search (`lsp_workspace_symbols`) and hover type info (`lsp_hover`) gated behind `tool_search` (preserving Turn-1 core tools `<= 12` and schema tokens `<= 2,000`).
- Upgrade `repo_map` from naive regex to real AST symbol skeleton extraction (TypeScript Compiler API for TS/JS + structured symbol parsers for Python/Go/Rust) ranked by cross-file reference graph.
- **Hard Gate**: Real multi-file repository integration tests proving accurate AST repo-map, diagnostics, hover, and workspace symbols; Turn-1 schema budget gate PASS.

#### V4-06: Writable Multi-Agent Collaboration & Git Worktree Merge-Back
- Upgrade `packages/agents`: enable writable subagents to run in isolated Git worktrees, execute verification commands, generate structured diff summaries & patch artifacts, and safely merge back into the parent workspace with conflict detection and atomic rollback (never silently overwriting user changes).
- Support budget inheritance (step/token/wall-clock ceilings), scoped permission narrowing, and concurrent Fan-out / Fan-in orchestration across multiple roles.
- **Hard Gate**: Real Git repo E2E running 3 parallel writable subagents proving clean auto-merge on disjoint files + deterministic conflict detection & rollback on overlapping edits.

#### V4-07: Restart-Durable ReAct-DAG & Interactive Node Control
- Persist `packages/dag` execution graphs, edges, node inputs/outputs, and checkpoints into SQLite so an interrupted multi-node DAG resumes after server restart without re-running completed upstream nodes.
- Add per-node manual retry, skip, and artifact inspection APIs; upgrade frontend `TasksAgentsPane` with interactive DAG node status, elapsed time, upstream dependencies, and retry/inspect controls.
- **Hard Gate**: Real restart-recovery test verifying mid-DAG crash resumes with `upstream=1` execution count and only failed/pending downstream nodes re-executed; live browser E2E verifying DAG UI controls.

#### V4-08: Flagship Terminal CLI / Headless CI Toolchain & Act 2 Release
- Upgrade `apps/server/src/cli.ts` into a full-featured terminal CLI matching Claude Code / Codex CLI workflows:
  - `o-agent chat` (interactive streaming terminal session, collapsible tool trace summaries, interactive approval prompt);
  - `o-agent run` (stdin piping e.g. `git diff | o-agent run`, `--json`/`--jsonl` event stream, deterministic exit codes);
  - `o-agent resume <sessionId>`, `o-agent doctor`, `o-agent eval`, `o-agent plugins`, `o-agent mcp`, `o-agent memory`.
- **Hard Gate**: Real child-process E2E tests covering all CLI subcommands, stdin pipe, JSONL framing, and exit codes; **Act 2 Cloud (`1.15.153.41`) deploy + Windows desktop package smoke verified**.

---

### Act 3: Ecosystem Protocols, O-Memory V3 & Multimodal 2.0 (`V4-09` – `V4-12`)

#### V4-09: Full MCP Protocol & Zero-Downtime Plugin Hot-Swap
- Refactor 675-line `apps/server/src/mcp-manager.ts`: support stdio, Streamable HTTP, and SSE transports; exponential-backoff auto-reconnect on crash/disconnect; live Tool Schema hot-sync; MCP `resources` and `prompts` discovery and read/invoke primitives.
- Add graceful in-flight call draining during `PluginBundle` upgrade/rollback alongside atomic old-ticket revocation so concurrent tool executions never drop mid-upgrade.
- **Hard Gate**: Real local MCP child-process kill -> auto-reconnect -> resumed tool call test; concurrent plugin upgrade drain test with 0 dropped calls.

#### V4-10: Complete Bidirectional Streaming A2A Protocol
- Upgrade `packages/a2a` + `apps/server/src/routes/a2a.ts`: full A2A JSON-RPC + SSE streaming progress events, multi-turn `input-required` continuation, cascading task cancellation from caller to remote peer, structured Artifact transfer, peer health probes, and bearer token rotation.
- **Hard Gate**: Two live local O-Agent server instances acting as A2A peers completing streaming delegation, mid-task input resume, artifact return, and cancellation propagation end-to-end.

#### V4-11: O-Memory V3 (10K-Card Scale, Auto-Consolidation & Hybrid Retrieval)
- Upgrade `packages/wiki` & `apps/server/src/store-memory.ts`: background deduplication & contradiction detector creating reviewable conflict candidates against Active cards; Git-commit drift flagging for stale architectural facts; zero-external-dependency optional Embedding hybrid search (SQLite FTS5 BM25 + cosine RRF fusion stored inside SQLite).
- Expand `omemory-bench` with a **10,000-card real scale benchmark** asserting local retrieval `P95 <= 50ms`, zero cross-project leakage, and zero resurrection after delete.
- **Hard Gate**: 10,000-card SQLite benchmark `P95 <= 50ms` verified on real disk DB; auto-consolidation & conflict review E2E green.

#### V4-12: Browser & Multimodal 2.0 (Cloud-to-Local Relay, PDF/Table OCR, HAR) & Act 3 Release
- Wire cloud-to-local browser relay so a cloud O-Agent session can safely drive a user's authenticated local desktop browser over WS Node Relay (with explicit origin consent & disconnect abort).
- Upgrade `vision-bridge.ts` / OCR pipeline with multi-page PDF text + structured table extraction; add browser download capture, console/network HAR timeline export, and wire them into `VerificationGate`.
- **Hard Gate**: Real cloud-to-local WS relay driving Chromium screenshot & verification; real PDF + table extraction test; live browser E2E; **Act 3 Cloud (`1.15.153.41`) deploy + Windows desktop package smoke verified**.

---

### Act 4: Frontend Craft, Desktop Flagship, Security Red-Team & Chaos Release (`V4-13` – `V4-16`)

#### V4-13: Frontend Decomposition, 500-Message Performance & Desktop Flagship UX
- Decompose large frontend files (`useActiveSession.ts` 1,012 lines, `RuntimeBranchPane.tsx` 963 lines, `NotesPage.tsx` 794 lines, `ToolsPage.tsx` 740 lines) so every file is `<= 450` lines.
- Add virtualized/windowed message & large-diff rendering for 500+ message sessions and optimize Vite chunk splitting to reduce main `index-*.js` bundle size.
- Upgrade `apps/desktop/main.cjs`: embedded server crash auto-restart with exponential backoff, multi-workspace switcher, active-run quit guard, live tray status indicator, and offline update signature/SHA-256 verification UI.
- **Hard Gate**: Live browser E2E on a seeded 500-message session + large diff with 0 errors; desktop crash-recovery smoke test verified.

#### V4-14: 24/7 Cloud Operations, Observability & Delivery Reliability
- Upgrade `apps/server/src/plugins/async-tasks.ts` (821 lines) and `scheduler.ts`: timezone-aware Cron expressions, configurable misfire catchup policy after downtime, exponential retry queue + Dead-Letter Queue (DLQ) replay for IM/Webhook deliveries, Prometheus `/metrics` endpoint, and filterable structured audit log export.
- **Hard Gate**: Real webhook 500 fault -> retry backoff -> DLQ -> manual replay after recovery test; timezone Cron misfire test; `/metrics` format validation.

#### V4-15: Full-Stack Security Red-Team & Sandbox Defense-in-Depth
- Build a `>= 60`-case adversarial security red-team suite covering:
  - `packages/sandbox` AST bypass vectors (dynamic `import()`, `Proxy`, `Function` constructor, computed property access, prototype pollution);
  - Worker CPU infinite-loop & memory-bomb termination within SLA;
  - `HostResourceBroker` symlink escape & path traversal;
  - `web_fetch` SSRF, private/link-local/IPv6-mapped IP blocks, redirect-to-internal & DNS rebinding protection;
  - Plugin UI capability ticket scope enforcement & cross-plugin KV isolation;
  - IM webhook constant-time HMAC verification & concurrent replay storm resistance.
- Promote core security assertions into the permanent `v3-regression` suite.
- **Hard Gate**: `>= 60` red-team tests 100% blocked/passed; permanent regression suite updated and green.

#### V4-16: Chaos / Soak Stress Suite & Final V4.0 Production Release
- Build a real chaos & soak verification suite: 10 concurrent sessions hammering SQLite WAL writes, mid-stream SSE disconnect/reconnect resume, 30-cycle Chromium multi-tab open/close verifying zero zombie processes & bounded RSS memory, upgraded V4 regression suite passing 100%.
- Execute final cloud `1.15.153.41` atomic cutover + live Linux cloud V4 regression/soak check + final Windows desktop packaging (`O-Agent-Setup-x64.exe`) and smoke test.
- Seal Progress Ledger and tag `v4.0-production-ready`.
- **Hard Gate**: 600+ tests 0 failures, chaos suite 100% green, live cloud + desktop both verified end-to-end.

---

## 3. Progress Ledger

| Milestone | Status | Target Tag / Commit | Verification Summary | Cloud / Desktop Release |
|---|---|---|---|---|
| **Baseline (V3.6)** | Done | `v3.6-m6-regression-bundles` (`34d2b11`) | 490 passed / 0 failed, 0 TS errors, 16/16 build, Windows + Linux cloud `v3-regression` 5/5 PASS | Cloud `1.15.153.41` active (`index-7Qf_K0Zj.js`), Desktop `d9cc8ce` smoke-verified |
| **V4-01** | Done | `v4.1-hygiene-demock` (`7b76971`) | Pruned 19 stale worktrees & 28 merged branches; deleted `RightPanel.tsx`, `ChatComposer.tsx`, `contractMock.ts`, `platformMock.ts`; unified `httpClient.ts` with honest live error/retry UI; net **-2,636 lines** removed; web main chunk shrunk 415 kB -> 378 kB; live browser E2E across all 4 primary views PASS (0 errors, 0 mock banners) | - |
| **V4-02** | Done | `v4.2-runtime-pipeline` (`55a8027`) | `runner.ts` 1,384 -> 262 lines (9 pipeline modules), `agent-runner.ts` 776 -> 359 lines, `routes/sessions.ts` 917 -> 14 lines (5 route modules); 519 passed / 0 failed (+29 tests), 0 TS errors, 16/16 build; live `v3-regression` 5/5 PASS (`coreToolCount=11`, `schemaTokens=1493`, L1 prefix 100% identical) | - |
| **V4-03** | Done | `v4.3-provider-adapters` (`0b2d985`) | `packages/provider/src/client.ts` 1,120 -> 65 lines (9 protocol adapter modules, largest 250 lines); Anthropic `cache_control` breakpoints, OpenAI Responses streaming, `Retry-After` backoff; **65 new real HTTP protocol tests PASS** | - |
| **V4-04** | Done | `v4.4-act1-release` (`ab65c14`) | `store.ts` 1,168 -> 261 lines (versioned SQLite `schema_migrations` + 4 domain repos), `app.ts` 838 -> 100 lines, `plugin-bundle.ts` 1,049 -> 330 lines, `tool-manager.ts` 754 -> 377 lines, legacy compat markers cut 80.3%; **590 passed / 0 failed**, 0 TS errors, 16/16 build | Cloud `1.15.153.41` active (`index-BpDoqIvW.js`, backup `harness-2026-12-29T18-47-52.373Z.db`, live cloud `v3-regression` 5/5 PASS), Desktop `ab65c14` smoke-verified |
| **V4-05** | Done | `v4.5-code-intel-2` (`05f7f35`) | Rust/Python/Go/TS LSP discovery, `lsp_hover` + `lsp_workspace_symbols` over live stdio JSON-RPC (deferred via `tool_search`), TypeScript Compiler API AST `repoMap` + structured Python/Go/Rust outline + cross-file reference ranking; Turn-1 core tools 11/12 (`1,493` tokens) | - |
| **V4-06** | Done | `v4.6-multi-agents` (`87e3a3f`) | Binary-safe `TaskWorktree.mergeBack()` with dirty-target protection, conflict detection, symlink rejection & transactional rollback; parallel `runFanOutSubagents()` with inherited budgets & narrowed permissions; 10 real-Git integration tests; **607 passed / 0 failed**, 0 TS errors, 16/16 build | - |
| **V4-07** | Done | `v4.7-durable-dag` (`dd41aac`) | Durable SQLite `dag_node_runs` migration + lease-aware crash recovery (real crash test `A=1, B=1, C=2` skipping completed upstreams); `GET .../dag`, `POST .../retry`, `POST .../skip` endpoints + interactive `TasksAgentsPane` controls | - |
| **V4-08** | Done | `v4.8-act2-release` (`f9054b6`) | Modular flagship CLI (`cli.ts` + 6 subcommand modules): `chat` REPL, `run` stdin piping & JSONL streaming, `resume`, `doctor`, `eval`, `plugins`, `mcp`, `memory`; 9 real child-process CLI E2E tests; **622 passed / 0 failed**, 0 TS errors, 16/16 build | Cloud `1.15.153.41` active (`index-Co6geURt.js`, backup `harness-2026-12-29T19-21-12.833Z.db`, live Linux `cli.js doctor` & `v3-regression` 5/5 PASS), Desktop `f9054b6` smoke-verified |
| **V4-09** | Done | `v4.9-mcp-plugin-drain` (`c258fd5`) | `mcp-manager.ts` 675 -> 304 lines + `mcp-transports.ts`/`mcp-catalog.ts`/`mcp-config.ts`; stdio/HTTP/SSE auto-reconnect with backoff, `notifications/tools/list_changed` live hot-sync, resources/prompts routes; PluginBundle graceful in-flight draining (3 concurrent calls zero drop + atomic ticket revocation); 12 new tests PASS | - |
| **V4-10** | Done | `v4.10-a2a-streaming` (`1c360da`) | Full bidirectional A2A JSON-RPC + SSE streaming (`status-update`, `artifact-update` text/data parts), multi-turn `input-required` continuation, cascading cancel, health probe & encrypted Bearer token rotation; two live peer HTTP E2E tests PASS; **643 passed / 0 failed**, 0 TS errors, 16/16 build | - |
| **V4-11** | Done | `v4.11-omemory-v3` (`05c1c18`) | Pure-SQLite 128-dim local embeddings + FTS5 BM25 RRF hybrid retrieval; 10,000-card real disk benchmark **P50=2.41ms / P95=6.97ms**, 50/50 exact top-5, 0 cross-project leaks, 0 deleted-card resurrection; background auto-consolidation, contradiction queue & Git drift flagging | - |
| **V4-12** | Done | `v4.12-act3-release` (`e9f8552`) | Cloud-to-local authenticated WS browser relay with origin consent & disconnect abort; HAR 1.2 network timeline + session download capture; pure-Node multi-page PDF + structured table extraction with ToUnicode & scanned warning; **656 passed / 0 failed**, 0 TS errors, 16/16 build | Cloud `1.15.153.41` active (`index-Co6geURt.js`, backup `harness-2026-12-29T20-16-50.899Z.db`, live cloud `v3-regression` 5/5 PASS), Desktop `e9f8552` smoke-verified |
| **V4-13** | Done | `v4.13-frontend-desktop` (`f902381`) | `useActiveSession.ts` 1,019 -> 67 lines, `RuntimeBranchPane.tsx` 974 -> 173 lines, `NotesPage.tsx` 780 -> 310 lines, `ToolsPage.tsx` 730 -> 194 lines (all files <= 410 lines); Vite main chunk shrunk 379 kB -> **172.8 kB** (gzip 49.7 kB); live browser E2E verified 500-message progressive windowing (12 -> 24 DOM cards, 0 errors); desktop `supervisor.cjs`/`tray.cjs`/`update.cjs` smoke-verified; **667 passed / 0 failed** | Desktop `21de7e05` smoke-verified |
| **V4-14** | Done | `v4.14-cloud-ops` (`48f5534`) | Timezone-aware Cron (`Intl.DateTimeFormat`) + `skip`/`run_once`/`catch_up` misfire policy; durable SQLite `ops_delivery_dlq` retry backoff & manual replay; authenticated Prometheus `/api/v2/ops/metrics/prometheus` & redacted JSON/JSONL audit export; 7/7 real ops tests PASS | - |
| **V4-15** | Done | `v4.15-security-isolation` (`c37663d`) | **97/97 new defensive validation & isolation tests PASS** (33 AST sandbox, 8 worker CPU/memory quota & recovery, 15 broker path/symlink/secret, 21 `web_fetch` SSRF + 302 redirect validation, 13 UI ticket & cross-plugin KV isolation, 7 webhook HMAC & 10x concurrent replay deduplication); `v3-regression` 5/5 unchanged | - |
| **V4-16** | Done | `v4.0-production-ready` (`f4a41b3`) | Full-stack chaos & soak suite (`v4-16-chaos-soak.test.ts` 5/5 PASS: 10 concurrent sessions on disk SQLite WAL, mid-stream SSE disconnect/reconnect replay, 20 two-tab Chromium cycles with bounded RSS, 5 rapid stop/steer storms, live WAL backup & restart); **102 test files / 776 passed / 0 failed** (+286 tests vs V3.6), 0 TS errors, 16/16 build; Turn-1 core tools 11/12 (`1,493` tokens); main web bundle 415 kB -> **172.8 kB (-58.4%)** | Cloud `1.15.153.41` active (`index-CoHStgDL.js`, backup `harness-2026-12-29T23-43-58.316Z.db`, live Linux `cli.js doctor`, Prometheus `/metrics` & `v3-regression` 5/5 PASS), Desktop `f4a41b3` smoke-verified (`O-Agent-Setup-x64.exe`) |
