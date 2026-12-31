import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerRouteContext } from '../src/routes/context.js';
import { registerWorkspaceRoutes } from '../src/routes/workspace.js';

const content = '中文🌏A';
const totalBytes = Buffer.byteLength(content);
const paths = ['README.md', 'src/a.txt', 'src/b.txt', 'src/c.txt', 'src2/d.txt'];
let workspaceDir: string;

beforeAll(async () => {
  workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'v28-workspace-')));
  for (const name of [...paths, '.git/config', 'node_modules/pkg/index.js']) {
    const file = path.join(workspaceDir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
});

afterAll(async () => {
  if (workspaceDir) await fs.rm(workspaceDir, { recursive: true });
});

function routes() {
  const app = new Hono();
  const dispatch = vi.fn(async (_node: string, payload: { type: string; relPath?: string }) => {
    if (payload.type === 'remote.fs_list') {
      return { workspaceDir, files: paths.map(path => ({ path })), totalScanned: paths.length };
    }
    if (payload.type === 'remote.fs_read') return { path: payload.relPath, content };
    throw new Error('Unexpected dispatch');
  });
  registerWorkspaceRoutes(app, {
    config: { runtimeId: 'local' },
    store: { getSession: (executionNodeId: string) => ({ executionNodeId, workspaceDir }) },
    dispatchToLocalNode: dispatch,
  } as unknown as ServerRouteContext);
  const get = (route: string, query: Record<string, string>) =>
    app.request('/api/v2/sessions/' + route + '?' + new URLSearchParams(query));
  return { get, dispatch };
}

describe('local workspace listing', () => {
  it('paginates sorted files within the requested directory', async () => {
    const { get } = routes();
    const response = await get('local/files', { dir: 'src', offset: '1', limit: '1' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      files: [{ path: 'src/b.txt' }], offset: 1, totalScanned: 3, truncated: true,
    });
  });

  it.each(['.git', 'node_modules', '../outside'])('rejects %s', async dir => {
    const response = await routes().get('local/files', { dir });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: dir === '../outside' ? expect.stringContaining('越界') : 'Excluded directory',
    });
  });
});

describe('remote workspace paths', () => {
  it.each(['../outside', '/outside', '\\outside', 'C:\\outside', 'src\\..\\secret', 'a\0b'])(
    'rejects %s before listing or reading', async input => {
      const { get, dispatch } = routes();
      for (const response of [
        await get('remote/files', { dir: input }),
        await get('remote/file', { path: input }),
      ]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: '路径越界被拒绝' });
      }
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(['', '../secret'])('blocks read of "%s" before dispatch', async input => {
    const { get, dispatch } = routes();
    expect((await get('remote/file', { path: input })).status).toBe(400);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(['.', './', './src', 'src/', '.\\src\\'])('normalizes directory %s', async dir => {
    const response = await routes().get('remote/files', { dir });
    expect(response.status).toBe(200);
    const expected = dir.includes('src') ? ['src/a.txt', 'src/b.txt', 'src/c.txt'] : paths;
    expect(await response.json()).toMatchObject({
      files: expected.map(path => ({ path })), totalScanned: expected.length, truncated: false,
    });
  });
});

describe.each(['local', 'remote'])('%s workspace preview', node => {
  it('rounds each one-byte page up to a whole UTF-8 scalar and resumes at nextOffset', async () => {
    const { get } = routes();
    let offset = 0;
    let result = '';
    for (const scalar of content) {
      const response = await get(node + '/file', { path: 'src/a.txt', offset: String(offset), limit: '1' });
      expect(response.status).toBe(200);
      const page = await response.json() as { content: string; nextOffset: number };
      const nextOffset = offset + Buffer.byteLength(scalar);
      expect(page).toMatchObject({ content: scalar, offset, nextOffset });
      if (node === 'local') expect(page).toMatchObject({ totalBytes, truncated: nextOffset < totalBytes });
      result += page.content;
      offset = page.nextOffset;
    }
    expect(result).toBe(content);
    expect(offset).toBe(totalBytes);
  });

  it('allows EOF and returns 416 beyond the byte length', async () => {
    const { get } = routes();
    const read = (offset: number) => get(node + '/file', { path: 'src/a.txt', offset: String(offset) });
    const eof = await read(totalBytes);
    expect(eof.status).toBe(200);
    expect(await eof.json()).toMatchObject({ content: '', nextOffset: totalBytes });
    const beyond = await read(totalBytes + 1);
    expect(beyond.status).toBe(416);
    expect(await beyond.json()).toEqual({ error: 'Offset exceeds file size' });
  });
});
