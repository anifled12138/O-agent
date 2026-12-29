import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

describe('Phase 1 merged tracks end-to-end route integration', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mounts all Track 2-7 plugins and serves every live workbenchApi contract route', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'o-agent-p1-int-'));
    tempDirs.push(dataDir);
    const token = 'phase1-integration-secret-token-32chars';
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'local_int',
      runtimeName: 'Integration Node',
      runtimeKind: 'local',
      authToken: token,
      masterSecret: 'phase1-master-secret-key-32-characters',
    });
    await server.init();

    try {
      // 1. All Track 2-6 extension plugins are registered and active
      const pluginsRes = await server.app.request('/api/v2/plugins', { headers: authHeaders });
      expect(pluginsRes.status).toBe(200);
      const { plugins } = (await pluginsRes.json()) as { plugins: Array<{ id: string; enabled: boolean }> };
      for (const expectedId of ['core:git', 'core:lsp', 'core:patch', 'core:subagent', 'core:memory', 'core:a2a-client']) {
        expect(plugins.find((p) => p.id === expectedId)?.enabled).toBe(true);
      }

      // 2. Track 3: Subagent roles CRUD + persistence
      const rolesRes = await server.app.request('/api/v2/agents/roles', { headers: authHeaders });
      expect(rolesRes.status).toBe(200);
      const { roles } = (await rolesRes.json()) as { roles: Array<{ id: string }> };
      expect(roles.length).toBeGreaterThanOrEqual(4);

      const createRoleRes = await server.app.request('/api/v2/agents/roles', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'role_auditor',
          name: '安全审计',
          description: '只读审计代码安全性',
          mode: 'read_only',
          systemPrompt: '仅做只读安全审查',
          allowedTools: ['read_file', 'grep_search'],
          maxSteps: 6,
          timeoutMs: 60000,
        }),
      });
      expect(createRoleRes.status).toBe(201);
      const updateRoleRes = await server.app.request('/api/v2/agents/roles/role_auditor', {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ name: '安全审计 v2' }),
      });
      expect(updateRoleRes.status).toBe(200);
      expect(((await updateRoleRes.json()) as { role: { name: string } }).role.name).toBe('安全审计 v2');
      const delRoleRes = await server.app.request('/api/v2/agents/roles/role_auditor', {
        method: 'DELETE',
        headers: authHeaders,
      });
      expect(delRoleRes.status).toBe(200);

      // 3. Track 5: Layered memory CRUD + evolution inbox
      const createMemRes = await server.app.request('/api/v2/memory', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          scope: 'user',
          title: 'Prefer strict TS',
          content: 'Always keep strict mode enabled.',
          tags: ['ts'],
        }),
      });
      expect(createMemRes.status).toBe(201);
      const createdMem = ((await createMemRes.json()) as { memory: { id: string } }).memory;
      const patchMemRes = await server.app.request(`/api/v2/memory/${createdMem.id}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Prefer strict TS v2' }),
      });
      expect(patchMemRes.status).toBe(200);
      expect(((await patchMemRes.json()) as { memory: { title: string } }).memory.title).toBe('Prefer strict TS v2');
      const inboxRes = await server.app.request('/api/v2/evolution/inbox', { headers: authHeaders });
      expect(inboxRes.status).toBe(200);
      expect(Array.isArray(((await inboxRes.json()) as { items: unknown[] }).items)).toBe(true);
      const delMemRes = await server.app.request(`/api/v2/memory/${createdMem.id}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      expect(delMemRes.status).toBe(200);

      // 4. Track 6: A2A agent card, peers, and tasks
      const cardRes = await server.app.request('/.well-known/agent-card.json');
      expect(cardRes.status).toBe(200);
      expect(((await cardRes.json()) as { name: string }).name).toBe('O-Agent');
      const peersRes = await server.app.request('/api/v2/a2a/peers', { headers: authHeaders });
      expect(peersRes.status).toBe(200);
      const tasksRes = await server.app.request('/api/v2/a2a/tasks', { headers: authHeaders });
      expect(tasksRes.status).toBe(200);

      // 5. Track 7: Eval suites & deployment health
      const suitesRes = await server.app.request('/api/v2/eval/suites', { headers: authHeaders });
      expect(suitesRes.status).toBe(200);
      const healthRes = await server.app.request('/api/v2/eval/health', { headers: authHeaders });
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        runtimeKind: string;
        authEnabled: boolean;
        eventChainValid: boolean;
      };
      expect(health.runtimeKind).toBe('desktop');
      expect(health.authEnabled).toBe(true);
      expect(health.eventChainValid).toBe(true);

      // 6. Track 2: Session-scoped Git status & LSP diagnostics
      const sessRes = await server.app.request('/api/v2/sessions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Track 2 Smoke' }),
      });
      expect(sessRes.status).toBe(200);
      const { session } = (await sessRes.json()) as { session: { id: string } };
      const gitRes = await server.app.request(`/api/v2/sessions/${session.id}/git/status`, {
        headers: authHeaders,
      });
      expect(gitRes.status).toBe(200);
      const gitStatus = (await gitRes.json()) as { isGitRepo: boolean };
      expect(gitStatus.isGitRepo).toBe(false);
      const lspRes = await server.app.request(`/api/v2/sessions/${session.id}/lsp/diagnostics`, {
        headers: authHeaders,
      });
      expect(lspRes.status).toBe(200);
      const lspBody = (await lspRes.json()) as { diagnostics: unknown[] };
      expect(Array.isArray(lspBody.diagnostics)).toBe(true);
    } finally {
      await server.shutdown();
    }
  });
});
