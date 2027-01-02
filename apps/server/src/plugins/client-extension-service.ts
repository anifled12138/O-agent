import { ExtensionWorkflows, validateFlows } from './extension-workflows.js';
import { registerResources } from './extension-resources.js';
import { permit, reserve, type Permit } from './extension-ledger.js';
import { CapabilityError, modelId, modelOperation, operationPrefix, operations, provideExtensionOperation, requests } from './extension-capabilities.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { VerificationSpec } from '@harness/runtime';
import type { Context } from 'hono';
import { getMimeType } from 'hono/utils/mime';
import { makeCoreContract, type Scope } from '@harness/kernel';
import { canonicalJSON, sha256Hex, type ClientExtensionEvent, type ClientExtensionListResponse,
  type ClientExtensionStoredReport, type ClientExtensionTicketResponse, type ClientExtensionView } from '@harness/protocol';
import type { RouteRegistrar, ServerRouteContext } from '../routes/context.js';
import { digest, directory, prepare, relativeFile, snapshot, type Files, localPackage } from '../plugin-bundle-archive.js';
import { wallpaper, clientManifest } from './builtin-wallpaper-extension.js';
import { rendererEvidence } from './client-extension-evidence.js';
import { extensionPlanner } from './extension-repair.js';

import { registerUiAuthoring } from './meta-tools.js';
import { authorFiles, authorManifest, checkModule, diagnostic, invalid, regions, validated } from '../plugin-bundle.js';

const actions = ['catalog', 'list', 'status', 'fork_dev', 'scaffold', 'set_dev', 'publish_dev', 'delete_dev'];
const key = 'client_extensions_state';

async function preflight(raw: Files, id: string) {
  const manifest = authorManifest(raw['plugin.json']);
  if (manifest.id !== id) invalid('manifest.id', 'Expected ' + id);
  if (!manifest.client) invalid('manifest.client', 'Missing client entry and execution');
  const { entry, style } = manifest.client;
  if (typeof raw[entry] !== 'string') invalid('manifest.client.entry', 'Missing UTF-8 file ' + entry);
  if (style && typeof raw[style] !== 'string') invalid('manifest.client.style', 'Missing UTF-8 file ' + style);
  await checkModule(entry, String(raw[entry]));
  return capture(raw, id);
}
const base = '/api/v2/client-extensions';
const builtin = wallpaper.manifest.id;
type State = Partial<Pick<ClientExtensionView, 'enabled' | 'devEnabled' | 'trusted' | 'trustReason'>> & { modelGrant?: string; grants?: Record<string, string>; permits?: Record<string, Permit> };
type Active = { view: ClientExtensionView; files: ReadonlyMap<string, Buffer> };
type Grant = { id: string; snapshot: Active; expires: number };
const css = (name: string) => name.toLowerCase().endsWith('.css');
// Wire contract uses the first 16 hexadecimal SHA-256 digits.
const short = (hash: string) => hash.substring(0, 16);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';

function capture(raw: Files, id: string) {
  const { manifest } = prepare(raw, '');
  const client = manifest.client;
  if (manifest.id !== id || !client) throw Error('Missing or mismatched client manifest');
  const roots = new Set(['client', ...[client.entry, client.style].flatMap(p =>
    p?.includes('/') ? [p.split('/')[0]] : [])]);
  const files = new Map<string, Buffer>();
  const modules: Files = Object.create(null), styles: Files = Object.create(null);
  for (const [name, value] of Object.entries(raw)) {
    const clientFile = name.includes('/') ? roots.has(name.split('/')[0]) :
      !client.entry.includes('/') || name === client.style;
    if (name !== 'plugin.json' && !clientFile) continue;
    const bytes = Buffer.from(value);
    files.set(name, bytes);
    if (name !== 'plugin.json') (css(name) ? styles : modules)[name] = bytes;
  }
  validateFlows(client.workflows, requests(client));
  const moduleRevision = short(client.maintenance || client.modelPurpose || client.capabilityRequests || client.workflows
    ? sha256Hex(digest(modules) + ':' + canonicalJSON(client)) : digest(modules));
  const styleRevision = Object.keys(styles).length ? short(digest(styles)) : 'none';
  const revision = short(sha256Hex(moduleRevision + ':' + styleRevision));
  return { files, manifest, info: { client, moduleRevision, styleRevision, revision } };
}

function validateId(id: string) {
  // A dev ID is a single portable filesystem component, never a drive or a relative path.
  if (!/^[a-zA-Z0-9._-]+$/.test(id) || id.toLowerCase() === '.dev' || Object.hasOwn(Object.prototype, id))
    throw Error('Invalid extension ID');
  return relativeFile(id);
}

async function input(c: Context) {
  const text = await c.req.text();
  const body: unknown = text ? JSON.parse(text) : {};
  if (!object(body)) throw Error('Expected a JSON object');
  return body;
}

class Extensions {
  readonly serverInstanceId = randomUUID();
  readonly devRootDir: string;
  private seq = 0;
  private active = new Map<string, Active>();
  private reports = new Map<string, Map<string, ClientExtensionStoredReport>>();
  private grants = new Map<string, Grant>();
  private streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private watcher?: FSWatcher;
  private parentWatcher?: FSWatcher;
  private debounce?: NodeJS.Timeout;
  private closed = false;
  private tail = Promise.resolve();
  private get manager() { return this.ctx.pluginBundleManager; }

  readonly flows: ExtensionWorkflows;
  private inflight = new Map<string, Set<AbortController>>();
  constructor(private ctx: ServerRouteContext) {
    registerResources(ctx, message => {
      this.send('data: ' + JSON.stringify({ type: 'notification', serverInstanceId: this.serverInstanceId,
        seq: ++this.seq, message }) + '\n\n');
      return this.streams.size;
    }, (sessionId,title) => this.send('data: ' + JSON.stringify({ type:'session-updated',
      serverInstanceId:this.serverInstanceId,seq:++this.seq,sessionId,title }) + '\n\n'));
    this.flows = new ExtensionWorkflows(ctx, () => this.list().extensions,
      (v,key,input,signal,session,job) => this.dispatch(v.id, { source:v.activeSource,moduleRevision:v.moduleRevision },
        key,input,signal,session,job));
    this.devRootDir = path.join(this.manager.pluginsRootDir, '.dev');
    ctx.kernel.services.subscribe(ctx.kernel.rootScope, ({ name }) => {
      if (name.startsWith(operationPrefix) && !this.closed) this.scheduleRefresh();
    });
    const unsubscribe = this.manager.subscribe(({ pluginId }) => {
      if (this.active.get(pluginId)?.view.activeSource === 'installed') this.revoke(pluginId);
      this.scheduleRefresh();
    });
    // SSE contract requires a heartbeat every 15 seconds.
    const timer = setInterval(() => {
      for (const [token, grant] of this.grants) if (grant.expires <= Date.now()) this.grants.delete(token);
      this.send(': heartbeat\n\n');
    }, 15_000);
    timer.unref();
    ctx.kernel.rootScope.effect('client-extensions', async () => {
      this.closed = true;
      unsubscribe();
      clearInterval(timer);
      clearTimeout(this.debounce);
      this.parentWatcher?.close();
      this.watcher?.close();
      await this.tail;
      for (const stream of this.streams) stream.close();
      this.streams.clear();
      this.grants.clear();
    });
    this.scheduleRefresh();
  }

  // Serialize disk snapshots, bundle notifications and read/modify/write operations.
  run<T>(fn: () => Promise<T> | T) {
    const result = this.tail.then(fn);
    this.tail = result.then(() => undefined, () => undefined); // Caller receives the original rejection.
    return result;
  }

  private scheduleRefresh(diskChange = false) {
    if (!this.closed) this.run(() => this.refresh(diskChange)).catch(e => console.error('Client extension refresh failed', e));
  }

  private async watchRoot(create = false) {
    await directory(this.manager.pluginsRootDir, true);
    if (this.closed) return;
    const changed = () => {
      clearTimeout(this.debounce);
      // Coalesce editor rename/write bursts per the dev watcher contract.
      this.debounce = setTimeout(() => this.scheduleRefresh(true), 60);
    };
    // A preview-only server must leave the plugins directory empty. Watch the
    // parent for replacement as well, since Linux watches follow the old inode.
    if (!this.parentWatcher) {
      const parent = watch(this.manager.pluginsRootDir, { persistent: false }, (event, name) => {
        if (name && name.toLowerCase() !== '.dev') return;
        if (event === 'rename') {
          this.watcher?.close();
          this.watcher = undefined;
        }
        changed();
      });
      this.parentWatcher = parent;
      parent.on('error', err => {
        console.error('Plugin directory watcher failed', err);
        parent.close();
      });
      parent.on('close', () => {
        this.parentWatcher = undefined;
        if (!this.closed) changed();
      });
    }
    try { await directory(this.devRootDir, create); }
    catch (e) { if (!create && missing(e)) return; throw e; }
    if (this.watcher || this.closed) return;
    const watcher = watch(this.devRootDir, { recursive: true, persistent: false }, changed);
    this.watcher = watcher;
    watcher.on('error', err => {
      console.error('Client extension watcher failed', err);
      watcher.close();
    });
    watcher.on('close', () => {
      if (this.watcher !== watcher) return;
      this.watcher = undefined;
      if (!this.closed) changed();
    });
  }

  private state() {
    return this.ctx.store.getSetting<Record<string, State>>(key, {});
  }

  private save(id: string, state?: State) {
    const store = this.ctx.store;
    store.withSessionWrite(() => {
      const all = this.state();
      if (state) all[id] = state;
      else delete all[id];
      store.setSetting(key, all);
      if (canonicalJSON(this.state()) !== canonicalJSON(all)) throw Error('Extension settings read-back failed');
    });
  }

  private async devFiles(id: string) {
    await directory(this.devRootDir);
    return snapshot(path.join(this.devRootDir, validateId(id)));
  }

  private async baseline(id: string) {
    if (this.manager.getBundle(id)?.client) return (await this.manager.checkedBundle(id)).files;
    if (id === builtin) return wallpaper.files;
    throw Error('No installed or builtin client');
  }

  private async resolve(id: string, state: State): Promise<Active | undefined> {
    const bundle = this.manager.getBundle(id);
    const installed = bundle?.client ? bundle : undefined;
    const devDir = path.join(this.devRootDir, validateId(id));
    let hasDev = false;
    try { await directory(devDir); hasDev = true; }
    catch (e) { if (!missing(e)) throw e; }
    // Keep standalone dev projects discoverable while switched off, without
    // admitting them to the renderer or shadowing a production source.
    const activeSource = state.devEnabled && hasDev ? 'dev' : installed ? 'installed'
      : id === builtin ? 'builtin' : hasDev ? 'dev' : undefined;
    if (!activeSource) return;
    const raw = activeSource === 'dev' ? await this.devFiles(id) : await this.baseline(id);
    const { manifest, files, info } = capture(raw, id);
    const { name, description, version, author } = manifest;
    // A local development grant cannot authorize a cloud renderer or another archive.
    const scope = activeSource === 'installed' ? 'installed:' + digest(raw)
      : activeSource === 'dev' ? 'dev:' + this.ctx.config.runtimeKind : 'builtin';
    const trusted = state.trustReason === scope ? !!state.trusted : activeSource === 'builtin';
    const enabled = state.enabled !== false && (activeSource !== 'dev' || !!state.devEnabled) &&
      (activeSource !== 'installed' ||
      !!installed?.enabled && installed.lifecycleState === 'mounted' && !installed.error);
    const declared = Object.entries(requests(info.client));
    const catalog = declared.length ? operations(this.ctx) : undefined;
    const access = declared.map(([key, purpose]) => {
      const { revision, description } = catalog?.get(key)?.info ?? {};
      const binding = scope + ':' + info.moduleRevision;
      const stored = state.grants?.[key];
      const grantedRevision = stored?.startsWith(binding + ':') ? stored.substring(binding.length + 1)
        : key === modelId && state.modelGrant === binding ? 'v1' : undefined;
      const allowed = !!revision && trusted && enabled && grantedRevision === revision;
      return { id: key, purpose, description, revision, allowed, policy: grantedRevision ? state.permits?.[key]?.policy : undefined, canRevoke: !!grantedRevision };
    });
    const view: ClientExtensionView = {
      id, name, description: description ?? '', version, author, activeSource, hasBuiltin: id === builtin,
      hasInstalled: !!installed, installedVersion: installed?.version, hasDev, devDir: hasDev ? devDir : undefined,
      devEnabled: !!state.devEnabled, enabled, trusted, trustReason: scope, ...info,
      access, modelAllowed: access.some(item => item.id === modelId && item.allowed),
      reports: [...(this.reports.get(id)?.values() ?? [])],
    };
    return { view, files };
  }

  private revoke(id: string) {
    for (const [token, grant] of this.grants) if (grant.id === id) this.grants.delete(token);
  }

  private apply(id: string, next?: Active) {
    const old = this.active.get(id)?.view;
    const view = next?.view;
    if (!view?.trusted || !view.enabled || old?.activeSource !== view.activeSource) this.revoke(id);
    if ((!old && !view) || (old && view && canonicalJSON(old) === canonicalJSON(view))) return;
    if (old) for (const item of old.access ?? []) {
      if (!view?.enabled || !view.trusted || view.error || view.moduleRevision !== old.moduleRevision ||
          view.activeSource !== old.activeSource || !view.access?.some(a => a.id === item.id && a.allowed && a.revision === item.revision))
        for (const ctrl of this.inflight.get(JSON.stringify([id,item.id])) ?? []) ctrl.abort();
    }
    if (next) this.active.set(id, next);
    else this.active.delete(id);
    if (old && (!view || old.moduleRevision !== view.moduleRevision || old.trustReason !== view.trustReason))
      this.flows.reconcile({ ...old, enabled:false });
    if (view) this.flows.reconcile(view);
    const meta = { serverInstanceId: this.serverInstanceId, seq: ++this.seq, id };
    const event: ClientExtensionEvent = !view ? { ...meta, type: 'removed' }
      : !view.enabled || (old?.activeSource === view.activeSource && old.trusted && !view.trusted)
        ? { ...meta, type: 'disabled' }
      : { ...meta, type: 'changed', extension: view };
    this.send('data: ' + JSON.stringify(event) + '\n\n');
  }

  async refresh(diskChange: boolean) {
    await this.watchRoot();
    const all = this.state();
    const projects = await fs.readdir(this.devRootDir, { withFileTypes: true }).catch(e => {
      if (missing(e)) return [];
      throw e;
    });
    const ids = new Set([builtin, ...this.active.keys(), ...Object.keys(all),
      ...projects.filter(p => p.isDirectory() && !p.name.startsWith('.remove-dev-')).map(p => p.name),
      ...this.manager.listBundles().filter(b => b.client).map(b => b.id)]);
    for (const id of ids) {
      try {
        const next = await this.resolve(id, all[id] ?? {});
        const old = this.active.get(id)?.view;
        // Directory events include editor temp files and identical writes. Keep discovery
        // metadata current without forcing a renderer update for the same content.
        if (diskChange && next && old && !old.error && old.activeSource === next.view.activeSource &&
            old.revision === next.view.revision && old.enabled === next.view.enabled && old.trusted === next.view.trusted) {
          this.active.set(id, next);
          continue;
        }
        this.apply(id, next);
      } catch (e) {
        console.error('Invalid client extension', id, e);
        const old = this.active.get(id);
        if (old) this.apply(id, { ...old, view: { ...old.view, enabled: false, error: String(e) } });
      }
    }
  }


  private async commit(id: string, patch: State, allowRemoval = false, verify?: (view?: ClientExtensionView) => boolean) {
    const prev = this.state()[id];
    const state = { ...prev, ...patch };
    await this.watchRoot();
    const selected = await this.resolve(id, state);
    if (!selected && !allowRemoval) throw Error('Extension not found');
    if (state.devEnabled && !selected?.view.hasDev) throw Error('Missing development source');
    if (patch.trusted !== undefined) state.trustReason = selected?.view.trustReason;
    if (patch.trusted === false || patch.enabled === false || patch.devEnabled === false) {
      delete state.modelGrant;
      delete state.grants;
      delete state.permits;
    }
    this.save(id, state);
    try {
      const next = await this.resolve(id, this.state()[id]);
      if ((verify && !verify(next?.view)) || next?.view.revision !== selected?.view.revision ||
          next?.view.trustReason !== selected?.view.trustReason ||
          next?.view.activeSource !== selected?.view.activeSource ||
          (patch.enabled !== undefined && patch.enabled !== next?.view.enabled) ||
          (patch.trusted !== undefined && patch.trusted !== next?.view.trusted))
        throw Error('Extension changed during verification');
      this.apply(id, next);
      return next?.view;
    } catch (e) {
      this.save(id, prev);
      throw e;
    }
  }

  async requestAccess(id: string, body: Record<string, unknown>) {
    const grant = body.allow === true ? permit(this.ctx,body.policy) : undefined;
    if (grant && String(body.capability).startsWith('mcp.') && grant.policy.scope !== 'once')
      throw Error('外部 MCP 工具需要逐次授权');
    if (grant && this.ctx.config.confirmExtensionAccess) {
      const view = await this.run(() => this.active.get(id)?.view);
      const item = view?.access?.find(a => a.id === body.capability);
      if (!view?.trusted || !view.enabled || !item?.revision || item.revision !== body.revision ||
          view.moduleRevision !== body.moduleRevision || view.activeSource !== body.source)
        throw Error('请刷新授权请求');
      const target = grant.policy.sessionId && this.ctx.store.getSession(grant.policy.sessionId);
      const detail = JSON.stringify({ extension: id, source:view.activeSource, module:view.moduleRevision,
        capability:item.id, provider:item.revision, description:item.description, purpose:item.purpose,
        session:target ? target.title : undefined, workspace:grant.workspace, policy:grant.policy,
        workflows:view.client.workflows?.filter(f => f.steps.some(s => s.use === item.id)).map(f => [f.id,f.on]) }, null, 2);
      if (!await this.ctx.config.confirmExtensionAccess(detail, typeof body.code === 'string' ? body.code : undefined))
        throw Error('用户未授权');
    }
    return this.run(() => this.setAccess(id,body,grant));
  }

  private async setAccess(id: string, body: Record<string, unknown>, grant?: Permit) {
    const view = this.active.get(validateId(id))?.view;
    const item = view?.access?.find(x => x.id === body.capability);
    if (!view?.trusted || !view.enabled || view.error || !item || (body.allow && !item.revision) ||
        body.source !== view.activeSource || body.moduleRevision !== view.moduleRevision ||
        item.revision !== body.revision || typeof body.allow !== 'boolean')
      throw Error('请刷新扩展和能力版本后重新授权');
    if (grant && grant.policy.scope !== 'session' && view.client.workflows?.some(f =>
        f.on === 'schedule' && f.steps[0].use === item.id))
      throw Error('定时工作流的首个能力需要绑定会话');
    const permits = { ...this.state()[id]?.permits };
    if (grant) permits[item.id] = grant;
    else delete permits[item.id];
    const grants = { ...this.state()[id]?.grants };
    if (body.allow) grants[item.id] = view.trustReason + ':' + view.moduleRevision + ':' + item.revision;
    else delete grants[item.id];
    const extension = await this.commit(id, { grants, permits, ...(item.id === modelId ? { modelGrant: undefined } : {}) }, false,
      next => next?.moduleRevision === view.moduleRevision && next.activeSource === view.activeSource &&
        !!next.access?.some(x => x.id === item.id && x.revision === item.revision && x.allowed === body.allow && x.canRevoke === body.allow));
    return { extension };
  }

  catalog() {
    return Array.from(operations(this.ctx).values(), op => op.info);
  }

  authorize(id: string, body: Record<string, unknown>, key: string) {
    const view = this.active.get(id)?.view;
    if (!view?.enabled || !view.trusted || view.error || view.moduleRevision !== body.moduleRevision ||
        view.activeSource !== body.source) throw new CapabilityError('请重新加载当前受信任的扩展版本', 403);
    const access = view.access?.find(item => item.id === key);
    if (!access) throw new CapabilityError('请在 manifest.client.capabilityRequests 中声明能力和用途', 403);
    const op = operations(this.ctx).get(key);
    if (!op) throw new CapabilityError('能力不可用，请检查提供工具的插件是否已安装并启用', 409);
    if (!access.allowed || op.info.revision !== access.revision)
      throw new CapabilityError('请在设置 → 扩展中为当前版本授权：' + key, 403);
    return op;
  }

  async dispatch(id: string, identity: Record<string,unknown>, key: string, args: Record<string, unknown>,
    signal: AbortSignal, sessionId?: string, workflow?: string) {
    const op = this.authorize(id,identity,key);
    const current = () => this.state()[id]?.permits?.[key];
    const grant = current() ?? { id: canonicalJSON([id,key,identity]), policy:{scope:'version' as const} };
    const finish = reserve(this.ctx,grant,id,key,sessionId,workflow);
    const handle = JSON.stringify([id,key]);
    const controller = new AbortController();
    const running = this.inflight.get(handle) ?? new Set<AbortController>();
    this.inflight.set(handle,running);
    running.add(controller);
    try {
      const result = await op.invoke(args, AbortSignal.any([signal,controller.signal]));
      if (controller.signal.aborted || this.authorize(id,identity,key).info.revision !== op.info.revision ||
          (current()?.id ?? grant.id) !== grant.id) throw new CapabilityError('能力授权已变化',409);
      finish('completed');
      return result;
    } catch (e) {
      finish(controller.signal.aborted ? 'revoked' : 'failed');
      throw e;
    } finally {
      running.delete(controller);
      if (!running.size) this.inflight.delete(handle);
    }
  }

  async update(id: string, body: Record<string, unknown>) {
    if (!Object.keys(body).length || Object.keys(body).some(k =>
      !['enabled', 'devEnabled', 'trusted'].includes(k) || typeof body[k] !== 'boolean'))
      throw Error('Expected enabled, devEnabled or trusted booleans');
    const extension = await this.commit(validateId(id), body);
    return { ok: true, extension };
  }

  async create(id: string, body: Record<string, unknown>, scaffold: boolean) {
    validateId(id);
    const supplied = authorFiles(body.files === undefined ? {} : body.files);
    if (body.trusted !== undefined && typeof body.trusted !== 'boolean') throw Error('Invalid trust');
    let files: Files;
    if (scaffold) {
      for (const field of ['description', 'entryCode', 'styleCss'])
        if (body[field] !== undefined && typeof body[field] !== 'string') invalid(field, 'Expected text');
      if (body.manifest !== undefined && Object.hasOwn(supplied, 'plugin.json'))
        invalid('manifest', 'Supply manifest or files[plugin.json], not both');
      const explicit = body.manifest !== undefined || Object.hasOwn(supplied, 'plugin.json');
      if (!explicit && !nonempty(body.name)) invalid('name', 'Required display name for scaffold');
      if (this.manager.getBundle(id) || id === builtin) throw Error('Use fork-dev for an existing extension');
      const manifest = explicit ? authorManifest(body.manifest === undefined ? supplied['plugin.json'] : body.manifest)
        : clientManifest(id, String(body.name), String(body.description ?? ''));
      delete supplied['plugin.json'];
      if (!manifest.client) invalid('manifest.client', 'Missing trusted-main client');
      // prepare() validates the same manifest on scaffold, reload and import.
      if (body.maintenance !== undefined)
        manifest.client!.maintenance = body.maintenance as ClientExtensionView['client']['maintenance'];
      const { entry, style } = manifest.client;
      if (body.entryCode !== undefined && Object.hasOwn(supplied, entry)) invalid('entryCode', 'Duplicate ' + entry);
      if (body.styleCss !== undefined && (!style || Object.hasOwn(supplied, style))) invalid('styleCss', 'Missing or duplicate style path');
      files = { ...supplied, 'plugin.json': JSON.stringify(manifest, null, 2) };
      if (body.entryCode !== undefined || (!explicit && !Object.hasOwn(files, entry)))
        files[entry] = String(body.entryCode ?? 'export async function activate(ctx) { ctx.host.toast(ctx.extensionId); }');
      if (style && (body.styleCss !== undefined || (!explicit && !Object.hasOwn(files, style))))
        files[style] = String(body.styleCss ?? '');
      authorFiles(files);
    } else files = await this.baseline(id);
    await preflight(files, id);
    const devDir = path.join(this.devRootDir, id);
    try { await directory(this.devRootDir); await fs.lstat(devDir); invalid('id', 'Development directory already exists'); }
    catch (e) { if (!missing(e)) throw e; }
    if (body.dryRun) return validated(files);
    await this.watchRoot(true);
    await fs.mkdir(devDir);
    try {
      for (const [name, data] of Object.entries(files)) {
        const dest = path.join(devDir, relativeFile(name));
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, data, { flag: 'wx' });
      }
      if (digest(await this.devFiles(id)) !== digest(files)) throw Error('Dev copy mismatch');
      const extension = await this.commit(id, { devEnabled: true, enabled: true,
        trusted: body.trusted ?? (this.ctx.config.runtimeKind === 'local') });
      return { ok: true, devDir, extension };
    } catch (e) {
      await fs.rm(devDir, { recursive: true });
      throw e;
    }
  }

  async remove(id: string) {
    const devDir = path.join(this.devRootDir, validateId(id));
    await directory(this.devRootDir);
    await directory(devDir);
    if (!(await fs.readdir(this.devRootDir)).includes(id)) throw Error('Dev directory name mismatch');
    const tomb = path.join(this.devRootDir, '.remove-dev-' + randomUUID());
    await fs.rename(devDir, tomb);
    try {
      if ((await fs.readdir(this.devRootDir)).includes(id)) throw Error('Dev directory still present');
      const state = this.state()[id];
      await this.commit(id, { devEnabled: false, ...(state?.trustReason?.startsWith('dev:')
        ? { trusted: undefined, trustReason: undefined } : {}) }, true);
    } catch (e) {
      await fs.rename(tomb, devDir);
      throw e;
    }
    await fs.rm(tomb, { recursive: true });
    return { ok: true };
  }

  async publish(id: string, body: Record<string, unknown>) {
    const raw = await this.devFiles(id);
    const { manifest, info } = await preflight(raw, id);
    const view = this.active.get(id)?.view;
    const evidence = view && rendererEvidence(view);
    if (view?.activeSource === 'dev' && view.revision === info.revision && evidence?.state === 'failed')
      throw Error('当前开发版本存在客户端运行错误，请修复后再发布');
    if (manifest.client?.maintenance) {
      if (view?.activeSource !== 'dev' || view.revision !== info.revision || evidence?.state !== 'mounted' ||
          evidence.reports.some(r => r.repair || r.phase !== 'active' || r.appliedRevision !== info.revision))
        throw Error('发布前请修正开发副本源码并通过当前版本的浏览器验收，不能发布依赖临时修复的版本');
    }
    const prior = this.manager.getBundle(id);
    const versions = this.ctx.store.plugins.versions(id);
    if (body.version !== undefined && !nonempty(body.version)) throw Error('Invalid version');
    let version = body.version ?? manifest.version;
    while (versions.some(v => v.version === version)) {
      const [major, minor, patch] = version.split(/[+-]/)[0].split('.');
      version = major + '.' + minor + '.' + (BigInt(patch) + 1n);
    }
    const pkg = localPackage(authorManifest({ ...manifest, version }), raw);
    const preview = this.manager.previewUpgrade(pkg);
    if (!preview.compatible) invalid('manifest.engineVersion', String(preview.incompatibleReason));
    if (body.dryRun) return validated(raw, preview.requiresApproval ? ['Upgrade requires approval'] : []);
    const published = await this.manager.importBundle(pkg);
    try {
      const checked = await this.manager.checkedBundle(id);
      if (published.version !== version || checked.rec.manifest.version !== version ||
          capture(checked.files, id).info.revision !== info.revision) throw Error('Published archive mismatch');
      const extension = await this.commit(id, { devEnabled: false });
      return { ok: true, version, extension };
    } catch (e) {
      if (prior) {
        await this.manager.rollback(id, prior.version);
        if (!prior.enabled) await this.manager.toggleBundle(id, false);
      } else if (!versions.length) await this.manager.deleteBundle(id);
      throw e;
    }
  }

  // Derive the scope from actual writes. A draft check never grants trust or publishes.
  checksFor(paths: readonly string[]): VerificationSpec[] {
    const ids = new Set<string>();
    for (const file of paths) {
      if (!path.isAbsolute(file)) continue;
      const rel = path.relative(this.devRootDir, file);
      const [id, name] = rel.split(path.sep);
      if (!name || !id || id === '..' || id.startsWith('.') || path.isAbsolute(rel)) continue;
      ids.add(id);
    }
    return [...ids].map(id => ({
      id: 'extension_draft|' + id, name: '扩展源码检查 ' + id, kind: 'custom', pauseOnUnchangedFailure: true,
      run: () => this.run(async () => {
        try {
          const raw = await this.devFiles(id);
          const { info } = await preflight(raw, id);
          for (const file of paths) {
            if (!path.isAbsolute(file)) continue;
            const name = path.relative(path.join(this.devRootDir, id), file).split(path.sep).join('/');
            if (name !== info.client.entry && /\.m?js$/i.test(name) && typeof raw[name] === 'string')
              await checkModule(name, raw[name]);
          }
          const view = this.active.get(id)?.view;
          if (view?.activeSource === 'dev' && view.enabled && view.trusted) {
            const evidence = rendererEvidence(view);
            if (view.revision !== info.revision || evidence.state !== 'mounted' || evidence.reports.some(r => r.repair))
              return { passed: false, summary: evidence.error || '开发稿尚未在客户端独立生效，请检查 status 并复现交互。' };
          }
          return { passed: true, summary: '开发稿语法通过 ' + info.revision + '，交互行为须单独验证。' };
        } catch (error) {
          return { passed: false, summary: String(error).slice(0, 800) + '。请修复开发稿，勿覆盖正式版。' };
        }
      }),
    }));
  }

  async verifyRelease(id: string, version: string, revision: string) {
    const active = this.active.get(id)?.view;
    if (!active || active.activeSource !== 'installed' || active.version !== version ||
        active.revision !== revision) return { passed: false, summary: '当前版本与发布记录不一致' };
    const archive = await this.resolve(id, this.state()[id]);
    const evidence = rendererEvidence(active);
    const passed = archive?.view.activeSource === 'installed' && archive.view.version === version &&
      archive.view.revision === revision && archive.view.enabled && archive.view.trusted &&
      evidence.state === 'mounted' && evidence.reports.every(r =>
        !r.repair && r.phase === 'active' && r.appliedRevision === revision);
    return { passed, summary: passed ? '正式版已由客户端加载 ' + revision :
      evidence.error || '尚未确认客户端加载正式版 ' + revision + '，请检查扩展状态和客户端连接' };
  }

  list(): ClientExtensionListResponse {
    return { serverInstanceId: this.serverInstanceId, seq: this.seq, devRootDir: this.devRootDir,
      extensions: Array.from(this.active.values(), a => a.view) };
  }

  private send(text: string) {
    const bytes = new TextEncoder().encode(text);
    for (const stream of this.streams) stream.enqueue(bytes);
  }

  events(signal: AbortSignal) {
    let sink: ReadableStreamDefaultController<Uint8Array>;
    const stop = () => {
      if (this.streams.delete(sink)) sink.close();
      signal.removeEventListener('abort', stop);
    };
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        sink = controller;
        this.streams.add(sink);
        signal.addEventListener('abort', stop, { once: true });
        const { serverInstanceId, seq, extensions } = this.list();
        const event: ClientExtensionEvent = { type: 'snapshot', serverInstanceId, seq, extensions };
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        if (signal.aborted) stop();
      },
      cancel: () => {
        this.streams.delete(sink);
        signal.removeEventListener('abort', stop);
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no' } });
  }

  ticket(id: string): ClientExtensionTicketResponse | undefined {
    const snapshot = this.active.get(id);
    if (!snapshot?.view.enabled || !snapshot.view.trusted || snapshot.view.error) return;
    const { activeSource: source, revision, moduleRevision, styleRevision, client } = snapshot.view;
    // 256 bits of bearer entropy, one-hour lifetime per capability contract.
    const ticket = randomBytes(32).toString('base64url');
    const expires = Date.now() + 3600_000;
    this.grants.set(ticket, { id, expires, snapshot });
    const url = (rev: string, name: string) => '/ext-client/' + ticket + '/' + rev + '/' +
      name.split('/').map(encodeURIComponent).join('/');
    return { id, source, ticket, revision, moduleRevision, styleRevision, expiresAt: new Date(expires).toISOString(),
      entryUrl: url(moduleRevision, client.entry), styleUrl: client.style && url(styleRevision, client.style) };
  }

  asset(token: string, rev: string, raw: string) {
    const grant = this.grants.get(token);
    if (!grant || grant.expires <= Date.now()) return;
    const current = this.active.get(grant.id)?.view;
    if (!current?.enabled || !current.trusted) return;
    let name: string;
    try { name = decodeURIComponent(raw); }
    catch { return; }
    const { view, files } = grant.snapshot;
    if (!files.has(name) || name === 'plugin.json' || name.includes('\\') || name.split('/').includes('..')) return;
    // CSS may resolve images and fonts relative to the stylesheet's revision.
    const styleAsset = rev === view.styleRevision && rev !== 'none' && !/\.(m?js|json)$/i.test(name);
    if (!styleAsset && (css(name) || rev !== view.moduleRevision)) return;
    const mime = /\.m?js$/i.test(name) ? 'text/javascript; charset=utf-8' :
      css(name) ? 'text/css; charset=utf-8' : getMimeType(name) ?? 'application/octet-stream';
    return new Response(new Uint8Array(files.get(name)!), { headers: { 'Content-Type': mime,
      'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' } });
  }

  report(c: Context, id: string, b: Record<string, unknown>) {
    const active = this.active.get(id);
    if (!active) return c.json({ error: 'Unknown extension' }, 404);
    const { clientId, bootId, generation, source, phase, attemptedRevision, appliedRevision, lastError } = b;
    if (!nonempty(clientId) || !nonempty(bootId) || !nonempty(attemptedRevision) ||
        typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0 ||
        (source !== 'builtin' && source !== 'installed' && source !== 'dev') ||
        (phase !== 'active' && phase !== 'activating' && phase !== 'degraded' && phase !== 'disabled' && phase !== 'quarantined') ||
        (appliedRevision !== undefined && !nonempty(appliedRevision)) ||
        (lastError !== undefined && (!object(lastError) || !nonempty(lastError.message) ||
          (lastError.stack !== undefined && typeof lastError.stack !== 'string'))))
      return c.json({ error: 'Invalid extension report' }, 400);
    const reports = this.reports.get(id) ?? new Map<string, ClientExtensionStoredReport>();
    const pair = JSON.stringify([clientId, bootId]);
    const prev = reports.get(pair);
    if (prev && generation < prev.generation) return c.json({ error: 'Stale generation' }, 409);
    const repair = (id === builtin || active.view.client.maintenance?.repair === 'visibility') &&
      phase === 'active' && typeof b.repair === 'string' &&
      /^(model|local|cached):(display|visibility|opacity)$/.test(b.repair) ? b.repair : undefined;
    reports.set(pair, { clientId, bootId, generation, source, phase, attemptedRevision, appliedRevision, repair,
      lastError: lastError as ClientExtensionStoredReport['lastError'], online: true, reportedAt: new Date().toISOString() });
    this.reports.set(id, reports);
    active.view = { ...active.view, reports: [...reports.values()] };
    return c.json({ ok: true, report: reports.get(pair) });
  }
}

export const registerClientExtensions: RouteRegistrar = (app, ctx) => {
  registerUiAuthoring(ctx);
  provideExtensionOperation(ctx.kernel, ctx.kernel.rootScope, modelOperation(ctx));
  const service = new Extensions(ctx);
  ctx.kernel.provideService(ctx.kernel.rootScope, 'projects.extensions', () =>
    service.run(() => service.list().extensions.flatMap(view => view.hasDev && view.devDir ? [{
      name: view.name, directory: view.devDir, pluginId: view.id, source: view.activeSource,
      version: view.version, revision: view.revision, state: rendererEvidence(view).state,
    }] : [])));
  ctx.kernel.provideService(ctx.kernel.rootScope, 'ops.extensionChecks',
    (paths: readonly string[]) => service.checksFor(paths));
  ctx.kernel.provideService(ctx.kernel.rootScope, 'ops.verifyRelease',
    (id: string, version: string, revision: string) =>
      service.run(() => service.verifyRelease(id, version, revision)));
  ctx.kernel.provideService(ctx.kernel.rootScope, 'ops.extensionActive', (id: string) =>
    service.run(() => {
      const view = service.list().extensions.find(e => e.id === id);
      if (!view?.enabled || !view.trusted || view.error) return false;
      const { state } = rendererEvidence(view);
      // A trusted archive can still be waiting for its first renderer report.
      return state === 'suspended' ? null : state === 'mounted';
    }));
  const plan = extensionPlanner(ctx);
  app.post(base + '/:id/repair', async c => {
    const body = await input(c).catch(() => null);
    if (!body) return c.json({ error: 'Expected extension evidence' }, 400);
    const view = service.list().extensions.find(v => v.id === c.req.param('id'));
    if (!view?.trusted || !view.enabled || view.error || view.revision !== body.revision ||
        (view.client.maintenance ? view.client.maintenance.repair !== 'visibility' : view.id !== builtin) ||
        view.activeSource !== body.source || !rendererEvidence(view).reports.some(r => r.clientId === body.clientId &&
          r.bootId === body.bootId && r.phase === 'degraded' && r.generation === body.generation &&
          r.attemptedRevision === view.revision && r.source === view.activeSource))
      return c.json({ error: 'Missing current extension failure' }, 409);
    // Do not block the extension service queue while the model is running.
    return c.json({ property: await plan(view.id, view.revision, body) });
  });
  app.get(base, c => service.run(async () => { await service.refresh(false); return c.json(service.list()); }));
  app.get(base + '/events', c => service.run(() => service.events(c.req.raw.signal)));
  app.get('/ext-client/:ticket/:rev/*', c => {
    const raw = new URL(c.req.url).pathname.replace(/^\/ext-client\/[^/]+\/[^/]+\//, '');
    return service.asset(c.req.param('ticket'), c.req.param('rev'), raw) ?? c.notFound();
  });
  app.post(base + '/:id/ticket', c => service.run(() => {
    const result = service.ticket(c.req.param('id')!);
    return result ? c.json(result) : c.json({ error: 'Client extension unavailable or untrusted' }, 403);
  }));
  const handle = (fn: (id: string, body: Record<string, unknown>, c: Context) => Promise<unknown> | Response) =>
    async (c: Context) => {
      try {
        const body = await input(c);
        const result = await service.run(() => fn(c.req.param('id') ?? '', body, c));
        return result instanceof Response ? result : c.json(result as object);
      } catch (e) { return c.json({ error: String(e) }, 400); }
    };
  app.get(base + '/capabilities', c => service.run(() => c.json({ capabilities: service.catalog() })));
  async function access(c: Context, legacy: boolean) {
    try {
      const body = await input(c);
      return c.json(await service.requestAccess(c.req.param('id')!,legacy ?
        { ...body, capability:modelId, revision:'v1' } : body));
    } catch (error) { return c.json({ error:String(error) },400); }
  }
  app.put(base + '/:id/access', c => access(c,false));
  app.put(base + '/:id/model-access', c => access(c,true));
  app.get(base + '/:id/workflow-settings', c => c.json({
    settings:ctx.store.plugins.kvGet(c.req.param('id')!, 'workflow.settings')?.value ?? {},
  }));
  app.put(base + '/:id/workflow-settings', handle(async (id,body) => {
    const view = service.list().extensions.find(v => v.id === id);
    if (!view?.trusted || !view.enabled || !view.client.workflows?.length ||
        view.moduleRevision !== body.moduleRevision || view.activeSource !== body.source || !object(body.settings))
      throw Error('工作流版本或设置无效');
    return { settings:ctx.store.plugins.kvSet(id,'workflow.settings',body.settings).value };
  }));
  app.get(base + '/:id/activity', c => {
    const db = ctx.store.plugins.db;
    const id = c.req.param('id')!;
    return c.json({ calls: db.prepare('SELECT id,capability,session,workflow,status,charged,created FROM extension_calls WHERE plugin=? ORDER BY rowid DESC').all(id),
      jobs: db.prepare('SELECT id,workflow,session,status,detail,created FROM extension_jobs WHERE plugin=? ORDER BY rowid DESC').all(id) });
  });
  app.post(base + '/:id/workflows/:name', async c => {
    const body = await input(c).catch(() => null);
    const view = await service.run(() => service.list().extensions.find(v => v.id === c.req.param('id')));
    if (!body || !nonempty(body.sessionId) || !view?.trusted || !view.enabled ||
        view.activeSource !== body.source || view.moduleRevision !== body.moduleRevision)
      return c.json({ error:'扩展或会话不可用' },403);
    try { return c.json(await service.flows.manual(view,c.req.param('name')!,body.sessionId)); }
    catch (e) { return c.json({ error:String(e) },400); }
  });
  async function invoke(c: Context, legacy: boolean) {
    const body = await input(c).catch(() => null);
    if (!body) return c.json({ error: '需要 JSON 对象' }, 400);
    const { source, moduleRevision, ...rest } = body;
    const key = legacy ? modelId : body.capability;
    const args = legacy ? rest : body.input;
    if (!nonempty(key) || !object(args)) return c.json({ error: '需要 capability 和 input' }, 400);
    try {
      await service.run(() => undefined);
      const result = await service.dispatch(c.req.param('id')!,{source,moduleRevision},key,args,c.req.raw.signal,
        typeof args.sessionId === 'string' ? args.sessionId : undefined);
      return c.json(result as object);
    } catch (e) {
      if (e instanceof CapabilityError) return c.json({ error: e.message, capability: key }, e.status);
      return c.json({ error: key === modelId ? '模型请求失败，请检查会话模型配置和服务商连接' : '能力调用失败，请检查提供方状态' }, 502);
    }
  }
  app.post(base + '/:id/complete', c => invoke(c, true));
  app.post(base + '/:id/invoke', c => invoke(c, false));
  app.post(base + '/:id/report', handle((id, body, c) => service.report(c, id, body)));
  app.put(base + '/:id/dev', handle((id, body) => service.update(id, body)));
  app.post(base + '/:id/fork-dev', handle((id, body) => service.create(id, body, false)));
  app.post(base + '/:id/publish-dev', handle((id, body) => service.publish(id, body)));
  app.post(base + '/scaffold', handle((_, body) => service.create(String(body.id ?? ''), body, true)));
  app.delete(base + '/:id/dev', handle(id => service.remove(id)));

  // Expose native Agent tool so O-Agent can fork, scaffold, edit, verify live browser reports, and publish
  // Open Client Extensions directly without needing the desktop HTTP Bearer token.
  ctx.kernel.provideService(ctx.kernel.rootScope, 'extensions.registerTool', (scope: Scope) =>
    ctx.kernel.registerScopedCapability(
    scope,
    makeCoreContract({
      pluginId: 'core:client-extensions',
      id: 'core.manage_client_extension',
      name: 'manage_client_extension',
      effectClass: 'compensatable',
      description:
        '管理 O-Agent 开放前端实时扩展（Open UI Runtime）：列出扩展与实机浏览器激活/报错状态（list/status）、派生内置或已安装扩展到可热重载的 .dev/ 目录（fork_dev）、新建实时扩展（scaffold）、开关或授权（set_dev）、发布正式版（publish_dev）或删除开发副本（delete_dev）。修改 .dev/<id>/client/ 下文件后会自动热重载，可用 status 回读实机生效结果与报错堆栈。catalog 列出可申请能力与输入结构。manifest.client.capabilityRequests 填写 {能力ID:用途}，用户在设置 → 扩展授权后调用 ctx.host.invoke(能力ID,input)。可用 manage_plugin 创建纯计算工具扩充目录。后台流程声明 client.workflows:[{id,on:"task.completed",steps:[{use:能力ID,map:"input => ({args:{sessionId: input.sessionId}})"}]}]，map 是 L1 纯函数，可读取 results、state、now、manual，返回 {skip:true} 跳过。用 ctx.host.runWorkflow(id,sessionId) 手动触发。需要模型时在 manifest.client.modelPurpose 声明用途，引导用户在设置的开放前端扩展中允许调用模型，再 await ctx.host.complete({sessionId,messages:[{role:"user",content:"..."}]}) 获取 {content}。按会话模型计费，勿读取或索要 Key，拒绝时保留原数据。',
      tags: ['core', 'ui', 'extensions'],
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            description: '操作类型 / actions: ' + actions.join(', '),
          },
          dryRun: { type: 'boolean', description: 'scaffold/fork_dev/publish_dev 只校验并返回 normalizedFiles、warnings，不写入' },
          files: { type: 'object', description: 'scaffold 相对路径到 UTF-8 源码，支持 Windows 分隔符及 plugin.json' },
          manifest: { type: 'object', description: 'scaffold 可选完整 plugin.json，替代 name 模板' },
          id: { type: 'string', description: '扩展 ID（如 oa.wallpaper 或 custom.clock）' },
          name: { type: 'string', description: 'scaffold 时使用的显示名称' },
          description: { type: 'string', description: 'scaffold 时使用的简短说明' },
          entryCode: { type: 'string', description: 'scaffold 时可选的 client/entry.mjs 初始源码' },
          maintenance: {
            type: 'object', additionalProperties: false, required: ['region', 'className', 'repair'],
            description: 'scaffold 创建常驻 UI 时填写。激活和热更新后验收唯一可见节点。条件显示面板请勿声明。发布前须修正源码并通过无临时修复的验收。',
            properties: {
              region: { type: 'string', description: 'ctx.mount 使用的区域: ' + regions.join(', ') },
              className: { type: 'string', description: '插件独有的 CSS 类名，不带点' },
              requireText: { type: 'boolean', description: '节点须有非空文字' },
              repair: { type: 'string', description: 'observe 仅诊断，visibility 允许临时移除单条隐藏样式' },
            },
          },
          styleCss: { type: 'string', description: 'scaffold 时可选的 client/style.css 初始样式' },
          version: { type: 'string', description: 'publish_dev 时可选的 SemVer 版本号' },
          enabled: { type: 'boolean', description: 'set_dev 时启停扩展' },
          devEnabled: { type: 'boolean', description: 'set_dev 时开启或退出开发态覆盖' },
          trusted: { type: 'boolean', description: 'set_dev 时授予或撤销主渲染器执行信任' },
        },
        required: ['action'],
      },
    }),
    async (args) => {
      const action = String(args.action ?? '').trim();
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      return service.run(async () => {
        if (!actions.includes(action)) invalid('action', 'Unknown action', actions);
        if (args.maintenance !== undefined && action !== 'scaffold')
          invalid('maintenance', 'Only scaffold accepts maintenance. Edit client.maintenance in the development manifest.');
        if (args.dryRun && !['scaffold', 'fork_dev', 'publish_dev'].includes(action))
          invalid('action', 'dryRun supports authoring only', ['scaffold', 'fork_dev', 'publish_dev']);
        if (action !== 'scaffold' && (args.files !== undefined || args.manifest !== undefined))
          invalid('files', 'Only scaffold accepts manifest/files. Edit the development copy before publish_dev.');
        if (action === 'catalog') {
          const capabilities = service.catalog();
          return { output: { capabilities }, summary: '可申请的扩展能力：' + capabilities.length };
        }
        if (action !== 'list' && !id) invalid('id', 'Required extension ID');
        if (action === 'list') {
          const out = service.list();
          return { output: { ...out }, summary: `已列出 ${out.extensions.length} 个开放前端扩展` };
        }
        if (action === 'status') {
          const out = service.list();
          const ext = out.extensions.find((e) => e.id === id);
          if (!ext) throw new Error(`未找到扩展 ${id}`);
          const runtime = rendererEvidence(ext);
          return {
            output: { devRootDir: out.devRootDir, extension: { ...ext, reports: runtime.reports }, state: runtime.state },
            summary: `扩展 ${id} 渲染状态：${runtime.state}`,
          };
        }
        if (action === 'fork_dev') {
          const out = await service.create(id, args, false);
          return { output: { ...out }, summary: args.dryRun ? '预检通过，未写入' : `已将 ${id} 派生至开发热重载目录` };
        }
        if (action === 'scaffold') {
          const out = await service.create(id, args, true);
          return { output: { ...out }, summary: args.dryRun ? '预检通过，未写入' : `已创建实时前端扩展 ${id}` };
        }
        if (action === 'set_dev') {
          const { action: _action, id: _id, dryRun: _dry, ...patch } = args;
          const out = await service.update(id, patch);
          return { output: { ...out }, summary: `已更新扩展 ${id} 状态` };
        }
        if (action === 'publish_dev') {
          const out = await service.publish(id, args);
          return { output: { ...out }, summary: args.dryRun ? '预检通过，未写入' : `已发布扩展 ${id} 正式版` };
        }
        if (action === 'delete_dev') {
          const out = await service.remove(id);
          return { output: { ...out }, summary: `已删除扩展 ${id} 开发副本` };
        }
        invalid('action', 'Unknown action', actions);
      }).catch(error => {
        const output = { ...diagnostic(error), actions };
        if (args.dryRun) return { output, summary: output.error.message };
        throw new Error(JSON.stringify(output), { cause: error });
      });
    },
  ));
};
