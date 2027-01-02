import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { HarnessServerApp } from '../src/app.js';

describe('O-Agent Real Session & Workspace E2E API', () => {
  it('creates session, streams real chat reply, manages workspace files, rewinds checkpoints, and creates tools', async () => {
    const server = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'node_local_test',
      runtimeName: 'Test Runtime',
      runtimeKind: 'local',
      masterSecret: 'test-secret',
    });
    await server.init();

    // Register a deterministic test provider (real HTTP providers work identically)
    const provRes = await server.app.request('/api/v2/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Provider',
        kind: 'mock',
        baseUrl: 'mock://test',
        model: 'test-model',
        enabledModels: ['test-model', 'test-reasoner'],
        isDefault: true,
      }),
    });
    expect(provRes.status).toBe(200);
    const { provider } = (await provRes.json()) as { provider: { id: string; enabledModels: string[] } };
    expect(provider.enabledModels).toEqual(['test-model', 'test-reasoner']);

    // Fetch models & edit existing provider models without re-sending key
    const fetchModelsRes = await server.app.request('/api/v2/providers/fetch-models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: provider.id }),
    });
    expect(fetchModelsRes.status).toBe(200);
    const fetched = (await fetchModelsRes.json()) as { models: string[] };
    expect(fetched.models).toContain('mock-model-v1');

    // Edit existing provider: update per-model metadata, rename a model ID, and verify preservation on re-fetch
    const editProvRes = await server.app.request(`/api/v2/providers/${provider.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Provider Renamed',
        model: 'custom-v2',
        models: [
          {
            id: 'custom-v2',
            displayName: 'My Renamed Reasoner',
            enabled: true,
            contextWindow: 200000,
            supportsVision: true,
            supportsReasoning: true,
          },
          {
            id: 'test-model',
            enabled: false,
            contextWindow: 128000,
            supportsVision: false,
          },
        ],
        renamedModels: [{ from: 'test-reasoner', to: 'custom-v2' }],
      }),
    });
    expect(editProvRes.status).toBe(200);
    const edited = (await editProvRes.json()) as {
      provider: {
        name: string;
        model: string;
        enabledModels: string[];
        models: Array<{ id: string; displayName?: string; contextWindow: number; supportsVision: boolean }>;
      };
    };
    expect(edited.provider.name).toBe('Test Provider Renamed');
    expect(edited.provider.model).toBe('custom-v2');
    expect(edited.provider.enabledModels).toEqual(['custom-v2']);
    expect(edited.provider.models[0].displayName).toBe('My Renamed Reasoner');
    expect(edited.provider.models[0].contextWindow).toBe(200000);
    expect(edited.provider.models[0].supportsVision).toBe(true);

    // Re-fetching remote models MUST preserve user's custom alias & settings while appending newly discovered ones
    const refetchRes = await server.app.request('/api/v2/providers/fetch-models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: provider.id }),
    });
    expect(refetchRes.status).toBe(200);
    const refetched = (await refetchRes.json()) as {
      modelOptions: Array<{ id: string; displayName?: string; enabled: boolean }>;
    };
    expect(refetched.modelOptions.find((m) => m.id === 'custom-v2')?.displayName).toBe('My Renamed Reasoner');
    expect(refetched.modelOptions.some((m) => m.id === 'mock-model-v1')).toBe(true);

    // Save and read back global enabled model order
    const orderKey = `${provider.id}::custom-v2`;
    const orderRes = await server.app.request('/api/v2/models/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: [orderKey] }),
    });
    expect(orderRes.status).toBe(200);
    const listProvRes = await server.app.request('/api/v2/providers');
    const listProvData = (await listProvRes.json()) as { modelOrder: string[] };
    expect(listProvData.modelOrder).toEqual([orderKey]);

    // 1. Create a real session
    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '测试会话' }),
    });
    expect(sessRes.status).toBe(200);
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };

    // 2. Write a file in workspace & verify workspace file browser + preview
    await fs.writeFile(path.join(session.workspaceDir, 'hello.txt'), 'v1-content', 'utf8');
    const filesRes = await server.app.request(`/api/v2/sessions/${session.id}/files`);
    const filesData = (await filesRes.json()) as { files: Array<{ path: string }> };
    expect(filesData.files.some((f) => f.path === 'hello.txt')).toBe(true);

    // An answer-only mock will not edit the workspace. Request real file acceptance
    // so this rewind test exercises the delivery checkpoint, including the 409 guard.
    server.acceptanceContract.upsertContract(session.id, { goal: '检查工作区', requiredFiles: ['hello.txt'] });
    const chatRes = await server.app.request(`/api/v2/sessions/${session.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '帮我检查一下工作区' }),
    });
    expect(chatRes.status).toBe(200);
    const sseText = await chatRes.text();
    expect(sseText).toContain('event: done');
    expect(sseText).toContain('event: checkpoint');

    // External unrecorded user edit MUST be protected with HTTP 409 Conflict!
    await fs.writeFile(path.join(session.workspaceDir, 'hello.txt'), 'user-external-edit', 'utf8');
    const detailRes = await server.app.request(`/api/v2/sessions/${session.id}`);
    const { messages } = (await detailRes.json()) as { messages: Array<{ id: string; role: string }> };
    expect(messages).toHaveLength(2);

    const conflictRewind = await server.app.request(`/api/v2/sessions/${session.id}/rewind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: messages[1].id }),
    });
    expect(conflictRewind.status).toBe(409);
    expect(await fs.readFile(path.join(session.workspaceDir, 'hello.txt'), 'utf8')).toBe('user-external-edit');

    // Recorded agent postimage rewinds cleanly to pre-turn checkpoint!
    await fs.writeFile(path.join(session.workspaceDir, 'hello.txt'), 'agent-mutated', 'utf8');
    const liveSess = server.store.getSession(session.id)!;
    liveSess.lastWorkspaceManifest = await server.store.workspace.cas.capture(session.workspaceDir);
    server.store.saveSession(liveSess);

    const rewindRes = await server.app.request(`/api/v2/sessions/${session.id}/rewind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: messages[1].id }),
    });
    expect(rewindRes.status).toBe(200);
    expect(await fs.readFile(path.join(session.workspaceDir, 'hello.txt'), 'utf8')).toBe('v1-content');

    // 4. Create & promote a real custom tool
    const toolRes = await server.app.request('/api/v2/tools/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'word_counter',
        description: 'Count words in text',
        sourceCode: `(input) => ({ words: String(input.text || '').trim().split(/\\s+/).filter(Boolean).length })`,
        sampleInput: { text: 'hello agent harness' },
      }),
    });
    expect(toolRes.status).toBe(200);
    const toolData = (await toolRes.json()) as { tool: { id: string }; sampleOutput: { words: number } };
    expect(toolData.sampleOutput.words).toBe(3);

    const promRes = await server.app.request(`/api/v2/tools/${toolData.tool.id}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assertions: [
          { input: { text: 'hello agent harness' }, expected: { words: 3 } },
          { input: { text: 'single' }, expected: { words: 1 } },
        ],
      }),
    });
    expect(promRes.status).toBe(200);

    // 5. Real session handoff clones messages + workspace files
    const handoffRes = await server.app.request(`/api/v2/sessions/${session.id}/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(handoffRes.status).toBe(200);
    const handoffData = (await handoffRes.json()) as { ok: boolean; fileCount: number };
    expect(handoffData.ok).toBe(true);
    expect(handoffData.fileCount).toBeGreaterThanOrEqual(1);

    await fs.rm(session.workspaceDir, { recursive: true, force: true });
    await server.shutdown();
  });
});
