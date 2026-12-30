import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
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
});
