import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Composer Defaults & Appearance Wallpaper Service', () => {
  it('persists composer default model and concrete effort across restart and strips legacy auto', async () => {
    const dataDir = await makeTempDir('oagent-prefs-');
    const app1 = new HarnessServerApp({
      dataDir,
      runtimeId: 'rt-pref-1',
      runtimeName: 'Pref Test',
      runtimeKind: 'local',
      masterSecret: 'test-master-secret',
      authToken: 'secret-token',
    });
    await app1.init();

    const headers = { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' };
    const putRes = await app1.app.request('/api/v2/settings/composer-defaults', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        providerId: 'prov-1',
        model: 'deepseek-reasoner',
        effort: 'high',
        effortByModel: {
          'prov-1::deepseek-reasoner': 'high',
          'prov-1::legacy-auto': 'auto',
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      providerId: string;
      model: string;
      effort: string;
      effortByModel: Record<string, string>;
    };
    expect(putBody.providerId).toBe('prov-1');
    expect(putBody.model).toBe('deepseek-reasoner');
    expect(putBody.effort).toBe('high');
    expect(putBody.effortByModel).toEqual({ 'prov-1::deepseek-reasoner': 'high' });
    await app1.shutdown();

    // Restart with a fresh HarnessServerApp pointing to the same dataDir
    const app2 = new HarnessServerApp({
      dataDir,
      runtimeId: 'rt-pref-1',
      runtimeName: 'Pref Test',
      runtimeKind: 'local',
      masterSecret: 'test-master-secret',
      authToken: 'secret-token',
    });
    await app2.init();
    const getRes = await app2.app.request('/api/v2/settings/composer-defaults', {
      headers: { Authorization: 'Bearer secret-token' },
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual(putBody);
    await app2.shutdown();
  });

  it('streams local video/image wallpapers with HTTP 206 Range support, scans library, loads themes/*.css, and persists across restart', async () => {
    const dataDir = await makeTempDir('oagent-appear-data-');
    const libraryDir = await makeTempDir('oagent-appear-lib-');

    // Create sample media in external library folder (simulating D:\O-AgentWallpaper\materials)
    const sampleVideoBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const videoPath = path.join(libraryDir, 'your-name.mp4');
    await writeFile(videoPath, sampleVideoBytes);
    for (const [id, metadata] of [['1234567', '\uFEFF{"title":" 雨夜窗台 ","type":"Scene"}'], ['7654321', '{']]) {
      const project = path.join(libraryDir, id);
      await mkdir(project);
      await writeFile(path.join(project, 'project.json'), metadata);
      await writeFile(path.join(project, 'preview.jpg'), sampleVideoBytes);
    }

    // Create persistent custom CSS in data/themes/
    const themesDir = path.join(dataDir, 'themes');
    await mkdir(themesDir, { recursive: true });
    await writeFile(path.join(themesDir, '01-custom.css'), ':root { --oa-custom-test: 1; }', 'utf8');

    const app1 = new HarnessServerApp({
      dataDir,
      runtimeId: 'rt-appear-1',
      runtimeName: 'Appear Test',
      runtimeKind: 'local',
      masterSecret: 'test-master-secret',
      authToken: 'secret-token',
    });
    await app1.init();

    const authHeaders = { Authorization: 'Bearer secret-token' };
    const jsonHeaders = { ...authHeaders, 'Content-Type': 'application/json' };

    // Reject non-media extension & UNC path
    const badExt = await app1.app.request('/api/v2/settings/appearance', {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ wallpaperEnabled: true, wallpaperPath: 'C:\\Windows\\System32\\cmd.exe' }),
    });
    expect(badExt.status).toBe(400);

    const badUnc = await app1.app.request('/api/v2/settings/appearance', {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ wallpaperEnabled: true, wallpaperPath: '\\\\server\\share\\bg.mp4' }),
    });
    expect(badUnc.status).toBe(400);

    // Configure valid local MP4 wallpaper + library dir
    const putRes = await app1.app.request('/api/v2/settings/appearance', {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({
        wallpaperEnabled: true,
        wallpaperPath: videoPath,
        wallpaperLibraryDir: libraryDir,
        surfaceOpacity: 0.85,
        wallpaperBlur: 4,
        wallpaperDim: 0.2,
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as {
      settings: { wallpaperEnabled: boolean; wallpaperPath: string; surfaceOpacity: number };
      mediaKind: string;
      mediaUrl: string;
      fileExists: boolean;
      customCssFiles: Array<{ name: string }>;
    };
    expect(saved.settings.wallpaperEnabled).toBe(true);
    expect(saved.mediaKind).toBe('video');
    expect(saved.fileExists).toBe(true);
    expect(saved.mediaUrl).toMatch(/^\/appearance-media\/[A-Za-z0-9_-]+\?v=\d+$/);
    expect(saved.mediaUrl).not.toContain('secret-token');
    expect(saved.customCssFiles.map((f) => f.name)).toEqual(['01-custom.css']);

    // Verify full 200 GET, HEAD, 206 Partial Content Range, 416 bad range, and 404 invalid token
    const headRes = await app1.app.request(saved.mediaUrl, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('accept-ranges')).toBe('bytes');
    expect(headRes.headers.get('content-type')).toBe('video/mp4');
    expect(headRes.headers.get('content-length')).toBe(String(sampleVideoBytes.length));

    const rangeRes = await app1.app.request(saved.mediaUrl, {
      headers: { Range: 'bytes=0-15' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-15/${sampleVideoBytes.length}`);
    expect(rangeRes.headers.get('content-length')).toBe('16');
    expect(await rangeRes.text()).toBe(sampleVideoBytes.subarray(0, 16).toString('utf8'));

    const badRangeRes = await app1.app.request(saved.mediaUrl, {
      headers: { Range: 'bytes=9999-10000' },
    });
    expect(badRangeRes.status).toBe(416);

    const badTokenRes = await app1.app.request('/appearance-media/nonexistent-token');
    expect(badTokenRes.status).toBe(404);

    // Upload an image into persistent data/wallpapers/ and verify library lists both
    const pngBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const uploadRes = await app1.app.request('/api/v2/settings/appearance/upload', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name: 'tiny.png', base64: pngBase64 }),
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { ok: boolean; mediaKind: string; mediaUrl: string };
    expect(uploaded.ok).toBe(true);
    expect(uploaded.mediaKind).toBe('image');

    const libRes = await app1.app.request('/api/v2/settings/appearance/library', { headers: authHeaders });
    expect(libRes.status).toBe(200);
    const lib = (await libRes.json()) as { items: Array<{ name: string; source: string }> };
    expect(lib.items.some((i) => i.name === 'your-name.mp4' && i.source === 'library')).toBe(true);
    expect(lib.items.some((i) => i.name === 'tiny.png' && i.source === 'uploaded')).toBe(true);
    expect(lib.items.filter(i => i.name === 'preview.jpg')).toHaveLength(2);
    expect(lib.items).toContainEqual(expect.objectContaining({
      name: 'preview.jpg', projectTitle: '雨夜窗台', projectType: 'scene',
    }));

    // Verify custom CSS endpoint
    const cssRes = await app1.app.request('/api/v2/appearance/custom-css', { headers: authHeaders });
    expect(cssRes.status).toBe(200);
    const cssBody = (await cssRes.json()) as { css: string };
    expect(cssBody.css).toContain('--oa-custom-test: 1');

    await app1.shutdown();

    // Restart and confirm wallpaper settings survived with a fresh valid mediaUrl
    const app2 = new HarnessServerApp({
      dataDir,
      runtimeId: 'rt-appear-1',
      runtimeName: 'Appear Test',
      runtimeKind: 'local',
      masterSecret: 'test-master-secret',
      authToken: 'secret-token',
    });
    await app2.init();
    const afterRestart = await app2.app.request('/api/v2/settings/appearance', { headers: authHeaders });
    expect(afterRestart.status).toBe(200);
    const restored = (await afterRestart.json()) as {
      settings: { wallpaperEnabled: boolean; wallpaperPath: string; surfaceOpacity: number };
      mediaUrl: string;
    };
    expect(restored.settings.wallpaperEnabled).toBe(true);
    expect(restored.settings.wallpaperPath).toBe(videoPath);
    expect(restored.settings.surfaceOpacity).toBe(0.85);
    const mediaAfterRestart = await app2.app.request(restored.mediaUrl);
    expect(mediaAfterRestart.status).toBe(200);
    await app2.shutdown();
  });
});
