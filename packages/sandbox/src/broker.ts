import { pipeline } from 'node:stream/promises';
import { MIMEType } from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { isPrivateIp, requestHop, type FetchOptions } from './https.js';
import net from 'node:net';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scheduleDeadline, safeResolveReal } from '@harness/kernel';
import type { PermissionManifest } from '@harness/protocol';

export interface WebFetchHostBridge {
  webFetch(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export interface BrokerViolationEvent {
  capabilityId: string;
  resource: 'host.web_fetch' | 'fs.read' | 'fs.write' | 'http.fetch' | 'secret.get';
  target: string;
  reason: string;
  timestamp: string;
}

export { isPrivateIp };

// WHATWG Fetch HTTP-redirect fetch step 4 bounds even chains of unique URLs.
const maxRedirects = 20;

function responseDecoder(contentType?: string) {
  if (contentType) {
    try {
      const charset = new MIMEType(contentType).params.get('charset');
      if (charset) return new TextDecoder(charset);
    } catch (error) {
      // Malformed media types and unsupported charset labels use the UTF-8 default.
      if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    }
  }
  return new TextDecoder('utf-8');
}

/**
 * Zero-Trust Host Resource Broker.
 * Every L3 Release sidecar/worker accesses FS, HTTPS, and Secrets exclusively
 * through this broker, enforcing manifest grants, symlink containment,
 * SSRF private-IP rejection, and exact secret scoping.
 */
export class HostResourceBroker {
  private readonly violations: BrokerViolationEvent[] = [];

  constructor(
    private readonly capabilityId: string,
    private readonly workspaceRoot: string,
    private readonly manifest: PermissionManifest,
    private readonly secrets: ReadonlyMap<string, string> = new Map(),
    private readonly onViolation?: (event: BrokerViolationEvent) => void,
    private readonly hostBridge?: WebFetchHostBridge,
  ) {}

  async webFetch(args: unknown, signal?: AbortSignal) {
    if (!this.manifest.hostBridges?.includes('web_fetch') || !this.hostBridge)
      return this.deny('host.web_fetch', 'web_fetch', 'Host bridge permission denied');
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        !('url' in args) || typeof args.url !== 'string' ||
        Object.keys(args).some(key => key !== 'url' && key !== 'maxChars'))
      throw new Error('Invalid web_fetch bridge arguments');
    const maxChars = 'maxChars' in args ? args.maxChars : undefined;
    if (maxChars !== undefined && (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 0))
      throw new Error('Invalid maxChars');
    return this.hostBridge.webFetch({ url: args.url, ...(maxChars === undefined ? {} : { maxChars }) }, signal);
  }

  private readonly secretReads: string[] = [];

  getSecretReads() { return [...this.secretReads]; }

  executionLimits(request: { timeoutMs?: number; maxMemoryMb?: number }) {
    const { timeoutMs, maxMemoryMb } = this.manifest;
    return {
      timeoutMs: Math.min(request.timeoutMs ?? timeoutMs, timeoutMs),
      maxMemoryMb: Math.min(request.maxMemoryMb ?? maxMemoryMb, maxMemoryMb),
    };
  }

  getViolations(): BrokerViolationEvent[] {
    return [...this.violations];
  }

  private deny(resource: BrokerViolationEvent['resource'], target: string, reason: string): never {
    const event: BrokerViolationEvent = {
      capabilityId: this.capabilityId,
      resource,
      target,
      reason,
      timestamp: new Date().toISOString(),
    };
    this.violations.push(event);
    this.onViolation?.(event);
    throw new Error(`[BrokerDenied:${resource}] ${reason}`);
  }

  private async resolveContainedPath(
    relPath: string,
    allowedRoots: string[],
    resource: 'host.web_fetch' | 'fs.read' | 'fs.write',
  ): Promise<string> {
    if (allowedRoots.length === 0) {
      this.deny(resource, relPath, `Capability has no ${resource} grants in manifest`);
    }
    if (relPath.includes('\0')) this.deny(resource, relPath, 'Null bytes are not permitted in paths');
    // The kernel resolves existing links and checks the nearest ancestor for new files.
    let workspaceAbs: string;
    let realCandidate: string;
    try {
      workspaceAbs = await fs.realpath(path.resolve(this.workspaceRoot));
      realCandidate = await safeResolveReal(workspaceAbs, relPath);
    } catch {
      // Native filesystem errors can include absolute host paths.
      this.deny(resource, relPath, 'Path could not be resolved safely within the workspace');
    }

    for (const allowed of allowedRoots) {
      if (typeof allowed !== 'string' || !allowed || allowed.includes('\0')) continue;
      let allowedReal: string;
      try {
        allowedReal = await safeResolveReal(workspaceAbs, allowed);
      } catch {
        // An unresolvable or escaping prefix grants no access.
        continue;
      }
      // Native path.relative compares paths case-insensitively on Windows.
      const relative = path.relative(allowedReal, realCandidate);
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        return realCandidate;
      }
    }
    this.deny(resource, relPath, `Path "${relPath}" is outside granted manifest prefixes`);
  }

  async readFile(relPath: string): Promise<string> {
    const abs = await this.resolveContainedPath(relPath, this.manifest.fsReadPaths, 'fs.read');
    return fs.readFile(abs, 'utf8');
  }

  async writeFile(relPath: string, content: string): Promise<{ bytes: number }> {
    const abs = await this.resolveContainedPath(relPath, this.manifest.fsWritePaths, 'fs.write');
    const bytes = Buffer.byteLength(content, 'utf8');
    await fs.writeFile(abs, content, 'utf8');
    if (!(await fs.readFile(abs)).equals(Buffer.from(content))) throw new Error('Broker write verification failed');
    return { bytes };
  }

  private target(raw: string, base?: URL) {
    let url: URL;
    try {
      url = new URL(raw, base);
    } catch {
      this.deny('http.fetch', '[invalid URL]', 'Malformed URL');
    }
    if (url.username || url.password) this.deny('http.fetch', url.origin, 'URL credentials are prohibited');
    if (url.protocol !== 'https:') this.deny('http.fetch', url.origin, 'Only HTTPS protocol is allowed by broker policy');
    url.hash = '';
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!this.manifest.netHttpsHosts.some(h => h.toLowerCase() === host)) {
      this.deny('http.fetch', url.href, `Host "${host}" is not in manifest netHttpsHosts allowlist`);
    }
    if (/(^|\.)localhost\.?$/.test(host) || (net.isIP(host) && isPrivateIp(host))) {
      this.deny('http.fetch', url.href, `Direct private/loopback IP "${host}" blocked`);
    }
    return { url, host };
  }

  /** HTTPS only. Revalidate each manual redirect under one deadline and strip cross-origin credentials. */
  async httpsFetch(rawUrl: string, init: FetchOptions = {}, parent?: AbortSignal) {
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const cancel = scheduleDeadline(this.manifest.timeoutMs, () => controller.abort());
    try {
      let target = this.target(rawUrl);
      const seen = new Set<string>();
      for (;;) {
        const { url, host } = target;
        const method = init.method?.toUpperCase() ?? 'GET';
        const key = method + ' ' + url.href;
        if (seen.has(key) || seen.size > maxRedirects) this.deny('http.fetch', url.href, 'Redirect loop or limit exceeded');
        seen.add(key);
        const res = await requestHop(url, host, init, signal).catch(err => {
          signal.throwIfAborted();
          return this.deny('http.fetch', url.href, String(err));
        });
        const status = res.statusCode ?? 500;
        if ([301, 302, 303, 307, 308].includes(status)) {
          res.destroy();
          if (!res.headers.location) this.deny('http.fetch', url.href, 'Missing redirect Location');
          target = this.target(res.headers.location, url);
          if ((status === 303 && method !== 'HEAD') || (status !== 307 && status !== 308 && method === 'POST')) {
            const headers = new Headers(init.headers);
            for (const name of ['content-type', 'content-encoding', 'content-language', 'content-location']) headers.delete(name);
            init = { method: 'GET', headers: Object.fromEntries(headers.entries()) };
          }
          if (url.origin !== target.url.origin) {
            if (init.body !== undefined || !['GET', 'HEAD'].includes(init.method?.toUpperCase() ?? 'GET')) {
              this.deny('http.fetch', target.url.href, 'Cross-origin write redirect prohibited');
            }
            init = { method: init.method };
          }
          continue;
        }

        const decoder = responseDecoder(res.headers['content-type']);
        let body = '';
        let totalBytes = 0;
        const consume = async (chunks: AsyncIterable<Buffer>) => {
          for await (const chunk of chunks) {
            totalBytes += chunk.byteLength;
            // Apply the manifest heap quota to decoded bytes, including compressed responses.
            if (totalBytes > this.manifest.maxMemoryMb * 1024 ** 2) {
              this.deny('http.fetch', url.href, 'Response exceeds manifest memory quota');
            }
            body += decoder.decode(chunk, { stream: true });
          }
        };
        const encoding = res.headers['content-encoding']?.trim().toLowerCase();
        if (method === 'HEAD' || [204, 205, 304].includes(status)) res.destroy();
        else if (!encoding || encoding === 'identity') await pipeline(res, consume, { signal });
        else if (encoding === 'gzip' || encoding === 'x-gzip') await pipeline(res, createGunzip(), consume, { signal });
        else if (encoding === 'deflate') await pipeline(res, createInflate(), consume, { signal });
        else if (encoding === 'br') await pipeline(res, createBrotliDecompress(), consume, { signal });
        else {
          res.destroy();
          this.deny('http.fetch', url.href, 'Unsupported Content-Encoding');
        }
        signal.throwIfAborted();
        return { status, body: body + decoder.decode(), totalBytes, truncated: false };
      }
    } finally {
      cancel();
    }
  }

  getDeclaredSecretsSnapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const name of this.manifest.secretNames) {
      const value = this.secrets.get(name);
      if (value !== undefined) {
        out[name] = value;
      }
    }
    return out;
  }

  getSecret(name: string): string {
    this.secretReads.push(name);
    if (!this.manifest.secretNames.includes(name)) {
      this.deny('secret.get', name, `Secret "${name}" is not declared in manifest secretNames`);
    }
    const value = this.secrets.get(name);
    if (value === undefined) {
      this.deny('secret.get', name, `Secret "${name}" is not configured in vault`);
    }
    return value;
  }
}
