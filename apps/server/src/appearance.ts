import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import type { ServerRouteContext } from './routes/context.js';

export type WallpaperMediaKind = 'image' | 'video' | 'none';

export interface AppearanceSettings {
  wallpaperEnabled: boolean;
  wallpaperPath: string;
  wallpaperLibraryDir: string;
  wallpaperFit: 'cover' | 'contain';
  surfaceOpacity: number;
  wallpaperBlur: number;
  wallpaperDim: number;
  wallpaperMuted: boolean;
  autoContrast: boolean;
}

export interface AppearanceLibraryItem {
  projectTitle?: string;
  projectType?: 'scene' | 'video' | 'web';
  name: string;
  path: string;
  mediaKind: 'image' | 'video';
  size: number;
  source: 'library' | 'uploaded';
  previewUrl: string;
}

const APPEARANCE_SETTING_KEY = 'workbench_appearance';

const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  wallpaperEnabled: false,
  wallpaperPath: '',
  wallpaperLibraryDir: '',
  wallpaperFit: 'cover',
  surfaceOpacity: 0.88,
  wallpaperBlur: 0,
  wallpaperDim: 0.12,
  wallpaperMuted: true,
  autoContrast: true,
};

const MEDIA_EXTENSION_MAP: Record<string, { kind: 'image' | 'video'; mime: string }> = {
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.m4v': { kind: 'video', mime: 'video/x-m4v' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.png': { kind: 'image', mime: 'image/png' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.avif': { kind: 'image', mime: 'image/avif' },
  '.bmp': { kind: 'image', mime: 'image/bmp' },
};

// Read display metadata once per folder. Never execute a manifest or follow its file references.
async function workshopMetadata(dir: string, entries: fs.Dirent[]): Promise<
  Pick<AppearanceLibraryItem, 'projectTitle' | 'projectType'>
> {
  if (!entries.some(e => e.isFile() && e.name === 'project.json')) return {};
  try {
    const raw = await readFile(path.join(dir, 'project.json'));
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    const projectType = typeof manifest.type === 'string' ? manifest.type.trim().toLowerCase() : undefined;
    if (projectType !== 'scene' && projectType !== 'video' && projectType !== 'web') return {};
    const title = typeof manifest.title === 'string' ? manifest.title.trim() : '';
    return { projectType, projectTitle: title || undefined };
  } catch { return {}; }
}

function isUncPath(raw: string): boolean {
  return raw.startsWith('\\\\') || raw.startsWith('//');
}

export function classifyWallpaperMedia(filePath: string): { kind: 'image' | 'video'; mime: string } | null {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_EXTENSION_MAP[ext] ?? null;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalizeAppearanceSettings(raw: Partial<AppearanceSettings> | null | undefined): AppearanceSettings {
  return {
    wallpaperEnabled: typeof raw?.wallpaperEnabled === 'boolean' ? raw.wallpaperEnabled : DEFAULT_APPEARANCE_SETTINGS.wallpaperEnabled,
    wallpaperPath: typeof raw?.wallpaperPath === 'string' ? raw.wallpaperPath.trim() : '',
    wallpaperLibraryDir: typeof raw?.wallpaperLibraryDir === 'string' ? raw.wallpaperLibraryDir.trim() : '',
    wallpaperFit: raw?.wallpaperFit === 'contain' ? 'contain' : 'cover',
    surfaceOpacity: Number(clampNumber(raw?.surfaceOpacity, 0.35, 1, DEFAULT_APPEARANCE_SETTINGS.surfaceOpacity).toFixed(2)),
    wallpaperBlur: Math.round(clampNumber(raw?.wallpaperBlur, 0, 24, DEFAULT_APPEARANCE_SETTINGS.wallpaperBlur)),
    wallpaperDim: Number(clampNumber(raw?.wallpaperDim, 0, 0.85, DEFAULT_APPEARANCE_SETTINGS.wallpaperDim).toFixed(2)),
    wallpaperMuted: typeof raw?.wallpaperMuted === 'boolean' ? raw.wallpaperMuted : DEFAULT_APPEARANCE_SETTINGS.wallpaperMuted,
    autoContrast: typeof raw?.autoContrast === 'boolean' ? raw.autoContrast : DEFAULT_APPEARANCE_SETTINGS.autoContrast,
  };
}

function sanitizeUploadFileName(rawName: string): string {
  const base = path.basename(rawName || 'wallpaper').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim();
  return base || 'wallpaper';
}

function parseSingleByteRange(header: string, totalSize: number): { start: number; end: number } | 'invalid' {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return 'invalid';
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return 'invalid';
  if (totalSize <= 0) return 'invalid';

  if (!startStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return 'invalid';
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  const end = endStr ? Number(endStr) : totalSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
    return 'invalid';
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

function nodeStreamToWebStream(
  nodeStream: fs.ReadStream,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        nodeStream.removeAllListeners();
      };
      const onAbort = () => {
        if (closed) return;
        closed = true;
        cleanup();
        nodeStream.destroy();
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      nodeStream.on('data', (chunk: string | Buffer) => {
        if (closed) return;
        try {
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        } catch {
          closed = true;
          cleanup();
          nodeStream.destroy();
        }
      });
      nodeStream.on('end', () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      });
      nodeStream.on('error', (err) => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.error(err);
        } catch {
          // Already closed
        }
      });
    },
    cancel() {
      nodeStream.destroy();
    },
  });
}

export function registerAppearanceRoutes(app: Hono, ctx: ServerRouteContext): void {
  const wallpapersDir = path.join(ctx.config.dataDir, 'wallpapers');
  const themesDir = path.join(ctx.config.dataDir, 'themes');

  interface MediaTicket {
    filePath: string;
    mediaKind: 'image' | 'video';
    mimeType: string;
  }

  const tokenToMedia = new Map<string, MediaTicket>();
  const pathToToken = new Map<string, string>();

  ctx.kernel.rootScope.effect('appearance-media', () => {
    tokenToMedia.clear();
    pathToToken.clear();
  });

  function registerMediaFile(filePath: string): { token: string; mediaKind: 'image' | 'video'; mimeType: string } | null {
    if (!filePath || isUncPath(filePath)) return null;
    const resolved = path.resolve(filePath);
    const media = classifyWallpaperMedia(resolved);
    if (!media) return null;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const existingToken = pathToToken.get(key);
    if (existingToken) {
      const existing = tokenToMedia.get(existingToken);
      if (existing) {
        return { token: existingToken, mediaKind: existing.mediaKind, mimeType: existing.mimeType };
      }
    }
    const token = randomBytes(24).toString('base64url');
    tokenToMedia.set(token, { filePath: resolved, mediaKind: media.kind, mimeType: media.mime });
    pathToToken.set(key, token);
    return { token, mediaKind: media.kind, mimeType: media.mime };
  }

  function readAppearanceSettings(): AppearanceSettings {
    const raw = ctx.store.getSetting<Partial<AppearanceSettings> | null>(APPEARANCE_SETTING_KEY, null);
    return normalizeAppearanceSettings(raw);
  }

  async function listCustomCssFiles(): Promise<Array<{ name: string; bytes: number; fullPath: string }>> {
    try {
      const entries = await readdir(themesDir, { withFileTypes: true });
      const cssEntries = entries
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.css'))
        .sort((a, b) => a.name.localeCompare(b.name));
      const out: Array<{ name: string; bytes: number; fullPath: string }> = [];
      for (const entry of cssEntries) {
        const fullPath = path.join(themesDir, entry.name);
        try {
          const st = await stat(fullPath);
          if (st.isFile()) out.push({ name: entry.name, bytes: st.size, fullPath });
        } catch {
          // File disappeared concurrently
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async function buildAppearanceResponse(settings: AppearanceSettings) {
    let mediaKind: WallpaperMediaKind = 'none';
    let mediaUrl: string | null = null;
    let fileExists = false;

    if (settings.wallpaperPath && !isUncPath(settings.wallpaperPath)) {
      const resolved = path.resolve(settings.wallpaperPath);
      const classified = classifyWallpaperMedia(resolved);
      if (classified) {
        mediaKind = classified.kind;
        try {
          const st = await stat(resolved);
          if (st.isFile()) {
            fileExists = true;
            if (settings.wallpaperEnabled) {
              const ticket = registerMediaFile(resolved);
              if (ticket) {
                mediaUrl = `/appearance-media/${ticket.token}?v=${Math.floor(st.mtimeMs)}`;
              }
            }
          }
        } catch {
          fileExists = false;
        }
      }
    }

    const cssFiles = await listCustomCssFiles();
    return {
      settings,
      mediaKind,
      mediaUrl,
      fileExists,
      themesDir,
      customCssFiles: cssFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
    };
  }

  app.get('/api/v2/settings/appearance', async (c) => {
    const settings = readAppearanceSettings();
    return c.json(await buildAppearanceResponse(settings));
  });

  app.put('/api/v2/settings/appearance', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '无效的外观设置参数' }, 400);
    }
    const input = body as Record<string, unknown>;
    const current = readAppearanceSettings();

    if (input.wallpaperPath !== undefined) {
      if (typeof input.wallpaperPath !== 'string') {
        return c.json({ error: 'wallpaperPath 必须是字符串' }, 400);
      }
      const trimmed = input.wallpaperPath.trim();
      if (trimmed) {
        if (isUncPath(trimmed)) {
          return c.json({ error: '不支持网络 UNC 路径作为壁纸来源' }, 400);
        }
        if (!classifyWallpaperMedia(trimmed)) {
          return c.json({ error: '不支持的壁纸文件格式（支持 mp4/webm/mov/jpg/png/webp/gif/avif）' }, 400);
        }
      }
    }

    if (input.wallpaperLibraryDir !== undefined) {
      if (typeof input.wallpaperLibraryDir !== 'string') {
        return c.json({ error: 'wallpaperLibraryDir 必须是字符串' }, 400);
      }
      const trimmedDir = input.wallpaperLibraryDir.trim();
      if (trimmedDir && isUncPath(trimmedDir)) {
        return c.json({ error: '不支持网络 UNC 路径作为壁纸目录' }, 400);
      }
    }

    if (input.wallpaperFit !== undefined && input.wallpaperFit !== 'cover' && input.wallpaperFit !== 'contain') {
      return c.json({ error: 'wallpaperFit 仅支持 cover 或 contain' }, 400);
    }
    for (const key of ['wallpaperEnabled', 'wallpaperMuted', 'autoContrast'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'boolean') {
        return c.json({ error: `${key} 必须是布尔值` }, 400);
      }
    }
    for (const [key, min, max] of [
      ['surfaceOpacity', 0.35, 1],
      ['wallpaperBlur', 0, 24],
      ['wallpaperDim', 0, 0.85],
    ] as const) {
      if (input[key] !== undefined) {
        const val = input[key];
        if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
          return c.json({ error: `${key} 必须在 ${min} 到 ${max} 之间` }, 400);
        }
      }
    }

    const next = normalizeAppearanceSettings({
      ...current,
      ...(input as Partial<AppearanceSettings>),
    });

    const saved = ctx.store.withSessionWrite(() => {
      ctx.store.setSetting(APPEARANCE_SETTING_KEY, next);
      const verified = readAppearanceSettings();
      if (JSON.stringify(verified) !== JSON.stringify(next)) {
        throw new Error('外观设置持久化回读不一致');
      }
      return verified;
    });

    return c.json(await buildAppearanceResponse(saved));
  });

  app.get('/api/v2/settings/appearance/library', async (c) => {
    const settings = readAppearanceSettings();
    const items: AppearanceLibraryItem[] = [];
    const seen = new Set<string>();

    const scanDirectory = async (dirPath: string, source: 'library' | 'uploaded', maxDepth: number) => {
      if (!dirPath || isUncPath(dirPath)) return;
      const root = path.resolve(dirPath);
      const walk = async (currentDir: string, depth: number) => {
        let entries: fs.Dirent[];
        try {
          entries = await readdir(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        const metadata = source === 'library' ? await workshopMetadata(currentDir, entries) : {};
        for (const entry of entries) {
          const full = path.join(currentDir, entry.name);
          if (entry.isDirectory()) {
            if (depth < maxDepth) {
              await walk(full, depth + 1);
            }
            continue;
          }
          if (!entry.isFile() && !entry.isSymbolicLink()) continue;
          const classified = classifyWallpaperMedia(full);
          if (!classified) continue;
          try {
            const st = await stat(full);
            if (!st.isFile()) continue;
            const dedupeKey = process.platform === 'win32' ? full.toLowerCase() : full;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            const ticket = registerMediaFile(full);
            if (!ticket) continue;
            items.push({
              ...metadata,
              name: entry.name,
              path: full,
              mediaKind: classified.kind,
              size: st.size,
              source,
              previewUrl: `/appearance-media/${ticket.token}?v=${Math.floor(st.mtimeMs)}`,
            });
          } catch {
            // Skip unreadable or broken symlink entries
          }
        }
      };
      await walk(root, 0);
    };

    await scanDirectory(wallpapersDir, 'uploaded', 0);
    if (settings.wallpaperLibraryDir) {
      await scanDirectory(settings.wallpaperLibraryDir, 'library', 1);
    }

    items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return c.json({ items, libraryDir: settings.wallpaperLibraryDir, uploadedDir: wallpapersDir });
  });

  app.post('/api/v2/settings/appearance/upload', async (c) => {
    const contentType = c.req.header('content-type') || '';
    let rawName = '';
    let buffer: Buffer | null = null;

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData().catch(() => null);
      const file = form?.get('file');
      if (!(file instanceof File)) {
        return c.json({ error: '请上传有效的图片或视频文件' }, 400);
      }
      rawName = file.name || 'wallpaper';
      buffer = Buffer.from(await file.arrayBuffer());
    } else {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object' || typeof body.name !== 'string' || typeof body.base64 !== 'string') {
        return c.json({ error: '请提供文件名与文件内容' }, 400);
      }
      rawName = body.name;
      const b64 = body.base64.includes(',') ? body.base64.slice(body.base64.indexOf(',') + 1) : body.base64;
      buffer = Buffer.from(b64, 'base64');
    }

    const safeName = sanitizeUploadFileName(rawName);
    const classified = classifyWallpaperMedia(safeName);
    if (!classified) {
      return c.json({ error: '仅支持上传图片（jpg/png/webp/gif/avif）或视频（mp4/webm/mov）文件' }, 400);
    }
    if (!buffer || buffer.length === 0) {
      return c.json({ error: '上传文件内容为空' }, 400);
    }

    await mkdir(wallpapersDir, { recursive: true });
    const ext = path.extname(safeName);
    const stem = path.basename(safeName, ext);
    let targetPath = path.join(wallpapersDir, safeName);
    if (fs.existsSync(targetPath)) {
      targetPath = path.join(wallpapersDir, `${stem}_${Date.now()}${ext}`);
    }
    await writeFile(targetPath, buffer);
    const st = await stat(targetPath);
    const ticket = registerMediaFile(targetPath);
    return c.json({
      ok: true,
      name: path.basename(targetPath),
      path: targetPath,
      mediaKind: classified.kind,
      size: st.size,
      mediaUrl: ticket ? `/appearance-media/${ticket.token}?v=${Math.floor(st.mtimeMs)}` : null,
    });
  });

  app.get('/api/v2/appearance/custom-css', async (c) => {
    await mkdir(themesDir, { recursive: true }).catch(() => {});
    const files = await listCustomCssFiles();
    const chunks: string[] = [];
    for (const f of files) {
      try {
        const text = await readFile(f.fullPath, 'utf8');
        chunks.push(`/* ${f.name} */\n${text}`);
      } catch {
        // Ignore file removed mid-read
      }
    }
    return c.json({
      themesDir,
      files: files.map((f) => ({ name: f.name, bytes: f.bytes })),
      css: chunks.join('\n\n'),
    });
  });

  const handleMediaRequest = async (c: Context, headOnly: boolean) => {
    const token = c.req.param('token');
    if (!token) return c.text('Not found', 404);
    const ticket = tokenToMedia.get(token);
    if (!ticket) return c.text('Not found', 404);

    let st: fs.Stats;
    try {
      st = await stat(ticket.filePath);
      if (!st.isFile()) return c.text('Not found', 404);
    } catch {
      return c.text('Not found', 404);
    }

    const totalSize = st.size;
    const baseHeaders: Record<string, string> = {
      'Content-Type': ticket.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    };

    const rangeHeader = c.req.header('range');
    if (rangeHeader) {
      const parsed = parseSingleByteRange(rangeHeader, totalSize);
      if (parsed === 'invalid') {
        return new Response(null, {
          status: 416,
          headers: { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` },
        });
      }
      const { start, end } = parsed;
      const chunkLength = end - start + 1;
      const headers = {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkLength),
      };
      if (headOnly) {
        return new Response(null, { status: 206, headers });
      }
      const stream = fs.createReadStream(ticket.filePath, { start, end });
      return new Response(nodeStreamToWebStream(stream, c.req.raw.signal), { status: 206, headers });
    }

    const headers = {
      ...baseHeaders,
      'Content-Length': String(totalSize),
    };
    if (headOnly) {
      return new Response(null, { status: 200, headers });
    }
    const stream = fs.createReadStream(ticket.filePath);
    return new Response(nodeStreamToWebStream(stream, c.req.raw.signal), { status: 200, headers });
  };

  app.get('/appearance-media/:token', (c) => handleMediaRequest(c, false));
  app.on('HEAD', '/appearance-media/:token', (c) => handleMediaRequest(c, true));
}
