import { randomBytes, createHash } from 'node:crypto';
import { endpoint, requestEndpoint, readJson } from '@harness/a2a';
import { newId } from '@harness/protocol';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore } from './store.js';
import { createHttpMcpClient, createStdioMcpClient, type Events, type McpTransportKind } from './mcp-transports.js';

export interface McpServerConfigInput {
  id?: string;
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  bearerToken?: string;
  enabled?: boolean;
}

export interface StoredMcpServer {
  id: string;
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  encryptedEnv?: string;
  url?: string;
  encryptedHeaders?: string;
  encryptedOAuth?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OAuthConfig {
  clientId: string;
  clientSecret?: string;
  authorizationUrl: string;
  tokenUrl: string;
  redirectUri: string;
  scope?: string;
}

async function metadata<T>(urls: string[]): Promise<T> {
  for (const url of new Set(urls)) {
    const response = await requestEndpoint(url, { method: 'GET', signal: AbortSignal.timeout(10000) }, false, [404, 405]);
    if (response.ok) return readJson<T>(response, 65536);
    await response.body?.cancel();
  }
  throw new Error('OAuth metadata unavailable');
}

// Discovery is for pre-registered public clients. Confidential clients must
// explicitly select their token endpoint before we send a client secret.
async function discoverOAuth(resource: string) {
  const url = endpoint(resource);
  const probe = await requestEndpoint(resource, { method: 'GET', headers: { accept: 'text/event-stream' },
    signal: AbortSignal.timeout(10000) }, false, [401, 403, 404, 405, 406]);
  const challenge = probe.headers.get('www-authenticate') ?? '';
  await probe.body?.cancel();
  const hint = /\bresource_metadata\s*=\s*"([^"]+)"/i.exec(challenge)?.[1];
  const root = url.origin + '/.well-known/oauth-protected-resource';
  const protectedResource = await metadata<{ resource: string; authorization_servers: string[] }>(
    hint ? [hint] : [root + url.pathname, root]);
  if (endpoint(protectedResource.resource).href !== url.href || !Array.isArray(protectedResource.authorization_servers))
    throw new Error('OAuth resource mismatch');
  const issuer = endpoint(protectedResource.authorization_servers[0]);
  const suffix = issuer.pathname.replace(/\/$/, '');
  const doc = await metadata<{ issuer: string; authorization_endpoint: string; token_endpoint: string;
    code_challenge_methods_supported?: string[] }>([
    issuer.origin + '/.well-known/oauth-authorization-server' + suffix,
    issuer.origin + '/.well-known/openid-configuration' + suffix,
    issuer.origin + suffix + '/.well-known/openid-configuration',
  ]);
  if (endpoint(doc.issuer).href !== issuer.href || !doc.code_challenge_methods_supported?.includes('S256'))
    throw new Error('Issuer or PKCE mismatch');
  return { authorizationUrl: doc.authorization_endpoint, tokenUrl: doc.token_endpoint };
}

interface OAuthGrant extends OAuthConfig {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

async function exchange(config: OAuthConfig, resource: string, grant: Record<string, string>): Promise<OAuthGrant> {
  const params = new URLSearchParams({ ...grant, resource, client_id: config.clientId });
  if (config.clientSecret) params.set('client_secret', config.clientSecret);
  const response = await requestEndpoint(config.tokenUrl, { method: 'POST',
    signal: AbortSignal.timeout(20000), headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params.toString() });
  const data = await readJson<{ access_token: string; token_type: string; expires_in?: number; refresh_token?: string }>(response, 65536);
  if (typeof data.access_token !== 'string' || !data.access_token || /\s/.test(data.access_token) ||
      (data.expires_in !== undefined && (!Number.isFinite(data.expires_in) || data.expires_in < 0)) ||
      data.token_type?.toLowerCase() !== 'bearer') throw new Error('Invalid OAuth response');
  return { ...config, accessToken: data.access_token, refreshToken: data.refresh_token ?? grant.refresh_token,
    expiresAt: data.expires_in === undefined ? undefined : Date.now() + Number(data.expires_in) * 1000 };
}

export class McpConfig {
  constructor(private readonly store: HarnessStore, private readonly vault: SecretVault) {}

  private readonly pending = new Map<string, {
    server: StoredMcpServer; config: OAuthConfig; verifier: string; expires: number;
  }>();
  local = false;

  async startOAuth(id: string, config: OAuthConfig) {
    const server = this.loadStored().find(s => s.id === id);
    if (!server?.url || server.transport === 'stdio' || !config.clientId) throw new Error('Invalid OAuth client');
    endpoint(server.url, this.local);
    if (!config.authorizationUrl && !config.tokenUrl && !config.clientSecret)
      config = { ...config, ...await discoverOAuth(server.url) };
    endpoint(config.tokenUrl);
    const url = endpoint(config.authorizationUrl);
    const redirect = new URL(config.redirectUri);
    if (redirect.username || redirect.password || redirect.hash ||
        (redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(redirect.hostname))))
      throw new Error('Invalid OAuth redirect URI');
    for (const [key, item] of this.pending) if (item.expires <= Date.now() || item.server.id === id) this.pending.delete(key);
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    this.pending.set(state, { server, config, verifier, expires: Date.now() + 600000 });
    url.search = new URLSearchParams({ response_type: 'code', client_id: config.clientId,
      redirect_uri: config.redirectUri, state, resource: server.url, scope: config.scope ?? '',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
    return { authorizationUrl: url.href };
  }

  async completeOAuth(state: string, code: string) {
    const flow = this.pending.get(state);
    if (!flow || !code || flow.expires <= Date.now())
      throw new Error('Invalid OAuth state');
    this.pending.delete(state);
    const { server, config, verifier } = flow;
    const grant = await exchange(config, server.url!, { grant_type: 'authorization_code', code,
      redirect_uri: config.redirectUri, code_verifier: verifier });
    const current = this.loadStored().find(s => s.id === server.id);
    if (!current || current.updatedAt !== server.updatedAt || current.url !== server.url) throw new Error('MCP configuration changed');
    return { ...current, enabled: true, encryptedOAuth: this.vault.encrypt(JSON.stringify(grant)),
      updatedAt: new Date().toISOString() };
  }

  client(srv: StoredMcpServer, events: Events) {
    const decode = (encrypted?: string): Record<string, string> => encrypted ? JSON.parse(this.vault.decrypt(encrypted)) : {};
    if (srv.transport === 'stdio')
      return createStdioMcpClient(srv.command!, srv.args ?? [], decode(srv.encryptedEnv), events);
    const headers = decode(srv.encryptedHeaders);
    let grant = srv.encryptedOAuth ? JSON.parse(this.vault.decrypt(srv.encryptedOAuth)) as OAuthGrant : undefined;
    let refresh: Promise<void> | undefined;
    const renew = async () => {
      if (!grant?.refreshToken) throw new Error('OAuth reauthorization required');
      const next = await exchange(grant, srv.url!, { grant_type: 'refresh_token', refresh_token: grant.refreshToken });
      const list = this.loadStored();
      const record = list.find(s => s.id === srv.id);
      if (!record || record.url !== srv.url || record.encryptedOAuth !== srv.encryptedOAuth)
        throw new Error('MCP configuration changed');
      record.encryptedOAuth = this.vault.encrypt(JSON.stringify(next));
      this.saveStored(list);
      srv.encryptedOAuth = record.encryptedOAuth;
      grant = next;
    };
    return createHttpMcpClient(srv.url!, this.local, async () => {
      if (grant?.expiresAt !== undefined && grant.expiresAt <= Date.now() + 5000) {
        refresh ??= renew().finally(() => { refresh = undefined; });
        await refresh;
      }
      const result = new Headers(headers);
      if (grant) result.set('authorization', 'Bearer ' + grant.accessToken);
      return Object.fromEntries(result.entries());
    }, srv.transport === 'sse', events);
  }

  loadStored(): StoredMcpServer[] {
    return this.store.getSetting<StoredMcpServer[]>('mcp_servers_config', []);
  }

  saveStored(list: StoredMcpServer[]): void {
    this.store.setSetting('mcp_servers_config', list);
    if (JSON.stringify(this.loadStored()) !== JSON.stringify(list)) throw new Error('MCP persistence failed');
  }

  prepare(input: McpServerConfigInput): StoredMcpServer {
    const name = input.name?.trim();
    if (!name) throw new Error('MCP 服务名称不能为空');
    if (input.transport === 'stdio' && !input.command?.trim()) {
      throw new Error('stdio 类型的 MCP 服务需要填写启动命令（command）');
    }
    if (input.transport !== 'stdio' && !input.url?.trim()) {
      throw new Error('HTTP/SSE 类型的 MCP 服务需要填写接口地址（url）');
    }

    const list = this.loadStored();
    const now = new Date().toISOString();
    const existingIdx = input.id ? list.findIndex((s) => s.id === input.id) : -1;
    const prev = existingIdx >= 0 ? list[existingIdx] : undefined;
    const id = prev?.id ?? input.id ?? newId('mcp');

    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('Invalid enabled');
    if (!['http', 'stdio', 'sse'].includes(input.transport) || !/^[\w-]{1,100}$/.test(id)) throw new Error('Invalid MCP configuration');
    if (input.transport !== 'stdio') endpoint(input.url!, this.local);
    const sameTarget = prev?.transport === input.transport && prev.url === input.url?.trim()
      && prev.command === input.command?.trim() && JSON.stringify(prev.args) === JSON.stringify(input.args);
    const headers = new Headers(input.headers);
    if (input.bearerToken) headers.set('authorization', 'Bearer ' + input.bearerToken);
    const encryptedEnv =
      input.env && Object.keys(input.env).length > 0
        ? this.vault.encrypt(JSON.stringify(input.env))
        : sameTarget && !input.env ? prev?.encryptedEnv : undefined;
    const encryptedHeaders =
      [...headers].length > 0
        ? this.vault.encrypt(JSON.stringify(Object.fromEntries(headers.entries())))
        : sameTarget && input.headers === undefined && input.bearerToken === undefined ? prev?.encryptedHeaders : undefined;

    const record: StoredMcpServer = {
      id,
      name,
      transport: input.transport,
      command: input.command?.trim() || undefined,
      args: Array.isArray(input.args) ? input.args.map(String) : undefined,
      encryptedEnv,
      url: input.url?.trim() || undefined,
      encryptedHeaders,
      encryptedOAuth: sameTarget && !headers.has("authorization") && input.bearerToken === undefined ? prev?.encryptedOAuth : undefined,
      enabled: input.enabled ?? prev?.enabled ?? true,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };

    return record;
  }

}
