import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import { isPrivateIp as kernelPrivateIp } from '@harness/kernel';

// Supplement the kernel policy with IANA special-purpose networks. Node's
// BlockList also applies IPv4 rules to IPv4-mapped IPv6 addresses.
const special = new net.BlockList();
special.addSubnet('192.88.99.0', 24);
special.addSubnet('198.51.100.0', 24);
special.addSubnet('203.0.113.0', 24);
special.addSubnet('2001::', 23, 'ipv6');
special.addSubnet('3fff::', 20, 'ipv6');

export function isPrivateIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[(.*)\]$/, '$1');
  if (net.isIPv4(ip)) return kernelPrivateIp(ip) || special.check(ip);
  if (!net.isIPv6(ip) || ip.includes('%')) return true;
  // Normalize expanded and dotted forms before applying the kernel prefix rules.
  const canonical = new URL('https://[' + ip + ']').hostname.slice(1, -1);
  return kernelPrivateIp(canonical) || special.check(canonical, 'ipv6');
}

export type FetchOptions = { method?: string; headers?: Record<string, string>; body?: string };

// OS getaddrinfo cannot be cancelled. Detach on abort and never connect on a late answer.
async function lookup(host: string, signal: AbortSignal) {
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([dns.lookup(host, { all: true }), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

// The kernel transport performs its own lookup with a narrower address policy.
// Pin these exact answers instead of resolving a second time after validation.
export async function requestHop(url: URL, host: string, init: FetchOptions, signal: AbortSignal) {
  signal.throwIfAborted();
  const family = net.isIP(host);
  const records = family ? [{ address: host, family }] : await lookup(host, signal);
  signal.throwIfAborted();
  if (!records.length || records.some(r =>
    ![4, 6].includes(r.family) || net.isIP(r.address) !== r.family || isPrivateIp(r.address))) {
    throw new Error('Blocked non-public address');
  }
  const method = init.method?.toUpperCase() ?? 'GET';
  if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)) throw new Error('Unsupported HTTP method');
  const headers = new Headers(init.headers);
  for (const key of ['transfer-encoding', 'connection', 'content-length', 'upgrade', 'proxy-authorization']) {
    headers.delete(key);
  }
  headers.set('host', url.host);
  headers.set('accept-encoding', 'gzip, deflate, br');
  if (init.body !== undefined) {
    if (typeof init.body !== 'string') throw new Error('Expected a string request body');
    headers.set('content-length', String(Buffer.byteLength(init.body)));
  }

  // Node HTTPS is manual-only. Never retry a write after it could have been delivered.
  for (const [index, { address }] of records.entries()) {
    signal.throwIfAborted();
    let connected = false;
    try {
      return await new Promise<IncomingMessage>((resolve, reject) => {
        const req = https.request({
          hostname: address, servername: family ? undefined : host, port: url.port || 443,
          agent: false, path: url.pathname + url.search, method, signal,
          headers: Object.fromEntries(headers.entries()),
        }, resolve);
        req.on('socket', socket => socket.once('connect', () => { connected = true; }));
        req.on('error', reject);
        req.end(init.body);
      });
    } catch (error) {
      if (index === records.length - 1 || (connected && !['GET', 'HEAD'].includes(method))) throw error;
    }
  }
  throw new Error('No reachable public address');
}
