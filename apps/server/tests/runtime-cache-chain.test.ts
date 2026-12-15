import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HttpModelClient, MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { evaluateToolApproval } from '../src/approval.js';
import { runRealAgentTurn } from '../src/agent-runner.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Batch 2: Prompt Cache Stability, Multi-Provider Client & True Event Hash Chain', () => {
  it('keeps tool message prefix strictly append-only across >5 steps and slims render_ui payload sent to LLM', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagent-cache-'));
    const server = new HarnessServerApp({
      dataDir: dir,
      runtimeId: 'test_cache',
      runtimeName: 'Cache Test',
      runtimeKind: 'local',
      masterSecret: 'test-secret',
    });
    await server.init();
    try {
      const wsDir = path.join(dir, 'ws');
      await fs.mkdir(wsDir, { recursive: true });
      await fs.writeFile(path.join(wsDir, 'big.txt'), 'A'.repeat(3000), 'utf8');

      const session = {
        id: 'sess_cache_1',
        title: 'Cache Test',
        providerId: null,
        model: 'mock',
        executionNodeId: 'test_cache',
        workspaceDir: wsDir,
        permissionProfile: 'workspace_auto' as const,
        status: 'idle' as const,
        planSteps: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      server.store.saveSession(session);

      const seenFirstToolContents: string[] = [];
      let sawRenderUiToolResult = '';
      const hugeHtml = `<div>${'X'.repeat(8000)}</div>`;

      const mockClient = new MockModelClient((req, idx) => {
        const toolMsgs = req.messages.filter((m) => m.role === 'tool');
        if (toolMsgs.length > 0) {
          seenFirstToolContents.push(toolMsgs[0].content);
        }
        const renderResult = toolMsgs.find((m) => m.toolName === 'render_ui');
        if (renderResult) {
          sawRenderUiToolResult = renderResult.content;
        }

        if (idx < 5) {
          return {
            content: '',
            reasoning: `step-${idx}-thinking`,
            toolCalls: [{ id: `tc_${idx}`, name: 'read_file', arguments: { path: 'big.txt' } }],
            usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 80, totalTokens: 120 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 5,
          };
        }
        if (idx === 5) {
          return {
            content: '',
            toolCalls: [{ id: 'tc_ui', name: 'render_ui', arguments: { title: 'Chart', html: hugeHtml } }],
            usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 80, totalTokens: 120 },
            finishReason: 'tool_calls',
            model: 'mock',
            latencyMs: 5,
          };
        }
        return {
          content: 'All done!',
          toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 80, totalTokens: 120 },
          finishReason: 'stop',
          model: 'mock',
          latencyMs: 5,
        };
      });

      const msg = await runRealAgentTurn({
        session,
        userContent: 'Read big.txt 5 times then render UI',
        modelClient: mockClient,
        kernel: server.kernel,
        bootstrap: server.bootstrap,
        toolManager: server.toolManager,
        approvalBroker: server.approvalBroker,
        uiArtifactsEnabled: true,
        store: server.store,
        signal: new AbortController().signal,
        emit: () => {},
      });

      // First tool result must stay 100% immutable across steps 1..6 (never mutated in-place!)
      expect(seenFirstToolContents.length).toBeGreaterThanOrEqual(5);
      for (const c of seenFirstToolContents) {
        expect(c).toBe(seenFirstToolContents[0]);
      }

      // render_ui must send compact ack (< 300 chars) to LLM while preserving full HTML in trace.output for UI!
      expect(sawRenderUiToolResult.length).toBeLessThan(300);
      expect(sawRenderUiToolResult).toContain('"rendered":true');
      const uiTrace = msg.toolCalls.find((t) => t.name === 'render_ui');
      expect((uiTrace?.output as { uiArtifact?: { html: string } })?.uiArtifact?.html).toBe(hugeHtml);
    } finally {
      await server.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('maintains cryptographic prefix_hash chain across restarts and detects mid-chain deletion', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oagent-chain-'));
    try {
      const s1 = new HarnessServerApp({
        dataDir: dir,
        runtimeId: 'rt_chain',
        runtimeName: 'Chain 1',
        runtimeKind: 'local',
        masterSecret: 'secret-1',
      });
      await s1.init();
      s1.kernel.events.append({ taskId: 'task_A', kind: 'task.created', payload: { step: 1 } });
      s1.kernel.events.append({ taskId: 'task_A', kind: 'turn.tool.result', payload: { step: 2 } });
      expect(s1.store.verifyEventChain().valid).toBe(true);
      await s1.shutdown();

      // Restart on same DB: new events must chain onto the persisted tail!
      const s2 = new HarnessServerApp({
        dataDir: dir,
        runtimeId: 'rt_chain',
        runtimeName: 'Chain 2',
        runtimeKind: 'local',
        masterSecret: 'secret-1',
      });
      await s2.init();
      s2.kernel.events.append({ taskId: 'task_A', kind: 'task.completed', payload: { step: 3 } });
      const checkOk = s2.store.verifyEventChain();
      expect(checkOk.valid).toBe(true);
      expect(checkOk.totalEvents).toBeGreaterThanOrEqual(3);

      // Tamper test: delete the middle event -> parentEventId chain MUST detect breakage!
      const evts = s2.store.listEvents({ taskId: 'task_A', limit: 10 });
      const middleId = evts[1].id;
      await s2.shutdown();

      const rawDb = new DatabaseSync(path.join(dir, 'harness.db'));
      rawDb.prepare('DELETE FROM events WHERE id = ?').run(middleId);
      rawDb.close();

      const s3 = new HarnessServerApp({
        dataDir: dir,
        runtimeId: 'rt_chain',
        runtimeName: 'Chain 3',
        runtimeKind: 'local',
        masterSecret: 'secret-1',
      });
      await s3.init();
      const checkBroken = s3.store.verifyEventChain();
      expect(checkBroken.valid).toBe(false);
      expect(checkBroken.brokenEventId).toBe(evts[2].id);
      await s3.shutdown();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('merges consecutive Anthropic tool_result messages, attaches cache_control, and retries OpenAI 429', async () => {
    let capturedAnthropicBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (_url, init) => {
      capturedAnthropicBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: 'claude-3-7-sonnet',
          stop_reason: 'max_tokens',
          content: [{ type: 'text', text: 'Truncated output' }],
          usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 40 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const anthropic = new HttpModelClient({
      id: 'p_ant',
      name: 'Anthropic',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-7-sonnet',
      apiKey: 'sk-ant',
      contextWindow: 200000,
    });

    const antRes = await anthropic.complete({
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'Run two tools' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 't1', name: 'a', arguments: {} },
            { id: 't2', name: 'b', arguments: {} },
          ],
        },
        { role: 'tool', toolCallId: 't1', toolName: 'a', content: '{"ok":1}' },
        { role: 'tool', toolCallId: 't2', toolName: 'b', content: '{"ok":2}' },
      ],
    });
    expect(antRes.finishReason).toBe('length');
    const antMsgs = (capturedAnthropicBody as unknown as { messages: Array<{ role: string; content: unknown }> }).messages;
    // Consecutive tool results MUST be merged into a single user message with 2 tool_result blocks!
    const lastMsg = antMsgs[antMsgs.length - 1];
    expect(lastMsg.role).toBe('user');
    expect(Array.isArray(lastMsg.content)).toBe(true);
    expect((lastMsg.content as unknown[]).length).toBe(2);
    expect(Array.isArray((capturedAnthropicBody as unknown as { system: unknown }).system)).toBe(true);

    // OpenAI/DeepSeek 429 retry + reasoning_content echo
    let attempts = 0;
    let capturedOpenAiBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (_url, init) => {
      attempts++;
      capturedOpenAiBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      return new Response(
        JSON.stringify({
          model: 'deepseek-reasoner',
          choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 8, total_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const ds = new HttpModelClient({
      id: 'p_ds',
      name: 'DeepSeek',
      kind: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      apiKey: 'sk-ds',
      contextWindow: 128000,
    });
    const dsRes = await ds.complete({
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: '',
          reasoning: 'deep thought',
          toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } }],
        },
        { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'ok' },
      ],
    });
    expect(attempts).toBe(2);
    expect(dsRes.content).toBe('OK');
    const sentMsgs = (capturedOpenAiBody as unknown as { messages: Array<{ reasoning_content?: string }> }).messages;
    expect(sentMsgs[1].reasoning_content).toBe('deep thought');
  });

  it('requires user approval when modifying an L3 tool source code or promoting L2 to L3 even without permissions arg', () => {
    expect(
      evaluateToolApproval('workspace_auto', 'update_tool', { nameOrId: 'my_l3', sourceCode: '() => ({})' }, 'L3_RELEASE')
        .requiresApproval,
    ).toBe(true);
    expect(
      evaluateToolApproval('workspace_auto', 'promote_tool', { nameOrId: 'my_l2' }, 'L2_CAPSULE').requiresApproval,
    ).toBe(true);
    expect(
      evaluateToolApproval('workspace_auto', 'update_tool', { nameOrId: 'my_l1', sourceCode: '() => ({})' }, 'L1_FRAGMENT')
        .requiresApproval,
    ).toBe(false);
  });
});
