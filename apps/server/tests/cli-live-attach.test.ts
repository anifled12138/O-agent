import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { parseCli } from '../src/cli/args.js';
import { discoverLiveEndpoint, dispatchLiveCommand, LiveDesktopClient } from '../src/cli/attach.js';

const tempDirs: string[] = [];
const activeServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('O-Agent CLI live Desktop/Cloud attach & open capability surface', () => {
  it('auto-discovers desktop-endpoint.json, ignores stale PIDs, and executes sessions, ext, appearance, and raw api commands', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'oagent-cli-attach-'));
    tempDirs.push(dataDir);

    const token = 'cli-attach-secret-token';
    const harness = new HarnessServerApp({
      dataDir,
      runtimeId: 'rt-cli-attach',
      runtimeName: 'Desktop Attach Test',
      runtimeKind: 'local',
      masterSecret: 'cli-attach-master',
      authToken: token,
    });
    await harness.init();

    const httpServer = await new Promise<Server>((resolve) => {
      const srv = serve({ fetch: harness.app.fetch, hostname: '127.0.0.1', port: 0 }, () => {
        resolve(srv as Server);
      });
    });
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const url = `http://127.0.0.1:${port}`;

    activeServers.push({
      close: async () => {
        await new Promise<void>((r) => httpServer.close(() => r()));
        await harness.shutdown();
      },
    });

    // 1. Stale dead PID must be ignored
    const endpointPath = path.join(dataDir, 'desktop-endpoint.json');
    await writeFile(
      endpointPath,
      JSON.stringify({ pid: 99999999, port, url, token, dataDir }),
      'utf8',
    );
    const stale = await discoverLiveEndpoint(parseCli(['status', '--data-dir', dataDir]));
    expect(stale).toBeNull();

    // 2. Live PID + reachable health -> auto-discovered!
    await writeFile(
      endpointPath,
      JSON.stringify({ pid: process.pid, port, url, token, dataDir }),
      'utf8',
    );
    const live = await discoverLiveEndpoint(parseCli(['status', '--data-dir', dataDir]));
    expect(live).not.toBeNull();
    expect(live?.source).toBe('desktop-live');
    expect(live?.url).toBe(url);

    // 3. --standalone bypasses discovery
    const bypassed = await discoverLiveEndpoint(parseCli(['status', '--data-dir', dataDir, '--standalone']));
    expect(bypassed).toBeNull();

    // 4. Execute full open CLI capabilities against live authenticated server
    const client = new LiveDesktopClient(live!);

    // Capture stdout for JSON assertions
    const outputs: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      outputs.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    try {
      expect(await dispatchLiveCommand(client, parseCli(['status', '--json']))).toBe(0);
      const statusObj = JSON.parse(outputs.pop()!);
      expect(statusObj.mode).toBe('desktop-live');
      expect(statusObj.health.ok).toBe(true);

      // Create & list session
      expect(
        await dispatchLiveCommand(
          client,
          parseCli(['sessions', 'new', '--title', 'CLI Live Session', '--workspace', dataDir, '--json']),
        ),
      ).toBe(0);
      const created = JSON.parse(outputs.pop()!) as { session: { id: string; title: string } };
      expect(created.session.title).toBe('CLI Live Session');
      expect(await dispatchLiveCommand(client, parseCli(['status', '--session', created.session.id, '--json']))).toBe(0);
      expect(JSON.parse(outputs.pop()!)).toMatchObject({ status: 'idle', tools: 0, leased: false });

      expect(await dispatchLiveCommand(client, parseCli(['sessions', 'list', '--json']))).toBe(0);
      const listed = JSON.parse(outputs.pop()!) as { sessions: Array<{ id: string }> };
      expect(listed.sessions.some((s) => s.id === created.session.id)).toBe(true);

      // Open UI extensions control: list + fork-dev oa.wallpaper + status
      expect(await dispatchLiveCommand(client, parseCli(['ext', 'list', '--json']))).toBe(0);
      const extList = JSON.parse(outputs.pop()!) as { extensions: Array<{ id: string }> };
      expect(extList.extensions.some((e) => e.id === 'oa.wallpaper')).toBe(true);

      expect(await dispatchLiveCommand(client, parseCli(['ext', 'fork-dev', 'oa.wallpaper', '--json']))).toBe(0);
      const forked = JSON.parse(outputs.pop()!) as { ok: boolean; devDir: string };
      expect(forked.ok).toBe(true);
      expect(forked.devDir).toContain('oa.wallpaper');

      // Raw API passthrough without manually handling Bearer token
      expect(await dispatchLiveCommand(client, parseCli(['api', 'GET', '/api/v2/health']))).toBe(0);
      const rawHealth = JSON.parse(outputs.pop()!) as { ok: boolean };
      expect(rawHealth.ok).toBe(true);

      // Delete session cleanly
      expect(await dispatchLiveCommand(client, parseCli(['sessions', 'delete', created.session.id, '--json']))).toBe(0);
      outputs.pop();
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it('round-trips check-only and apply through the live Desktop update files', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'oagent-update-ipc-'));
    tempDirs.push(dataDir);
    const server = createServer((_req, res) => res.end(JSON.stringify({ ok: true })));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    activeServers.push({ close: () => new Promise<void>(resolve => server.close(() => resolve())) });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('Missing HTTP port');
    const url = 'http://127.0.0.1:' + addr.port;
    await writeFile(path.join(dataDir, 'desktop-endpoint.json'), JSON.stringify({ pid: process.pid, url, dataDir }));
    const endpoint = await discoverLiveEndpoint(parseCli(['update', '--data-dir', dataDir]));
    expect(endpoint?.source).toBe('desktop-live');
    const client = new LiveDesktopClient(endpoint!);
    const request = path.join(dataDir, 'update-request.json');
    const result = path.join(dataDir, 'update-result.json');
    await writeFile(result, JSON.stringify({ requestId: 'stale', ok: false }));
    const requests: Array<{ requestId: string; checkOnly: boolean }> = [];
    const watcher = watch(dataDir, (_event, name) => {
      if (name !== 'update-request.json' || !existsSync(request)) return;
      const req = JSON.parse(readFileSync(request, 'utf8'));
      unlinkSync(request);
      requests.push(req);
      writeFileSync(result + '.tmp', JSON.stringify({
        requestId: req.requestId, ok: true, updated: !req.checkOnly, kind: 'hot-runtime',
        currentVersion: '2.0.0', latestVersion: '2.0.1',
      }));
      renameSync(result + '.tmp', result);
    });
    const outputs: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = ((chunk: string) => { outputs.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      for (const checkOnly of [true, false]) {
        const args = parseCli(['update', '--json', ...(checkOnly ? ['--check-only'] : [])]);
        expect(await dispatchLiveCommand(client, args)).toBe(0);
        const reply = JSON.parse(outputs.pop()!);
        expect(reply.updated).toBe(!checkOnly);
        expect(requests.at(-1)).toMatchObject({ requestId: reply.requestId, checkOnly, force: true });
      }
      expect(requests[0].requestId).not.toBe(requests[1].requestId);
      expect(existsSync(request)).toBe(false);
      expect(existsSync(request + '.lock')).toBe(false);
      const checking = dispatchLiveCommand(client, parseCli(['update', '--check-only', '--json']));
      await expect(dispatchLiveCommand(client, parseCli(['update', '--json']))).rejects.toThrow(/正在等待/);
      expect(await checking).toBe(0);
      expect(requests).toHaveLength(3);
    } finally {
      watcher.close();
      process.stdout.write = origWrite;
    }
  });

  it('checks releases without a Desktop and refuses to claim offline application', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'oagent-update-offline-'));
    tempDirs.push(dataDir);
    const urls: string[] = [];
    const server = createServer((req, res) => {
      urls.push(req.url!);
      res.end(JSON.stringify({ version: '2.1.0', commit: 'abc', runtimeBundle: { file: 'runtime.zip' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    activeServers.push({ close: () => new Promise<void>(resolve => server.close(() => resolve())) });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('Missing HTTP port');
    for (const checkOnly of [true, false]) {
      const args = ['update', '--json', '--data-dir', dataDir];
      if (checkOnly) args.push('--check-only');
      const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/cli.ts', ...args], {
        windowsHide: true,
        env: { ...process.env, O_AGENT_URL: '', O_AGENT_UPDATE_URL: 'http://127.0.0.1:' + addr.port,
          TSX_TSCONFIG_PATH: path.resolve('tsconfig.typecheck.json') },
      });
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const [code] = await once(child, 'close');
      expect(code, stdout + stderr).toBe(checkOnly ? 0 : 1);
      const reply = JSON.parse(stdout);
      expect(reply).toMatchObject({ ok: checkOnly, updated: false, latestVersion: '2.1.0', commit: 'abc', runtimeBundle: true });
      if (!checkOnly) expect(reply.error).toContain('未应用更新');
    }
    expect(urls).toEqual(['/windows-update.json', '/windows-update.json']);
  });
});
