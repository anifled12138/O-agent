import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CODE_INTEL_PACKAGE_VERSION } from '@harness/code-intel';
import { AGENTS_PACKAGE_VERSION } from '@harness/agents';
import { A2A_PACKAGE_VERSION } from '@harness/a2a';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import {
  runRealAgentTurn,
  type CustomSubagentDispatcher,
  type PromptContributor,
} from '../src/agent-runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('Phase 0 decoupled architecture guardrails', () => {
  it('keeps packages/protocol/src/api/* 100% browser-safe with zero node:* imports', async () => {
    const apiDir = path.join(REPO_ROOT, 'packages', 'protocol', 'src', 'api');
    const files = (await fs.readdir(apiDir)).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const file of files) {
      const content = await fs.readFile(path.join(apiDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"]node:/);
      expect(content).not.toMatch(/from\s+['"]\.\.\/crypto/);
    }
  });

  it('resolves scaffolded workspace packages and pre-wired server/store slots', async () => {
    expect(CODE_INTEL_PACKAGE_VERSION).toBe('2.0.0');
    expect(AGENTS_PACKAGE_VERSION).toBe('2.0.0');
    expect(A2A_PACKAGE_VERSION).toBe('2.0.0');

    const srv = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'test_phase0',
      runtimeName: 'Phase0 Test',
      runtimeKind: 'local',
      masterSecret: 'phase0-test-secret-key-32bytes-min',
    });
    await srv.init({ readOnly: true, resumeInbox: false });

    try {
      expect(srv.store.git.db).toBe(srv.store.getRawDb());
      expect(srv.store.agents.db).toBe(srv.store.getRawDb());
      expect(srv.store.memory.db).toBe(srv.store.getRawDb());
      expect(srv.store.a2a.db).toBe(srv.store.getRawDb());

      // Verify modular routes across domains remain intact
      for (const route of [
        '/api/v2/health',
        '/api/v2/nodes',
        '/api/v2/providers',
        '/api/v2/sessions',
        '/api/v2/plugins',
        '/api/v2/tools',
        '/api/v2/notes',
        '/api/v2/mcp/servers',
        '/api/v2/automations',
        '/api/v2/events',
      ]) {
        const res = await srv.app.request(route);
        expect(res.status, `GET ${route} should succeed`).toBe(200);
      }
    } finally {
      await srv.shutdown();
    }
  });

  it('honors kernel prompt.contributor.* and agents.runner extension slots without touching agent-runner', async () => {
    const srv = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'test_phase0_slots',
      runtimeName: 'Phase0 Slots',
      runtimeKind: 'local',
      masterSecret: 'phase0-test-secret-key-32bytes-min',
    });
    await srv.init({ readOnly: true, resumeInbox: false });

    const seenTurnPrompts: string[] = [];
    let customSubagentInvoked = false;

    const extScope = srv.kernel.rootScope.fork('test-phase0-ext');
    srv.kernel.provideService<PromptContributor>(
      extScope,
      'prompt.contributor.memory',
      () => '## 扩展长期记忆\n- 偏好简洁 TypeScript',
    );
    srv.kernel.provideService<CustomSubagentDispatcher>(extScope, 'agents.runner', async (ctx) => {
      customSubagentInvoked = true;
      return {
        output: { ok: true, mode: 'writable_worktree', role: ctx.args.role },
        summary: '自定义多代理槽位已生效',
      };
    });

    try {
      const createRes = await srv.app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Slot Check' }),
      });
      const { session } = (await createRes.json()) as { session: ReturnType<typeof srv.store.getSession> };
      expect(session).toBeTruthy();

      const mockClient = new MockModelClient((req, idx) => {
        const sys = req.messages.find((m) => m.role === 'system')?.content ?? '';
        expect(sys).not.toContain('扩展长期记忆');
        seenTurnPrompts.push(req.messages.find(m => m.role === 'user')?.content ?? '');
        if (idx === 0) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc_sub_1',
                name: 'spawn_subagent',
                arguments: { role: 'implementer', task: 'verify slot' },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 60 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 1,
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 60 },
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 1,
        };
      });

      const out = await runRealAgentTurn({
        session: session!,
        userContent: 'test extension slots',
        modelClient: mockClient,
        kernel: srv.kernel,
        bootstrap: srv.bootstrap,
        toolManager: srv.toolManager,
        branchManager: srv.branchManager,
        scheduler: srv.scheduler,
        approvalBroker: srv.approvalBroker,
        interactionBroker: srv.interactionBroker,
        store: srv.store,
        signal: new AbortController().signal,
        emit: () => {},
      });

      expect(seenTurnPrompts[0]).toContain('## 扩展长期记忆');
      expect(seenTurnPrompts[0]).toContain('偏好简洁 TypeScript');
      expect(customSubagentInvoked).toBe(true);
      expect(out.content).toBe('done');
    } finally {
      await extScope.dispose();
      await srv.shutdown();
    }
  });
});
