import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { safeResolveReal } from '@harness/kernel';
import type { PluginUiPanelSpec } from '@harness/protocol';

export const fileLimit = 512 * 1024;
export const bundleLimit = 2 * 1024 * 1024;
const media = new Map(
  Object.entries({
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
  }),
);

// Reject Windows device names, alternate streams, encoded separators and ambiguous aliases on every platform.
export function checkPath(rel: string) {
  if (
    typeof rel !== 'string' ||
    !rel ||
    rel.length > 512 ||
    /[\\%:?#<>"|*\x00-\x1f\x7f]/.test(rel) ||
    rel
      .split('/')
      .some(
        (p) =>
          !p ||
          p.startsWith('.') ||
          p.trim() !== p ||
          p.endsWith('.') ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    throw Error('非法插件文件路径');
}

export function uiMime(rel: string) {
  checkPath(rel);
  const type = media.get(path.posix.extname(rel).toLowerCase());
  if (!rel.startsWith('ui/') || !type) throw Error('仅允许 ui/ 下的受支持面板资源');
  return type;
}

export function modeOf(panel: PluginUiPanelSpec) {
  return panel.renderMode ?? (panel.entry ? 'sandbox_html' : 'declarative');
}

const slots = new Set([
  'sidebar_nav',
  'right_drawer_tab',
  'settings_tab',
  'message_card_renderer',
  'topbar_widget',
]);
const permissions = new Set([
  'read_session_meta',
  'invoke_own_tools',
  'read_own_kv',
  'write_own_kv',
  'notify_toast',
  'open_workspace_file',
  'request_chat_prompt',
]);

export function validPanel(panel: PluginUiPanelSpec) {
  if (
    !panel ||
    typeof panel.id !== 'string' ||
    !/^[a-zA-Z0-9_:.-]{1,128}$/.test(panel.id) ||
    panel.id === '.' ||
    panel.id === '..' ||
    typeof panel.title !== 'string' ||
    !panel.title.trim() ||
    !slots.has(panel.slot) ||
    !Array.isArray(panel.permissions) ||
    !panel.permissions.every((p) => permissions.has(p))
  )
    return false;
  if (modeOf(panel) === 'declarative') {
    const schema = panel.declarativeSchema;
    return !panel.entry && (!schema || (typeof schema.title === 'string' && Array.isArray(schema.blocks)));
  }
  if (modeOf(panel) !== 'sandbox_html' || !panel.entry) return false;
  try {
    return uiMime(panel.entry).startsWith('text/html');
  } catch {
    return false;
  }
}

// The CSP and an opaque-origin sandbox remain mandatory even for externally imported bundles.
export function scanUi(rel: string, source: string) {
  const mime = uiMime(rel);
  if (!/html|svg|javascript/.test(mime)) return;
  if (/<\s*(?:iframe|frame|frameset|object|embed|base)\b/i.test(source))
    throw Error('禁止 iframe/object/embed、嵌套框架或 base 元素');
  if (/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh/i.test(source)) throw Error('禁止自动跳转');
  for (const tag of source.matchAll(/<script\b((?:[^"'>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const attr of tag[1].matchAll(
      /(?:^|[\s/])(?:src|(?:xlink:)?href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi,
    )) {
      const url = (attr[1] ?? attr[2] ?? attr[3]).trim();
      if (url === '/plugin-ui-sdk/bridge.js') continue;
      if (!url || /[&:\\%\x00-\x20]/.test(url) || url.startsWith('/') || url.split('/').includes('..'))
        throw Error('禁止外链 script，脚本仅允许相对资源或 /plugin-ui-sdk/bridge.js');
    }
  }
}

export async function plainDirectory(dir: string) {
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('插件目录不可为符号链接');
}

export async function readBundleFile(root: string, rel: string): Promise<Buffer> {
  checkPath(rel);
  await plainDirectory(root);
  let dir = root;
  for (const part of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    await plainDirectory(dir);
  }
  const lexical = path.join(root, rel);
  const before = await fs.lstat(lexical);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > fileLimit)
    throw Error('插件文件必须为不超过 512 KiB 的普通文件，禁止链接');
  const file = await safeResolveReal(root, rel);
  const handle = await fs.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.nlink !== 1 ||
      !stat.isFile() ||
      stat.size > fileLimit ||
      (await safeResolveReal(root, rel)) !== file
    )
      throw Error('插件文件在读取期间发生变更');
    const bytes = await handle.readFile();
    if (bytes.length > fileLimit) throw Error('插件文件超过 512 KiB');
    return bytes;
  } finally {
    await handle.close();
  }
}
