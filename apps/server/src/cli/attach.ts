import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunStatus } from '@harness/protocol';
import type { ChatSession } from '../store.js';
import type { StreamEvent } from '../agent-runner.js';
import { display, readStdin, writeJson, type Args } from './args.js';
import { exitCodeForRunStatus } from './run.js';

export interface LiveEndpoint {
  source: 'remote' | 'desktop-live';
  url: string;
  token: string;
  pid?: number;
  dataDir?: string;
  endpointPath?: string;
}

interface EndpointFilePayload {
  pid?: number;
  backendPid?: number | null;
  port?: number;
  url?: string;
  token?: string;
  dataDir?: string;
  startedAt?: string;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export function defaultDesktopDataDirs(): string[] {
  const dirs: string[] = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    dirs.push(path.join(appData, '@harness', 'desktop', 'data'));
  } else if (process.platform === 'darwin') {
    dirs.push(path.join(os.homedir(), 'Library', 'Application Support', '@harness', 'desktop', 'data'));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    dirs.push(path.join(xdg, '@harness', 'desktop', 'data'));
  }
  return dirs;
}

async function probeHealth(url: string, token: string): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${url.replace(/\/$/, '')}/api/v2/health`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data?.ok === true;
  } catch {
    return false;
  }
}

export async function discoverLiveEndpoint(args: Args): Promise<LiveEndpoint | null> {
  if (args.flags.standalone) return null;

  const explicitUrl = args.flags.url || process.env.O_AGENT_URL;
  if (explicitUrl) {
    const url = explicitUrl.trim().replace(/\/$/, '');
    const token = (args.flags.token ?? process.env.HARNESS_AUTH_TOKEN ?? '').trim();
    return { source: 'remote', url, token };
  }

  const candidateDirs = new Set<string>();
  if (args.flags['data-dir']) {
    candidateDirs.add(path.resolve(args.flags['data-dir']));
  } else if (process.env.HARNESS_DATA_DIR) {
    candidateDirs.add(path.resolve(process.env.HARNESS_DATA_DIR));
  } else {
    for (const d of defaultDesktopDataDirs()) candidateDirs.add(path.resolve(d));
  }

  for (const dir of candidateDirs) {
    const endpointPath = path.join(dir, 'desktop-endpoint.json');
    if (!fs.existsSync(endpointPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(endpointPath, 'utf8')) as EndpointFilePayload;
      if (!raw || typeof raw.url !== 'string' || !raw.url.trim()) continue;
      if (typeof raw.pid === 'number' && !isProcessAlive(raw.pid)) continue;
      const url = raw.url.trim().replace(/\/$/, '');
      const token = typeof raw.token === 'string' ? raw.token : '';
      if (await probeHealth(url, token)) {
        return {
          source: 'desktop-live',
          url,
          token,
          pid: raw.pid,
          dataDir: raw.dataDir || dir,
          endpointPath,
        };
      }
    } catch {
      // Ignore malformed or unreadable endpoint file
    }
  }
  return null;
}

export class LiveDesktopClient {
  constructor(readonly endpoint: LiveEndpoint) {}

  async request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T> {
    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const headers: Record<string, string> = {};
    if (this.endpoint.token) headers.Authorization = `Bearer ${this.endpoint.token}`;
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(`${this.endpoint.url}${normalizedPath}`, {
      method: method.toUpperCase(),
      headers,
      body: payload,
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // Keep raw text
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? String((parsed as { error: unknown }).error)
          : text || `HTTP ${res.status}`;
      throw new Error(`HTTP ${res.status}: ${msg}`);
    }
    return parsed as T;
  }

  async streamTurn(
    sessionId: string,
    body: Record<string, unknown>,
    onEvent: (ev: StreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.endpoint.token) headers.Authorization = `Bearer ${this.endpoint.token}`;
    const res = await fetch(`${this.endpoint.url}/api/v2/sessions/${encodeURIComponent(sessionId)}/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new Error(`Stream failed (HTTP ${res.status}): ${text}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const blocks = buf.split('\n\n');
      buf = blocks.pop() ?? '';
      for (const block of blocks) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;
        try {
          onEvent(JSON.parse(dataLines.join('\n')) as StreamEvent);
        } catch {
          // Ignore non-JSON comments/heartbeats
        }
      }
    }
  }
}

function parseJsonFlag(raw: string | undefined, flagName: string): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON for --${flagName}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function resolvePrompt(args: Args): Promise<string> {
  const fromFlag = args.flags.prompt;
  const fromStdin = await readStdin();
  const prompt = [fromFlag, fromStdin].filter((s) => s && s.trim()).join('\n\n').trim();
  if (!prompt && (args.command === 'resume' || (args.command === 'run' && args.flags.resume))) return '继续';
  if (!prompt) throw new Error('Expected --prompt "<text>" or piped stdin');
  return prompt;
}

export const LIVE_ONLY_COMMANDS = new Set([
  'status',
  'sessions',
  'steer',
  'stop',
  'compact',
  'slash',
  'ext',
  'tools',
  'appearance',
  'settings',
  'api',
]);

export async function checkReleaseManifest(args: Args): Promise<number> {
  const base = process.env.O_AGENT_UPDATE_URL?.trim() || 'https://github.com/anifled12138/O-agent/releases/latest/download/';
  const response = await fetch(base.replace(/\/?$/, '/') + 'windows-update.json', {
    signal: AbortSignal.timeout(60_000), // Match the CLI read-only check deadline.
  });
  if (!response.ok) throw Error('版本清单不可用 HTTP ' + response.status);
  const manifest = await response.json() as { version?: string; commit?: string; runtimeBundle?: { file?: string } };
  const latestVersion = manifest?.version;
  if (typeof latestVersion !== 'string' || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(latestVersion)) {
    throw Error('版本清单无效');
  }
  const ok = Boolean(args.flags['check-only']);
  const commit = manifest.commit || null;
  const runtimeBundle = Boolean(manifest.runtimeBundle?.file);
  const error = ok ? null : '未连接到运行中的 O-Agent Desktop，未应用更新';
  display(args, { ok, updated: false, latestVersion, commit, runtimeBundle, error }, [
    [`最新版本 ${latestVersion}`, `commit ${commit || '未知'}`, `runtimeBundle ${runtimeBundle ? '可用' : '无'}`, error]
      .filter(Boolean).join(' / '),
  ]);
  return ok ? 0 : 1;
}

interface UpdateResult {
  requestId: string;
  ok: boolean;
  updated: boolean;
  deferred: boolean;
  kind: string;
  currentVersion: string;
  latestVersion: string;
  error?: string;
}

function readUpdateFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function requestDesktopUpdate(dataDir: string, args: Args): Promise<number> {
  const requestId = randomUUID();
  const checkOnly = Boolean(args.flags['check-only']);
  const request = path.join(dataDir, 'update-request.json');
  const result = path.join(dataDir, 'update-result.json');
  const lock = request + '.lock';
  const tmp = request + '.' + requestId + '.tmp';
  const payload = JSON.stringify({ requestId, checkOnly, force: true, requestedAt: new Date().toISOString() });
  // Desktop IPC contract: poll every 200 ms for up to 60 s (check) or 180 s (apply).
  const deadline = Date.now() + (checkOnly ? 60_000 : 180_000);
  // A single result slot must stay reserved until the requesting CLI has read its reply.
  let reserved = false;
  try {
    const prior = readUpdateFile<{ requestedAt: string; checkOnly: boolean }>(lock);
    if (prior) {
      const expires = Date.parse(prior.requestedAt) + (prior.checkOnly ? 60_000 : 180_000);
      if (Date.now() <= expires) throw Error('已有 CLI 正在等待更新结果');
      fs.rmSync(lock, { force: true });
    }
    fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx', flush: true });
    if (fs.readFileSync(tmp, 'utf8') !== payload) throw Error('更新请求回读失败');
    fs.linkSync(tmp, lock);
    reserved = true;
    fs.renameSync(tmp, request);
    for (;;) {
      const reply = readUpdateFile<UpdateResult>(result);
      if (reply?.requestId === requestId) {
        const summary = reply.error || (reply.updated ? '已更新' : reply.kind === 'none' ? '已是最新版本' : '可更新');
        display(args, reply, [
          [summary, reply.currentVersion, reply.latestVersion, reply.kind].filter(Boolean).join(' / '),
        ]);
        return reply.ok === true ? 0 : 1;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error('等待 Desktop 更新结果超时，更新状态未知');
      await delay(Math.min(remaining, 200));
    }
  } finally {
    fs.rmSync(tmp, { force: true });
    if (reserved) {
      for (const file of [request, lock]) {
        if (readUpdateFile<{ requestId: string }>(file)?.requestId === requestId) fs.rmSync(file, { force: true });
      }
    }
  }
}

export async function dispatchLiveCommand(client: LiveDesktopClient, args: Args): Promise<number | null> {
  const { command, positionals, flags } = args;

  switch (command) {
    case 'update': {
      const { source, dataDir } = client.endpoint;
      if (source === 'desktop-live' && dataDir) return requestDesktopUpdate(dataDir, args);
      if (flags['check-only']) return checkReleaseManifest(args);
      const error = 'o-agent update 仅支持本地 O-Agent Desktop 热更新，请移除 --url 或使用 --check-only';
      display(args, { ok: false, updated: false, error }, [error]);
      return 1;
    }
    case 'status': {
      if (flags.session) {
        const { runs, latestInvocations, latestVerifications, activeLease } = await client.request<{
          runs: { id: string; status: string; updatedAt: string }[];
          latestInvocations: { toolName: string; status: string; startedAt: string; finishedAt?: string }[];
          latestVerifications: { status: string; attempt: number }[];
          activeLease: unknown;
        }>('GET', '/api/v2/sessions/' + encodeURIComponent(flags.session) + '/runs?limit=1');
        const run = runs[0], last = latestInvocations.at(-1), gate = latestVerifications.at(-1);
        const out = { sessionId: flags.session, runId: run?.id, status: run?.status ?? 'idle',
          leased: !!activeLease, tools: latestInvocations.length,
          lastTool: last && { name: last.toolName, status: last.status, at: last.finishedAt ?? last.startedAt },
          verification: gate && { attempt: gate.attempt, status: gate.status } };
        display(args, out, [out.status + ' / ' + out.tools + ' tools',
          ...(last ? [last.toolName + ' ' + last.status + ' ' + out.lastTool?.at] : []),
          ...(gate ? ['verification ' + gate.attempt + ' ' + gate.status] : [])]);
        return 0;
      }
      const [health, sessionsRes, extRes] = await Promise.all([
        client.request<Record<string, unknown>>('GET', '/api/v2/health'),
        client.request<{ sessions: ChatSession[] }>('GET', '/api/v2/sessions'),
        client.request<{ extensions: Array<{ id: string; activeSource: string; enabled: boolean }> }>(
          'GET',
          '/api/v2/client-extensions',
        ).catch(() => ({ extensions: [] })),
      ]);
      const out = {
        mode: client.endpoint.source,
        url: client.endpoint.url,
        pid: client.endpoint.pid ?? null,
        dataDir: client.endpoint.dataDir ?? null,
        health,
        sessionCount: sessionsRes.sessions.length,
        activeSessions: sessionsRes.sessions.filter((s) => s.status !== 'idle').map((s) => ({
          id: s.id,
          title: s.title,
          status: s.status,
        })),
        clientExtensions: extRes.extensions.map((e) => ({
          id: e.id,
          source: e.activeSource,
          enabled: e.enabled,
        })),
      };
      display(args, out, [
        `mode: ${out.mode} (${out.url})`,
        `sessions: ${out.sessionCount} (active: ${out.activeSessions.length})`,
        `client extensions: ${out.clientExtensions.map((e) => `${e.id}[${e.source}]`).join(', ') || 'none'}`,
      ]);
      return 0;
    }

    case 'sessions': {
      const sub = positionals[0] ?? 'list';
      if (sub === 'list') {
        const res = await client.request<{ sessions: ChatSession[] }>('GET', '/api/v2/sessions');
        display(
          args,
          res,
          res.sessions.map((s) => `${s.id} [${s.status}] ${s.title} (${s.workspaceDir})`),
        );
        return 0;
      }
      if (sub === 'show') {
        const sid = positionals[1] || flags.session;
        if (!sid) throw new Error('Expected sessions show <sessionId>');
        const res = await client.request<Record<string, unknown>>('GET', `/api/v2/sessions/${encodeURIComponent(sid)}`);
        writeJson(res);
        return 0;
      }
      if (sub === 'new') {
        const res = await client.request<{ session: ChatSession }>('POST', '/api/v2/sessions', {
          title: flags.title || undefined,
          workspaceDir: flags.workspace ? path.resolve(flags.workspace) : undefined,
          permissionProfile: flags.permission || (flags['allow-all'] ? 'full_auto' : undefined),
          providerId: flags.provider || undefined,
          model: flags.model || undefined,
        });
        display(args, res, [`created ${res.session.id} (${res.session.title})`]);
        return 0;
      }
      if (sub === 'delete') {
        const sid = positionals[1] || flags.session;
        if (!sid) throw new Error('Expected sessions delete <sessionId>');
        const res = await client.request<Record<string, unknown>>('DELETE', `/api/v2/sessions/${encodeURIComponent(sid)}`);
        display(args, res, [`deleted ${sid}`]);
        return 0;
      }
      throw new Error(`Unknown sessions subcommand: ${sub}`);
    }

    case 'run':
    case 'resume': {
      const prompt = await resolvePrompt(args);
      let sessionId = command === 'resume' ? positionals[0] || flags.resume : flags.resume || flags.session;
      if (command === 'resume' && !sessionId) throw new Error('Expected resume <sessionId>');

      if (!sessionId) {
        const created = await client.request<{ session: ChatSession }>('POST', '/api/v2/sessions', {
          title: flags.title || `[CLI] ${prompt.slice(0, 28)}`,
          workspaceDir: flags.workspace ? path.resolve(flags.workspace) : process.cwd(),
          permissionProfile: flags.permission || (flags['allow-all'] ? 'full_auto' : undefined),
          providerId: flags.provider || undefined,
          model: flags.model || undefined,
        });
        sessionId = created.session.id;
      } else if (flags['allow-all'] || flags.permission) {
        await client.request('PATCH', `/api/v2/sessions/${encodeURIComponent(sessionId)}`, {
          permissionProfile: flags.permission || 'full_auto',
        });
      }

      const abort = new AbortController();
      const onSig = () => abort.abort();
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
      let finalRunStatus: RunStatus | undefined;
      let finalMessage: unknown;
      let finalError: string | undefined;

      try {
        await client.streamTurn(
          sessionId,
          {
            content: prompt,
            taskMode: command === 'resume' || flags.resume ? 'continue' : undefined,
            providerId: flags.provider || undefined,
            model: flags.model || undefined,
            effort: flags.effort || undefined,
          },
          (ev) => {
            if (ev.type === 'approval_required' && flags['allow-all']) {
              void client
                .request('POST', `/api/v2/sessions/${encodeURIComponent(sessionId!)}/approvals/${encodeURIComponent(ev.approval.id)}`, {
                  decision: 'allow',
                })
                .catch(() => {});
            }
            if (args.jsonl) {
              writeJson({ ...ev, sessionId }, true);
            } else if (!args.json) {
              if (ev.type === 'text_delta') process.stdout.write(ev.delta);
              if (ev.type === 'tool_result') {
                const detail = (ev.tool.summary ?? ev.tool.error ?? ev.tool.status).replace(/\s+/g, ' ').slice(0, 160);
                process.stderr.write(`\n[tool] ${ev.tool.name}: ${detail}\n`);
              }
            }
            if (ev.type === 'done') {
              finalRunStatus = ev.runStatus;
              finalMessage = ev.message;
            } else if (ev.type === 'error') {
              finalError = ev.error;
            }
          },
          abort.signal,
        );
      } finally {
        process.off('SIGINT', onSig);
        process.off('SIGTERM', onSig);
      }

      if (finalError) throw new Error(finalError);
      if (args.json) {
        writeJson({
          ok: finalRunStatus === 'completed',
          sessionId,
          runStatus: finalRunStatus ?? 'interrupted',
          message: finalMessage,
        });
      } else if (!args.jsonl) {
        process.stdout.write('\n');
      }
      if (!finalRunStatus && !args.json && !args.jsonl)
        console.error('连接已结束，尚未确认最终状态。请运行 o-agent status --session ' + sessionId);
      return exitCodeForRunStatus(finalRunStatus);
    }

    case 'steer': {
      const sid = positionals[0] || flags.session;
      if (!sid) throw new Error('Expected steer <sessionId> --prompt "..."');
      const content = await resolvePrompt(args);
      const mode = flags.mode === 'follow_up' ? 'follow_up' : 'steer';
      const res = await client.request<Record<string, unknown>>(
        'POST',
        `/api/v2/sessions/${encodeURIComponent(sid)}/steer`,
        { content, mode },
      );
      display(args, res, [`steered ${sid} (${mode})`]);
      return 0;
    }

    case 'stop': {
      const sid = positionals[0] || flags.session;
      if (!sid) throw new Error('Expected stop <sessionId>');
      const res = await client.request<Record<string, unknown>>(
        'POST',
        `/api/v2/sessions/${encodeURIComponent(sid)}/stop`,
      );
      display(args, res, [`stopped ${sid}`]);
      return 0;
    }

    case 'compact': {
      const sid = positionals[0] || flags.session;
      if (!sid) throw new Error('Expected compact <sessionId>');
      const res = await client.request<Record<string, unknown>>(
        'POST',
        `/api/v2/sessions/${encodeURIComponent(sid)}/compact`,
        { focus: flags.focus || undefined },
      );
      display(args, res, [JSON.stringify(res)]);
      return 0;
    }

    case 'slash': {
      const sid = positionals[0] || flags.session;
      const cmdRaw = positionals[1] || '';
      const cmd = cmdRaw.replace(/^\//, '').toLowerCase();
      if (!cmd) throw new Error('Expected slash <sessionId> <command>');
      if (cmd === 'compact') {
        if (!sid) throw new Error('Expected sessionId for /compact');
        const res = await client.request<Record<string, unknown>>(
          'POST',
          `/api/v2/sessions/${encodeURIComponent(sid)}/compact`,
          { focus: flags.focus || undefined },
        );
        display(args, res, [JSON.stringify(res)]);
        return 0;
      }
      if (cmd === 'status') {
        if (!sid) throw new Error('Expected sessionId for /status');
        const res = await client.request<Record<string, unknown>>('GET', `/api/v2/sessions/${encodeURIComponent(sid)}`);
        writeJson(res);
        return 0;
      }
      if (cmd === 'diff') {
        if (!sid) throw new Error('Expected sessionId for /diff');
        const res = await client.request<Record<string, unknown>>('GET', `/api/v2/sessions/${encodeURIComponent(sid)}/git/status`);
        writeJson(res);
        return 0;
      }
      if (cmd === 'new') {
        const res = await client.request<{ session: ChatSession }>('POST', '/api/v2/sessions', {
          workspaceDir: flags.workspace ? path.resolve(flags.workspace) : process.cwd(),
        });
        display(args, res, [`created ${res.session.id}`]);
        return 0;
      }
      throw new Error(`Unsupported CLI slash command: /${cmd}`);
    }

    case 'ext': {
      const sub = positionals[0] ?? 'list';
      if (sub === 'list') {
        const res = await client.request<{
          devRootDir: string;
          extensions: Array<{
            id: string;
            name: string;
            activeSource: string;
            version: string;
            enabled: boolean;
            trusted: boolean;
            devEnabled: boolean;
            revision: string;
            reports: Array<{ phase: string; appliedRevision?: string; lastError?: { message: string } }>;
          }>;
        }>('GET', '/api/v2/client-extensions');
        display(
          args,
          res,
          res.extensions.map((e) => {
            const rep = e.reports[0];
            const status = rep ? `${rep.phase}${rep.lastError ? `(${rep.lastError.message})` : ''}` : 'no-client';
            return `${e.id} [${e.activeSource} v${e.version}] enabled=${e.enabled} trusted=${e.trusted} rev=${e.revision.slice(0, 8)} client=${status}`;
          }),
        );
        return 0;
      }
      if (sub === 'status') {
        const id = positionals[1];
        if (!id) throw new Error('Expected ext status <id>');
        const res = await client.request<{ devRootDir: string; extensions: Array<{ id: string }> }>(
          'GET',
          '/api/v2/client-extensions',
        );
        const found = res.extensions.find((e) => e.id === id);
        if (!found) throw new Error(`Unknown extension: ${id}`);
        writeJson({ devRootDir: res.devRootDir, extension: found });
        return 0;
      }
      if (sub === 'fork-dev') {
        const id = positionals[1];
        if (!id) throw new Error('Expected ext fork-dev <id>');
        const res = await client.request<Record<string, unknown>>(
          'POST',
          `/api/v2/client-extensions/${encodeURIComponent(id)}/fork-dev`,
          {},
        );
        display(args, res, [`forked ${id} to ${String(res.devDir ?? '')}`]);
        return 0;
      }
      if (sub === 'scaffold') {
        const id = positionals[1];
        if (!id) throw new Error('Expected ext scaffold <id> --name "..."');
        const bodyObj = (parseJsonFlag(flags.body, 'body') as Record<string, unknown> | undefined) ?? {};
        const res = await client.request<Record<string, unknown>>('POST', '/api/v2/client-extensions/scaffold', {
          ...bodyObj,
          id,
          name: flags.name || (bodyObj.name as string | undefined) || id,
          description: flags.description || (bodyObj.description as string | undefined),
        });
        display(args, res, [`scaffolded ${id} at ${String(res.devDir ?? '')}`]);
        return 0;
      }
      if (sub === 'set') {
        const id = positionals[1];
        if (!id) throw new Error('Expected ext set <id> [--enable|--disable|--dev-on|--dev-off|--trust|--untrust]');
        const patch: Record<string, boolean> = {};
        if (flags.enable) patch.enabled = true;
        if (flags.disable) patch.enabled = false;
        if (flags['dev-on']) patch.devEnabled = true;
        if (flags['dev-off']) patch.devEnabled = false;
        if (flags.trust) patch.trusted = true;
        if (flags.untrust) patch.trusted = false;
        const res = await client.request<Record<string, unknown>>(
          'PUT',
          `/api/v2/client-extensions/${encodeURIComponent(id)}/dev`,
          patch,
        );
        display(args, res, [`updated ${id}`]);
        return 0;
      }
      if (sub === 'publish') {
        const id = positionals[1];
        if (!id) throw new Error('Expected ext publish <id> [--version <semver>]');
        const res = await client.request<Record<string, unknown>>(
          'POST',
          `/api/v2/client-extensions/${encodeURIComponent(id)}/publish-dev`,
          flags.version ? { version: flags.version } : {},
        );
        display(args, res, [`published ${id} v${String(res.version ?? '')}`]);
        return 0;
      }
      if (sub === 'delete-dev') {
        const id = positionals[1];
        if (!id) throw new Error('Expected ext delete-dev <id>');
        const res = await client.request<Record<string, unknown>>(
          'DELETE',
          `/api/v2/client-extensions/${encodeURIComponent(id)}/dev`,
        );
        display(args, res, [`deleted dev source for ${id}`]);
        return 0;
      }
      throw new Error(`Unknown ext subcommand: ${sub}`);
    }

    case 'tools': {
      const res = await client.request<{ tools: Array<{ name: string; tier: string; enabled: boolean }> }>(
        'GET',
        '/api/v2/tools',
      );
      display(
        args,
        res,
        (res.tools ?? []).map((t) => `${t.name} [${t.tier}] enabled=${t.enabled}`),
      );
      return 0;
    }

    case 'appearance': {
      const sub = positionals[0] ?? 'get';
      if (sub === 'get') {
        const res = await client.request<Record<string, unknown>>('GET', '/api/v2/settings/appearance');
        writeJson(res);
        return 0;
      }
      if (sub === 'set') {
        const body = parseJsonFlag(flags.body, 'body');
        if (!body || typeof body !== 'object') throw new Error('Expected appearance set --body \'{...}\'');
        const res = await client.request<Record<string, unknown>>('PUT', '/api/v2/settings/appearance', body);
        writeJson(res);
        return 0;
      }
      throw new Error(`Unknown appearance subcommand: ${sub}`);
    }

    case 'settings': {
      const sub = positionals[0] ?? 'get';
      if (sub === 'get') {
        const [composer, notifications, appearance] = await Promise.all([
          client.request<Record<string, unknown>>('GET', '/api/v2/settings/composer-defaults').catch(() => ({})),
          client.request<Record<string, unknown>>('GET', '/api/v2/settings/notifications').catch(() => ({})),
          client.request<Record<string, unknown>>('GET', '/api/v2/settings/appearance').catch(() => ({})),
        ]);
        writeJson({ composerDefaults: composer, notifications, appearance });
        return 0;
      }
      throw new Error(`Unknown settings subcommand: ${sub}`);
    }

    case 'api': {
      const method = (positionals[0] || 'GET').toUpperCase();
      const apiPath = positionals[1];
      if (!apiPath) throw new Error('Expected api <METHOD> <path> [--body \'{...}\']');
      const body = flags.body !== undefined ? parseJsonFlag(flags.body, 'body') : undefined;
      const res = await client.request<unknown>(method, apiPath, body);
      writeJson(res);
      return 0;
    }

    case 'plugins': {
      if ((positionals[0] ?? 'list') === 'list') {
        const res = await client.request<Record<string, unknown>>('GET', '/api/v2/plugins');
        writeJson(res);
        return 0;
      }
      return null;
    }

    case 'mcp': {
      if ((positionals[0] ?? 'list') === 'list') {
        const res = await client.request<Record<string, unknown>>('GET', '/api/v2/mcp/servers');
        writeJson(res);
        return 0;
      }
      return null;
    }

    case 'events': {
      const limit = flags.limit ? Number(flags.limit) : 20;
      const res = await client.request<Record<string, unknown>>('GET', `/api/v2/events?limit=${limit}`);
      writeJson(res);
      return 0;
    }

    default:
      return null;
  }
}
