import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { policyAuthorizer } from '../src/approval.js';
import { matchesCron } from '../src/scheduler.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Stage C: MCP Client Plugin, Workspace AGENTS.md/Skills Loader & Cron Scheduler', () => {
  it('mounts a real HTTP MCP server as a KernelPlugin, loads AGENTS.md + skills, and executes scheduled cron jobs', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-stageC-'));
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-stageC',
      runtimeName: 'Test Stage C',
      runtimeKind: 'local',
      masterSecret: 'secret-stageC',
    });
    await server.init();
    cleanups.push(async () => {
      server.scheduler.stop();
      await server.kernel.shutdown();
      server.store.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    });

    // 1. Real HTTP MCP JSON-RPC 2.0 mock server
    const mcpHttp = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const msg = JSON.parse(body || '{}') as { id?: number; method?: string; params?: Record<string, unknown> };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (msg.method === 'initialize') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
        } else if (msg.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [
                  {
                    name: 'echo_upper',
                    description: 'Uppercase a text string via MCP',
                    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                  },
                ],
              },
            }),
          );
        } else if (msg.method === 'tools/call') {
          const toolArgs = (msg.params?.arguments ?? {}) as { text?: string };
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: String(toolArgs.text ?? '').toUpperCase() }] },
            }),
          );
        } else {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        }
      });
    });
    await new Promise<void>((r) => mcpHttp.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mcpHttp.close(() => r())));
    const mcpPort = (mcpHttp.address() as { port: number }).port;

    const addMcp = await server.app.request('/api/v2/mcp/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'demo-mcp',
        transport: 'http',
        url: `http://127.0.0.1:${mcpPort}/mcp`,
        enabled: true,
      }),
    });
    expect(addMcp.status).toBe(200);
    const { server: mcpView } = (await addMcp.json()) as {
      server: { id: string; status: string; tools: Array<{ registeredName: string }> };
    };
    expect(mcpView.status).toBe('connected');
    expect(mcpView.tools[0].registeredName).toBe('echo_upper');

    // Invoke MCP tool directly through Microkernel!
    const lease = server.kernel.acquireLease();
    try {
      const invoked = await lease.invoke(
        'echo_upper',
        { text: 'hello mcp' },
        {
          taskId: 't1', nodeId: 'n1', toolCallId: 'tc1', workspaceDir: dataDir, runtimeId: 'r1',
          authorize: policyAuthorizer({profile: 'full_auto', source: 'agent', workspaceDir: dataDir, rules: []}),
        },
      );
      expect(JSON.stringify(invoked.output)).toContain('HELLO MCP');
    } finally {
      await lease.release();
    }

    // Toggle MCP server off -> atomically unmounts echo_upper from Microkernel
    await server.app.request(`/api/v2/mcp/servers/${mcpView.id}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'echo_upper')).toBe(false);

    // 2. Workspace AGENTS.md & .oagent/skills/*/SKILL.md auto-discovery
    const sessRes = await server.app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Project Context Test' }),
    });
    const { session } = (await sessRes.json()) as { session: { id: string; workspaceDir: string } };
    await fs.writeFile(path.join(session.workspaceDir, 'AGENTS.md'), '# Project Rules\nAlways use strict TypeScript.', 'utf8');
    await fs.mkdir(path.join(session.workspaceDir, '.oagent', 'skills', 'release-check'), { recursive: true });
    await fs.writeFile(
      path.join(session.workspaceDir, '.oagent', 'skills', 'release-check', 'SKILL.md'),
      '---\nname: release-check\ndescription: Verify build and changelog before release\n---\n# Steps\n1. Run tests',
      'utf8',
    );

    const ctxRes = await server.app.request(`/api/v2/sessions/${session.id}/workspace-context`);
    expect(ctxRes.status).toBe(200);
    const ctxData = (await ctxRes.json()) as {
      rulesFile: string;
      rulesContent: string;
      skills: Array<{ name: string; description: string }>;
    };
    expect(ctxData.rulesFile).toBe('AGENTS.md');
    expect(ctxData.rulesContent).toContain('strict TypeScript');
    expect(ctxData.skills.some((s) => s.name === 'release-check')).toBe(true);

    // 3. Cron expression matching + real run-now automation execution
    expect(matchesCron('*/15 8 * * 1-5', new Date(2026, 11, 15, 8, 30))).toBe(true); // Tuesday 08:30
    expect(matchesCron('*/15 8 * * 1-5', new Date(2026, 11, 15, 8, 31))).toBe(false);

    // Register a mock provider so run-now executes a real agent turn
    server.store.saveProvider(
      {
        id: 'prov_mock_cron',
        name: 'Mock Provider',
        kind: 'mock',
        baseUrl: 'http://mock',
        model: 'mock-1',
        contextWindow: 32000,
      },
      null,
      true,
    );

    const createJob = await server.app.request('/api/v2/automations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Daily Digest',
        cronExpression: '0 8 * * *',
        prompt: 'Report status',
      }),
    });
    expect(createJob.status).toBe(200);
    const { job } = (await createJob.json()) as { job: { id: string } };

    const runRes = await server.app.request(`/api/v2/automations/${job.id}/run-now`, {
      method: 'POST',
    });
    expect(runRes.status).toBe(200);
    const { job: ranJob } = (await runRes.json()) as {
      job: { runCount: number; lastStatus: string; sessionId?: string };
    };
    expect(ranJob.runCount).toBe(1);
    expect(ranJob.lastStatus).toBe('ok');
    expect(ranJob.sessionId).toBeTruthy();
  });
});
