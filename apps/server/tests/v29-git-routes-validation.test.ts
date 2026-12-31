import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LanguageService } from '@harness/code-intel';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

let app: HarnessServerApp;
let dataDir: string;
let base: string;
const position = { path: 'file.txt', line: 1, column: 1 };

function post(url: string, body: unknown, contentType = 'application/json') {
  return app.app.request(url, {
    method: 'POST', headers: { 'Content-Type': contentType }, body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'v29-routes-'));
  const workspaceDir = join(dataDir, 'root');
  await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, position.path), 'test\n');
  app = new HarnessServerApp({
    runtimeKind: 'local', runtimeId: 'node', runtimeName: 'test', masterSecret: 'test', dataDir,
  });
  await app.init();
  const response = await post('/api/v2/sessions', { workspaceDir });
  const { session } = await response.json() as { session: { id: string } };
  base = '/api/v2/sessions/' + session.id + '/';
});

afterAll(async () => {
  await app.shutdown();
  await rm(dataDir, { recursive: true, force: true });
});

it('accepts mixed-case JSON and rejects plain text', async () => {
  const url = base + 'lsp/definition';
  const response = await post(url, position, 'Application/JSON; charset=utf-8');
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ available: false, locations: [] });
  expect((await post(url, position, 'text/plain')).status).toBe(415);
});

it.each(['git/revert', 'lsp/diagnostics'])('requires a JSON object for %s', async route => {
  for (const body of [null, [], 'string']) {
    const response = await post(base + route, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: '需要 JSON 对象' });
  }
});

it.each(['definition', 'references'])('validates GET and POST before querying %s', async kind => {
  const url = base + 'lsp/' + kind;
  const query = vi.spyOn(app.kernel.getService<LanguageService>('lsp')!, 'query');
  try {
    for (const path of [undefined, '', '  ', 1]) {
      expect((await post(url, { ...position, path })).status).toBe(400);
    }
    for (const field of ['line', 'column']) {
      for (const value of [undefined, 'NaN', -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, true, [1]]) {
        const body = { ...position, [field]: value };
        expect((await post(url, body)).status).toBe(400);
        if (Array.isArray(value)) continue;
        const params = new URLSearchParams({ path: position.path, line: '1', column: '1' });
        if (value === undefined) params.delete(field);
        else params.set(field, String(value));
        expect((await app.app.request(url + '?' + params)).status).toBe(400);
      }
    }
    expect(query).not.toHaveBeenCalled();
    const valid = await app.app.request(url + '?path=file.txt&line=1&column=1');
    expect(valid.status).toBe(200);
    expect(query).toHaveBeenCalledWith(expect.any(String), position.path, kind, 1, 1, expect.anything());
  } finally {
    query.mockRestore();
  }
});
