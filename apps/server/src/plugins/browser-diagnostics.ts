import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Download, Page, Request } from 'playwright-core';

// Diagnostics never export cookies, bodies, credentials, query strings or fragments.
function publicUrl(raw: string) {
  const url = URL.parse(raw);
  return url && ['http:', 'https:'].includes(url.protocol)
    ? url.origin + url.pathname.slice(0, 4096) : '';
}

function record(list: string[], value: string) {
  list.push(value.replace(/((?:https?|wss?):\/\/[^\s?#]+)[?#][^\s]*/gi,'$1').slice(0,500));
  if (list.length > 100) list.shift();
}

export class PageDiagnostics {
  readonly errors: string[] = [];
  readonly consoleErrors: string[] = [];
  readonly failedRequests: string[] = [];

  log = (s: string) => record(this.errors, s);
  failure = (s: string) => { record(this.failedRequests, s); this.log(s); };

  constructor(page: Page) {
    const consoleError = (s: string) => { record(this.consoleErrors, s); this.log(s); };
    page.on('pageerror', e => consoleError(e.stack || e.message));
    page.on('console', m => {
      if (m.type() === 'error') consoleError(m.text()+' (line '+m.location().lineNumber+')');
    });
    page.on('response', r => {
      if (r.status() >= 400) this.failure(r.request().method()+' '+r.status()+' '+new URL(r.url()).pathname);
    });
    page.on('websocket', socket => {
      socket.on('socketerror', message => this.failure('WebSocket '+new URL(socket.url()).origin+' '+message));
    });
    page.on('requestfailed', r => {
      this.failure(r.method()+' '+publicUrl(r.url())+' '+(r.failure()?.errorText || 'failed'));
    });
    page.on('popup', popup => void popup.close().catch(e => this.log(String(e))));
  }

  clear() {
    this.errors.length = this.consoleErrors.length = this.failedRequests.length = 0;
  }
}

function startEntry(req: Request) {
  return {
    startedDateTime: new Date().toISOString(), time: 0,
    request: {
      method: req.method(), url: publicUrl(req.url()), httpVersion: '', cookies: [], headers: [],
      queryString: [], headersSize: -1, bodySize: -1,
    },
    response: {
      status: 0, statusText: '', httpVersion: '', cookies: [], headers: [], redirectURL: '',
      mimeType: '', content: { size: 0, mimeType: '' }, headersSize: -1, bodySize: -1,
    },
    cache: {}, timings: { send: 0, wait: 0, receive: 0 },
    resourceType: req.resourceType(), failed: false, errorText: '',
  };
}
type Entry = ReturnType<typeof startEntry>;

export interface DownloadRecord {
  id: string;
  suggestedFilename: string;
  url: string;
  savedPath: string;
  bytes: number;
  status: 'pending' | 'saved' | 'failed';
  createdAt: string;
  error?: string;
}

export class BrowserDiagnostics {
  private readonly requests = new WeakMap<Request, Entry>();
  private readonly timeline: Entry[] = [];
  private readonly downloads: DownloadRecord[] = [];
  private readonly pending = new Set<Promise<void>>();
  private directory?: Promise<string>;
  private closing?: Promise<void>;

  watch(page: Page) {
    const diagnostics = new PageDiagnostics(page);
    page.on('request', req => {
      const entry = startEntry(req);
      if (!entry.request.url) return;
      this.requests.set(req, entry);
      this.timeline.push(entry);
      if (this.timeline.length > 500) this.timeline.shift();
    });
    page.on('response', res => {
      const entry = this.requests.get(res.request());
      if (!entry) return;
      const response = entry.response;
      response.status = res.status();
      response.statusText = res.statusText().slice(0, 256);
      const headers = res.headers();
      response.content.mimeType = response.mimeType = (headers['content-type'] ?? '').split(';')[0].trim().slice(0, 128);
      if (headers.location) response.redirectURL = publicUrl(URL.parse(headers.location, res.url())?.href ?? '');
      void res.httpVersion().then(version => {
        response.httpVersion = entry.request.httpVersion = version;
      }, () => diagnostics.log('HTTP version unavailable'));
    });
    page.on('requestfailed', req => {
      const entry = this.finish(req);
      if (!entry) return;
      entry.failed = true;
      entry.errorText = req.failure()?.errorText ?? 'failed';
    });
    page.on('requestfinished', req => {
      const entry = this.finish(req);
      if (!entry) return;
      void req.sizes().then(sizes => {
        entry.request.bodySize = sizes.requestBodySize;
        if (entry.response.bodySize < 0) {
          entry.response.bodySize = sizes.responseBodySize;
          entry.response.content.size = Math.max(0, sizes.responseBodySize);
        }
      }, () => diagnostics.log('HTTP sizes unavailable'));
    });
    page.on('download', download => {
      if (this.closing || this.downloads.length >= 100) {
        diagnostics.failure('Download cancelled: session closed or 100 file limit reached');
        void download.cancel().catch(e => diagnostics.log(String(e)));
        return;
      }
      const work = this.save(download, diagnostics);
      this.pending.add(work);
      void work.finally(() => this.pending.delete(work));
    });
    return diagnostics;
  }

  // Chromium reports zero wire bytes for route.fulfill(). Measure the buffered
  // response once at the interception boundary, retaining only its size.
  recordBodySize(req: Request, size: number) {
    const entry = this.requests.get(req);
    if (entry) entry.response.bodySize = entry.response.content.size = size;
  }

  private finish(req: Request) {
    const entry = this.requests.get(req);
    if (!entry) return;
    const { responseStart, responseEnd } = req.timing();
    entry.time = responseEnd >= 0 ? responseEnd : Math.max(0, Date.now() - Date.parse(entry.startedDateTime));
    entry.timings.wait = responseStart >= 0 ? Math.min(responseStart, entry.time) : entry.time;
    entry.timings.receive = entry.time - entry.timings.wait;
    return entry;
  }

  exportHar() {
    return { log: { version: '1.2', creator: { name: 'O-Agent', version: '2.0' },
      entries: structuredClone(this.timeline) } };
  }

  listDownloads() { return structuredClone(this.downloads); }

  private async save(download: Download, diagnostics: PageDiagnostics) {
    const record: DownloadRecord = {
      id: randomUUID(), suggestedFilename: download.suggestedFilename().slice(0, 255),
      url: publicUrl(download.url()), savedPath: '', bytes: 0, status: 'pending', createdAt: new Date().toISOString(),
    };
    this.downloads.push(record);
    try {
      this.directory ??= mkdtemp(join(tmpdir(), 'o-agent-downloads-'));
      // The suggested name is untrusted metadata, never part of the filesystem path.
      const path = join(await this.directory, record.id + '.bin');
      await download.saveAs(path);
      const info = await stat(path);
      if (!info.isFile()) throw new Error('Download missing');
      record.bytes = info.size;
      record.savedPath = path;
      record.status = 'saved';
    } catch (error) {
      record.status = 'failed';
      record.error = String(error).slice(0, 350);
      diagnostics.failure('Download failed: ' + record.error);
    }
  }

  dispose() {
    return this.closing ??= (async () => {
      await Promise.all(this.pending);
      if (this.directory) await rm(await this.directory, { recursive: true, force: true, maxRetries: 3 });
    })();
  }
}
