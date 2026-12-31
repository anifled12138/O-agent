import { isIP } from 'node:net';
import { assertPublicUrl, isPrivateIp } from '@harness/kernel';

export function target(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 4096) throw new Error('请输入完整网址');
  const u = new URL(raw);
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password)
    throw new Error('仅支持无内嵌凭据的 HTTP 或 HTTPS 地址');
  return u;
}

export function loopback(u:URL) { return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname); }

function controlPort(u: URL) {
  return Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === Number(process.env.HARNESS_PORT ?? 8787);
}

function parseApprovedOrigins(raw?: string): Set<string> {
  const origins = new Set<string>();
  for (const item of raw?.split(',') ?? []) {
    const entry = item.trim();
    // Check the original shape before URL can collapse paths such as /admin/.. to /.
    if (!/^https?:\/\/[^/\\@?#\s]+\/?$/i.test(entry)) continue;
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      continue;
    }
    if (parsed.username || parsed.password || parsed.href !== parsed.origin + '/') continue;
    origins.add(parsed.origin);
  }
  return origins;
}

export function allowedTarget(raw: unknown, cloud: boolean) {
  const u = target(raw);
  const host = u.hostname.replace(/^\[|\]$|\.$/g, '');
  const internal = isIP(host) ? isPrivateIp(host) : !host.includes('.') || /\.(localhost|local|internal|lan)$/.test(host);
  if (controlPort(u) && (internal || host.toLowerCase() === process.env.HARNESS_HOST?.trim().toLowerCase()))
    throw new Error('请勿打开 O-Agent 控制端口');
  const configured = process.env.HARNESS_BROWSER_ORIGINS?.trim();
  if (cloud || configured) {
    if (parseApprovedOrigins(configured).has(u.origin)) return u;
  } else if (!internal || (loopback(u) && Number(u.port) >= 1024)) {
    return u;
  }
  throw new Error('该站点未授权。请在运行端 HARNESS_BROWSER_ORIGINS 中配置完整来源（含端口）');
}

export function allowedSocket(raw:string, origins:ReadonlySet<string>) {
  try {
    const u = new URL(raw);
    if (u.username || u.password || !['ws:', 'wss:'].includes(u.protocol)) return false;
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    return origins.has(u.origin);
  } catch { return false; }
}

export async function approvedOrigins(raw: unknown, extra: unknown, cloud: boolean, relay: boolean) {
  // A relay may only use non-loopback origins explicitly listed by the desktop operator.
  const check = (value: unknown) => allowedTarget(value, cloud || (relay && !loopback(target(value))));
  const url = check(raw);
  if (!Array.isArray(extra) || extra.length > 8) throw new Error('最多添加 8 个额外来源');
  const origins = new Set([url.origin]);
  for (const value of extra) {
    const site = check(value);
    if (site.href !== site.origin + '/') throw new Error('额外来源只填写协议、主机和端口');
    origins.add(site.origin);
  }
  // Acceptance proposals are synchronous. Check DNS for every implicit public
  // origin before opening a browser, including aliases on the control port.
  for (const origin of origins) {
    const site = new URL(origin);
    if (controlPort(site) || (!cloud && !process.env.HARNESS_BROWSER_ORIGINS?.trim() && !loopback(site)))
      await assertPublicUrl(origin);
  }
  return { url, origins };
}
