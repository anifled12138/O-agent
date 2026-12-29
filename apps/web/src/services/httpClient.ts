export const AUTH_STORAGE_KEY = 'o_agent_token';
const authEvents = new EventTarget();

export function getAuthToken(): string {
  return localStorage.getItem(AUTH_STORAGE_KEY) ?? '';
}

export function setAuthToken(token: string) {
  if (token) localStorage.setItem(AUTH_STORAGE_KEY, token);
  else clearAuthToken();
}

export function clearAuthToken() {
  localStorage.removeItem(AUTH_STORAGE_KEY);
}

export function onAuthExpired(listener: () => void) {
  authEvents.addEventListener('expired', listener);
  return () => authEvents.removeEventListener('expired', listener);
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function responseError(res: Response): Promise<ApiError> {
  const fallback = `请求失败 (HTTP ${res.status})`;
  const text = await res.text();
  try {
    const body = JSON.parse(text);
    const message = body?.error?.message ?? body?.error ?? body?.message;
    return new ApiError(res.status, typeof message === 'string' && message ? message : fallback);
  } catch {
    return new ApiError(res.status, text && !text.trimStart().startsWith('<') ? text : fallback);
  }
}

// The login form verifies a candidate token before persisting it.
type RequestOptions = RequestInit & { token?: string };

export async function authFetch(url: string, { token, ...init }: RequestOptions = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const bearer = token ?? getAuthToken();
  if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers });
  } catch (err) {
    if (init.signal?.aborted) throw err;
    throw new ApiError(0, '无法连接服务，请检查网络和节点状态');
  }
  if (!res.ok) {
    // A late response must never invalidate a newer login.
    if (res.status === 401 && token === undefined && bearer && bearer === getAuthToken()) {
      clearAuthToken();
      authEvents.dispatchEvent(new Event('expired'));
    }
    throw await responseError(res);
  }
  return res;
}

export async function apiFetch<T>(url: string, init?: RequestOptions): Promise<T> {
  const res = await authFetch(url, init);
  if (res.status === 204 || res.status === 205) return undefined as T;
  try {
    return await res.json() as T;
  } catch (err) {
    if (init?.signal?.aborted) throw err;
    throw new ApiError(res.status, '服务返回了无效的 JSON 数据');
  }
}

export type DataSourceKind = 'live' | 'unavailable' | 'auth_required' | 'error';
export type DomainState =
  | { source: 'live' }
  | { source: Exclude<DataSourceKind, 'live'>; error: string };
export type DomainResult<T> = DomainState & { data: T };

export function domainFailure(err: unknown): DomainState {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403) {
      return { source: 'auth_required', error: '需要访问权限，请检查服务端鉴权配置和访问令牌' };
    }
    if ([0, 404, 409, 502, 503, 504].includes(err.status)) {
      return { source: 'unavailable', error: err.message };
    }
  }
  return { source: 'error', error: err instanceof Error ? err.message : '请求失败' };
}

// Reads only. Mutations must propagate errors to the action that initiated them.
export async function fetchDomain<T>(fetcher: () => Promise<T>, emptyFallback: T): Promise<DomainResult<T>> {
  try {
    const data = await fetcher();
    if (data === undefined || data === null) throw new Error('服务未返回所需数据');
    return { source: 'live', data };
  } catch (err) {
    return { ...domainFailure(err), data: emptyFallback };
  }
}

export function getDomain<T>(url: string) {
  return fetchDomain(() => apiFetch<T>(url), null);
}

export async function subscribeAuthSse<T>(
  url: string,
  onEvent: (event: T) => void,
  init: RequestInit = {},
): Promise<void> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'text/event-stream');
  const res = await authFetch(url, { ...init, headers });
  if (!res.body || !res.headers.get('content-type')?.includes('text/event-stream')) {
    throw new ApiError(res.status, '服务未返回事件流');
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  function dispatch(frame: string) {
    const data = frame.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data) return;
    let event: T;
    try {
      event = JSON.parse(data);
    } catch {
      throw new ApiError(res.status, '事件流包含无效的 JSON 数据');
    }
    onEvent(event);
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const frames = (buffer + value).split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      frames.forEach(dispatch);
    }
    if (buffer) dispatch(buffer);
  } catch (err) {
    await reader.cancel(err);
    throw err;
  } finally {
    reader.releaseLock();
  }
}
