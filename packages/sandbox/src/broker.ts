import net from 'node:net';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scheduleDeadline, pinnedFetch, isPrivateIp, safeResolveReal } from '@harness/kernel';
import type { PermissionManifest } from '@harness/protocol';

export interface BrokerViolationEvent {
  capabilityId: string;
  resource: 'fs.read' | 'fs.write' | 'http.fetch' | 'secret.get';
  target: string;
  reason: string;
  timestamp: string;
}

export { isPrivateIp } from '@harness/kernel';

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
  ) {}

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
    resource: 'fs.read' | 'fs.write',
  ): Promise<string> {
    if (allowedRoots.length === 0) {
      this.deny(resource, relPath, `Capability has no ${resource} grants in manifest`);
    }
    if (relPath.includes('\0')) this.deny(resource, relPath, 'Null bytes are not permitted in paths');
    const workspaceAbs = await fs.realpath(path.resolve(this.workspaceRoot));
    // The kernel resolves existing links and checks the nearest ancestor for new files.
    let realCandidate: string;
    try {
      realCandidate = await safeResolveReal(workspaceAbs, relPath);
    } catch {
      // Native filesystem errors can include absolute host paths.
      this.deny(resource, relPath, 'Path could not be resolved safely within the workspace');
    }

    const permitted = allowedRoots.some((allowed) => {
      const allowedAbs = path.resolve(workspaceAbs, allowed);
      const relative = path.relative(allowedAbs, realCandidate);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (!permitted) {
      this.deny(resource, relPath, `Path "${relPath}" is outside granted manifest prefixes`);
    }
    return realCandidate;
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

  async httpsFetch(
    rawUrl: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; body: string; totalBytes: number; truncated: boolean }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      this.deny('http.fetch', rawUrl, 'Malformed URL');
    }
    if (parsed.protocol !== 'https:') {
      this.deny('http.fetch', rawUrl, 'Only HTTPS protocol is allowed by broker policy');
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!this.manifest.netHttpsHosts.map((h) => h.toLowerCase()).includes(host)) {
      this.deny('http.fetch', rawUrl, `Host "${host}" is not in manifest netHttpsHosts allowlist`);
    }
    if (net.isIP(host) && isPrivateIp(host)) {
      this.deny('http.fetch', rawUrl, `Direct private/loopback IP "${host}" blocked`);
    }
    const controller = new AbortController();
    const cancel = scheduleDeadline(this.manifest.timeoutMs, () => controller.abort());
    try {
      const res = await pinnedFetch(parsed, {
        method: init?.method ?? 'GET', headers: init?.headers, body: init?.body,
        redirect: 'error', signal: controller.signal,
      }).catch(err => {
        if (controller.signal.aborted) throw err;
        return this.deny('http.fetch', rawUrl, String(err));
      });
      const decoder = new TextDecoder();
      let body = '';
      let totalBytes = 0;
      const reader = res.body?.getReader();
      try {
        while (reader) {
          const { value, done } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          // The manifest heap quota also protects the host from oversized RPCs.
          if (totalBytes > this.manifest.maxMemoryMb * 1024 ** 2) {
            await reader.cancel();
            this.deny('http.fetch', rawUrl, 'Response exceeds manifest memory quota');
          }
          body += decoder.decode(value, { stream: true });
        }
      } finally {
        reader?.releaseLock();
      }
      return { status: res.status, body: body + decoder.decode(), totalBytes, truncated: false };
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
