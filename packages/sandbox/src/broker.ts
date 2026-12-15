import { promises as fs } from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { PermissionManifest } from '@harness/protocol';

export interface BrokerViolationEvent {
  capabilityId: string;
  resource: 'fs.read' | 'fs.write' | 'http.fetch' | 'secret.get';
  target: string;
  reason: string;
  timestamp: string;
}

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 0) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const norm = ip.toLowerCase();
    return (
      norm === '::1' ||
      norm === '::' ||
      norm.startsWith('fc') ||
      norm.startsWith('fd') ||
      norm.startsWith('fe80:') ||
      norm.startsWith('::ffff:127.') ||
      norm.startsWith('::ffff:10.') ||
      norm.startsWith('::ffff:192.168.')
    );
  }
  return true;
}

/**
 * Zero-Trust Host Resource Broker (Patent 1 Security Core).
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
  ) {}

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
    resource: 'fs.read' | 'fs.write',
  ): Promise<string> {
    if (allowedRoots.length === 0) {
      this.deny(resource, relPath, `Capability has no ${resource} grants in manifest`);
    }
    const workspaceAbs = await fs.realpath(path.resolve(this.workspaceRoot));
    const candidate = path.resolve(workspaceAbs, relPath);

    // Check symlink-resolved realpath (or parent realpath for new files)
    let realCandidate: string;
    try {
      realCandidate = await fs.realpath(candidate);
    } catch {
      const parentReal = await fs.realpath(path.dirname(candidate)).catch(() => null);
      if (!parentReal) {
        this.deny(resource, relPath, `Parent directory does not exist inside workspace`);
      }
      realCandidate = path.join(parentReal, path.basename(candidate));
    }

    if (realCandidate !== workspaceAbs && !realCandidate.startsWith(workspaceAbs + path.sep)) {
      this.deny(resource, relPath, `Path traversal / symlink escape outside workspace blocked`);
    }

    const permitted = allowedRoots.some((allowed) => {
      const allowedAbs = path.resolve(workspaceAbs, allowed);
      return realCandidate === allowedAbs || realCandidate.startsWith(allowedAbs + path.sep);
    });
    if (!permitted) {
      this.deny(resource, relPath, `Path "${relPath}" is outside granted manifest prefixes`);
    }
    return realCandidate;
  }

  async readFile(relPath: string): Promise<string> {
    const abs = await this.resolveContainedPath(relPath, this.manifest.fsReadPaths, 'fs.read');
    const stat = await fs.stat(abs);
    if (stat.size > 4 * 1024 * 1024) {
      this.deny('fs.read', relPath, 'File exceeds 4 MiB broker read cap');
    }
    return fs.readFile(abs, 'utf8');
  }

  async writeFile(relPath: string, content: string): Promise<{ bytes: number }> {
    const abs = await this.resolveContainedPath(relPath, this.manifest.fsWritePaths, 'fs.write');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > 4 * 1024 * 1024) {
      this.deny('fs.write', relPath, 'Write payload exceeds 4 MiB broker cap');
    }
    await fs.writeFile(abs, content, 'utf8');
    return { bytes };
  }

  async httpsFetch(
    rawUrl: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; body: string }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      this.deny('http.fetch', rawUrl, 'Malformed URL');
    }
    if (parsed.protocol !== 'https:') {
      this.deny('http.fetch', rawUrl, 'Only HTTPS protocol is allowed by broker policy');
    }
    const host = parsed.hostname.toLowerCase();
    if (!this.manifest.netHttpsHosts.map((h) => h.toLowerCase()).includes(host)) {
      this.deny('http.fetch', rawUrl, `Host "${host}" is not in manifest netHttpsHosts allowlist`);
    }
    if (net.isIP(host) && isPrivateIp(host)) {
      this.deny('http.fetch', rawUrl, `Direct private/loopback IP "${host}" blocked`);
    }
    const records = await dns.lookup(host, { all: true }).catch(() => []);
    if (records.length === 0) {
      this.deny('http.fetch', rawUrl, `DNS resolution failed for "${host}"`);
    }
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        this.deny('http.fetch', rawUrl, `Resolved private IP ${rec.address} blocked (SSRF defense)`);
      }
    }

    const res = await fetch(parsed.toString(), {
      method: init?.method ?? 'GET',
      headers: init?.headers,
      body: init?.body,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(this.manifest.timeoutMs || 10000, 30000)),
    });
    const text = (await res.text()).slice(0, 512 * 1024);
    return { status: res.status, body: text };
  }

  getSecret(name: string): string {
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
