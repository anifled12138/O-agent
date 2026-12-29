# O-Agent V3 Long-Term Engineering Roadmap & Autonomous Execution Ledger

> Baseline: `v2/harness` @ `v3.0-thin-harness` (`de0e5ea`)
> Target Platforms: Windows Desktop (`@harness/desktop`) & Linux Cloud Unattended Server (`1.15.153.41` / `jump-myserver`)

---

## 1. Anti-Fantasy Engineering Principles (Must Enforce on Every Milestone)

1. **Evidence Over Invention**: Every feature or refactor MUST come from one of two real sources:
   - **Real Dogfooding Friction**: concrete bugs, slowness, confusing UX, or LLM loop failures observed when running real tasks inside O-Agent itself.
   - **Proven Reference Parity**: high-frequency workflows already battle-tested in production agents (Claude Code, OpenAI Codex App/CLI, Cursor, DeepSeek Harness `dsh`, Hermes Agent, `pi`).
2. **Thin-Harness Discipline**: Before adding any tool, UI panel, or config knob, first check what can be simplified, merged, or removed. Keep Turn-1 LLM core tools slim (`<= 12` core primitives + `tool_search`) and keep Prompt prefixes stable to protect KV Cache hit rate.
3. **One Source of Truth & Semantic Completion**: Follow [AGENTS.md](../AGENTS.md). Never mark a task done based on HTTP 2xx or mocks. Every milestone must pass full `typecheck`, `test`, `build`, and live no-mock end-to-end verification (browser and/or cloud server).
4. **Escalation Boundary**: Keep advancing autonomously through M1-M6. Stop and ask the user ONLY if encountering an irreversible external blocker (e.g., missing third-party credentials/secrets that cannot be tested locally, or a genuine high-stakes product direction trade-off).

---

## 2. Autonomous Execution & Cockpit Tools Quota Protocol

### 2.1 Multi-Agent Execution Model
- **Orchestrator & Frontend Owner (Antigravity)**: owns architecture review, reference research, `apps/web/**`, integration, live browser E2E verification, cloud deployment, and Windows desktop packaging.
- **Backend / Engine Worker (Codex CLI)**:
  - Binary: `C:\Users\lx\AppData\Local\OpenAI\Codex\bin\61932a3e1699bb65\codex.exe`
  - Model & Effort: `-m gpt-6.3-astra --effort high`
  - Isolation: always run Codex workers in dedicated `git worktree` directories under `D:\o-agent-wt\<track-name>` branched from `v2/harness`.
  - **Windows Worktree Cleanup Safety**: BEFORE removing any worktree directory, remove all nested `ReparsePoint` junctions under `node_modules` first. Never run `git worktree remove --force` on a worktree containing live junctions.

### 2.2 Cockpit Tools Auto-Switch & Sleep Loop
- Official CLI: `C:\Users\lx\AppData\Local\Cockpit Tools\cockpit-cli-bundled.exe`
- Pre-dispatch check:
  1. Confirm bridge health: `cockpit-cli-bundled.exe doctor --json` (`connected: true`).
  2. Query accounts & active binding: `list codex --json` and `account codex-status --json`.
  3. Refresh quota: `account quota codex <account_id> --refresh --json`.
- **Switch Trigger**: If the bound account has `hourly.remainingPercent <= 2` or `weekly.remainingPercent <= 2` (or Codex returns a quota/rate-limit failure):
  1. Refresh all saved Codex accounts via `account quota codex <id> --refresh --json`.
  2. Pick an eligible account with positive quota in both active windows.
  3. Execute `account switch codex <target_id> --json`.
  4. Verify via `account codex-status --json` (`boundAccountId === target_id`) before dispatching the next `codex exec`.
- **Dual-Exhaustion Sleep**: If ALL saved Codex accounts are exhausted in an active window:
  1. Compute the earliest `resetAt` Unix timestamp across eligible accounts and add a 60-second safety buffer.
  2. Schedule a one-shot timer (`schedule(DurationSeconds=...)`) and end the turn cleanly (0 token burn).
  3. On wakeup, refresh quotas via `--refresh --json`, switch to the recovered account, verify binding, and resume from the current checkpoint.

### 2.3 Verification, Git, Cloud & Desktop Release Cadence
- **Every Milestone (M1-M6)**:
  1. Run `npm run typecheck`, `npm test`, `npm run build` on `D:\agent-harness` (PowerShell `;` + `$LASTEXITCODE` checks).
  2. Run live no-mock verification matching the milestone's Hard Gate.
  3. Update the Progress Ledger in Section 4, commit cleanly, push to `origin/v2/harness`, and tag `v3.<N>-<slug>`.
- **Cloud Deploy & Desktop Package**:
  - Automatically deploy to `1.15.153.41` (`jump-myserver`, with online SQLite backup via `deploy/backup.mjs`, atomic swap, `systemctl` restart, `/api/v2/health` + bundle verification, automatic rollback on failure) and package Windows desktop (`npm --workspace @harness/desktop run package` with smoke verification) at **M1, M2, M5, M6** (and any other milestone touching server startup, DB schema, or desktop runtime).

---

## 3. Milestones (M1-M6)

### M1: Core Coding & Conversation Dogfooding Polish
- **Reference Benchmark**: Claude Code / OpenAI Codex CLI
- **Objective**: Dogfood O-Agent on 3 real coding tasks (bug fix, small feature, failing-test self-repair) in a real sandbox repo to uncover and fix genuine daily-driver friction:
  - Large-file edit accuracy and diff readability (`edit_file` / `apply_patch` failure messages & recovery);
  - Command output streaming, truncation clarity, and long-running process handling (`run_command` / `manage_process`);
  - Interruption, steering/follow-up queue, pause/resume (`lastPauseReason`), and post-compaction continuity (`[工作现场回填]`);
  - Workbench Diff Review usability (hunk readability, file switching, one-click revert/apply, zero UI jitter).
- **Hard Verification Gate**:
  - Full `typecheck` / `test` / `build` green;
  - Live no-mock run of 3 real end-to-end coding tasks through O-Agent runtime + browser UI verification with 0 console errors, accurate diff inspection, and clean recovery/resume;
  - Deploy to `1.15.153.41` and package Windows desktop.

### M2: End-to-End Browser + Vision + VerificationGate Closed Loop
- **Reference Benchmark**: Claude Computer/Browser Use / Devin-style self-verifying loop
- **Objective**: Close the signature end-to-end loop cleanly without bloat:
  `Requirement -> Verification Contract -> Code -> Start App -> Multi-Tab Persistent Browser Automation -> Screenshot -> Vision Model / OCR Analysis -> Autonomous Fix -> VerificationGate Pass`
  - Connect browser screenshots directly into the vision bridge (standalone vision model configuration + OCR fallback with engine/language config);
  - Wire browser test assertions / visual checks cleanly into `VerificationGate`;
  - Add multi-tab management, controlled cross-origin handling, and persistent browser profile/login state;
  - Verify headless Linux browser automation live on cloud server `1.15.153.41`.
- **Hard Verification Gate**:
  - Live no-mock demo on a real local web app with a deliberately injected UI/interaction bug: O-Agent launches the app, inspects via browser + screenshot/vision, diagnoses and fixes the bug, re-verifies, and passes `VerificationGate`;
  - Live headless browser smoke test passes on `1.15.153.41`;
  - Deploy to `1.15.153.41` and package Windows desktop.

### M3: Multi-Provider Model Capability Probing & Reasoning UX
- **Reference Benchmark**: OpenAI Codex App / Cursor
- **Objective**: Eliminate stale hardcoded model assumptions across cloud & local providers:
  - Active capability probing & clean adapter parity for Ollama, LM Studio, vLLM, OpenAI, Anthropic, DeepSeek, Gemini, and OpenAI-compatible gateways (context window, max output, vision support, reasoning effort support, prompt caching metrics);
  - Context budget 3-tier presets (Economy / Balanced / Performance) wired end-to-end from UI to runtime;
  - Slash `/compact` command UX in composer with configurable compaction ratio and visible pre/post token savings;
  - Optional complexity-aware reasoning effort recommendation (never silently overriding explicit user selection).
- **Hard Verification Gate**:
  - Automated contract + integration tests covering provider probing, local server adapters, reasoning effort pass-through, and `/compact` persistence;
  - Live browser E2E verifying UI controls match exact backend request payloads with 0 drift.

### M4: Practical Subagents & Smart ReAct-DAG Routing
- **Reference Benchmark**: Codex Multi-Agent / Claude Code Subagents
- **Objective**: Make multi-agent & DAG execution genuinely useful instead of decorative:
  - Smart routing policy: keep simple single-track requests on `react-linear`, and automatically engage subagents or `react-dag` for genuinely parallelizable multi-part work (e.g., cheap/fast model subagents for codebase/web research, strong model for scoped edits);
  - Preserve orchestrator KV Cache prefix stability (append-only orchestrator results + isolated short-context node execution + minimal invalidation closure on partial node failure);
  - Clear workbench UI visibility for active subagents / DAG node states, logs, cancellation, and user takeover.
- **Hard Verification Gate**:
  - Integration + live E2E test proving a multi-node DAG recovers from a single failing node WITHOUT re-running already succeeded upstream nodes;
  - Live UI verification showing real-time subagent/DAG progress and clean cancellation.

### M5: 24/7 Cloud Unattended Reliability, IM Control & Cross-Device Relay
- **Reference Benchmark**: Hermes Agent / Remote Coding Agents
- **Objective**: Harden unattended operation on Linux Cloud (`1.15.153.41`) and seamless cloud-to-desktop collaboration:
  - Process crash / systemd restart recovery for in-flight runs and checkpoints (verified live on `1.15.153.41`);
  - Hardened IM adapters (Feishu / Telegram / WeCom): remote task dispatch, live progress updates, interactive approval buttons, and security signature checks;
  - Live WebSocket Node Relay verification: Cloud Agent securely dispatching local workspace/browser actions to connected Windows Desktop node with disconnect/reconnect resilience;
  - Desktop startup speed, memory footprint, and smooth update check against `windows-update.json`.
- **Hard Verification Gate**:
  - Live restart-recovery test on `1.15.153.41` proving durable session/checkpoint survival;
  - Automated + live WS relay E2E between server and node client;
  - Fresh cloud cutover + Windows desktop installer package verified end-to-end.

### M6: Continuous Quantitative Regression Suite & Real PluginBundle Showcase
- **Reference Benchmark**: Engineering Eval Harness (O-Memory-Bench + Coding/Browser Eval)
- **Objective**: Lock in quality permanently so future changes cannot regress thin-harness wins:
  - Unified regression runner tracking: coding fix pass rate, browser E2E loop pass rate, O-Memory V2 benchmark (`>= 95%`), Turn-1 schema token budget (`<= 2,000` tokens), and KV Cache hit rate stability;
  - Author 2-3 genuinely useful official `PluginBundle` examples (e.g., Local Service Health & Log Monitor UI plugin, GitHub/Git PR Review Helper, Configurable OCR/Vision Bridge) to prove zero-restart hot-mount, version upgrade, rollback, and uninstall end-to-end.
- **Hard Verification Gate**:
  - Full benchmark report generated and archived with all targets passing;
  - Live browser E2E installing, hot-mounting, upgrading, rolling back, and uninstalling sample `PluginBundle` packages without restarting the server;
  - Final cloud cutover + Windows desktop release build.

---

## 4. Progress Ledger

| Milestone | Status | Target Tag / Commit | Verification Summary | Cloud / Desktop Release |
|---|---|---|---|---|
| **Baseline (V3.0)** | Done | `v3.0-thin-harness` (`de0e5ea`) | 430 passed / 0 failed, 0 TS errors, 16/16 build, live browser E2E PASS, O-Memory-Bench 10/10 | Cloud `1.15.153.41` active (`index-BagTgFO9.js`), Desktop `de0e5ea` packaged & smoke-verified |
| **M1** | Done | `v3.1-m1-coding-polish` (`29545b8`) | 445 passed / 0 failed, 0 TS errors, 16/16 build, 3-task real git dogfooding PASS, live browser Diff Review E2E PASS (0 errors) | Cloud `1.15.153.41` active (`index-T6o6KCR4.js`, backup verified), Desktop `29545b8` packaged & smoke-verified |
| **M2** | Done | `v3.2-m2-browser-vision` (`5ab91c4`) | 450 passed / 0 failed, 0 TS errors, 16/16 build, 5 real Chromium self-repair + vision/OCR + multi-tab/persistent tests PASS, live browser & OCR UI E2E PASS (0 errors), live Linux headless Chromium smoke PASS on `1.15.153.41` | Cloud `1.15.153.41` active (`index-D56xzbHd.js`, Playwright Chromium installed & verified), Desktop `5ab91c4` packaged & smoke-verified |
| **M3** | Done | `v3.3-m3-provider-probing` | 464 passed / 0 failed, 0 TS errors, 16/16 build, 14 real-HTTP provider probing & persistence tests PASS, live browser E2E PASS (vLLM 131K discovery, full capability probe + sync, advisory reasoning effort, 3-tier presets persistence across reload, 0 errors) | Optional (deferred to M5 release) |
| **M4** | Done | `v3.4-m4-subagents-dag` | 479 passed / 0 failed, 0 TS errors, 16/16 build, 15 M4 tests PASS (A=1/B=1/C=2 partial recovery without upstream re-run, KV prefix stability, live subagent cancel), live browser E2E PASS (DAG progress card + live subagent cancel persisted across reload, 0 errors) | Optional (deferred to M5 release) |
| **M5** | Done | `v3.5-m5-cloud-im-relay` (`0ccc910`) | 486 passed / 0 failed, 0 TS errors, 16/16 build, 7 M5 tests PASS (live WS relay disconnect/reconnect + sessionId tool exec, SQLite crash recovery, Feishu/Telegram/WeCom verified inbound + one-time approval callbacks), live `systemd` restart-recovery PASS on `1.15.153.41` | Cloud `1.15.153.41` active (`index-CYfcrtJh.js`, backup verified), Desktop `0ccc910` packaged & smoke-verified |
| **M6** | Done | `v3.6-m6-regression-bundles` (`d9cc8ce`) | 490 passed / 0 failed, 0 TS errors, 16/16 build, V3 5-gate regression 5/5 (100%) verified both locally (Windows) and live on Linux cloud (`coreToolCount=11`, `schemaTokens=1493`, O-Memory 10/10, Chromium self-repair PASS, L1 prefix 100% identical across L2 recalls), live browser E2E zero-restart PluginBundle import / hot UI panel / upgrade 1.1.0 / rollback 1.0.0 / uninstall PASS (0 errors) | Cloud `1.15.153.41` active (`index-7Qf_K0Zj.js`, backup `harness-2026-12-29T15-57-53.867Z.db`, live cloud `v3-regression` 5/5 PASS), Desktop `d9cc8ce` packaged & smoke-verified (`O-Agent-Setup-x64.exe`) |
