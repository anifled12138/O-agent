import { newId, type A2AAgentCard, type A2APeerRecord, type A2ATaskSummary,
  type A2ATaskState, type RunStatus } from '@harness/protocol';
import { endpoint, readJson, requestEndpoint, rpcFrames } from './transport.js';

export * from './transport.js';
export const A2A_PACKAGE_VERSION = '2.0.0';

export interface A2ABridgeService {
  getLocalAgentCard(baseUrl: string): A2AAgentCard;
  listPeers(): A2APeerRecord[];
  discoverPeer(agentCardUrl: string): Promise<A2AAgentCard>;
  delegateTask(peerId: string, prompt: string, sessionId?: string): Promise<A2ATaskSummary>;
}

export function agentCard(baseUrl: string) {
  return {
    name: 'O-Agent', description: 'Run a budgeted task in an isolated workspace',
    protocolVersion: '0.3.0', preferredTransport: 'JSONRPC',
    url: new URL('/api/v2/a2a/rpc', baseUrl).href, version: A2A_PACKAGE_VERSION,
    capabilities: { streaming: true, pushNotifications: false },
    authentication: { schemes: ['Bearer'] },
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, security: [{ bearer: [] }],
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    skills: [{ id: 'task', name: 'O-Agent task', description: 'Submit a text task and retrieve its verified response', tags: ['agent'] }],
  };
}

const states: Record<RunStatus, A2ATaskState> = {
  created: 'submitted', queued: 'submitted', running: 'working', verifying: 'working',
  waiting_approval: 'input-required', waiting_user: 'input-required', paused: 'input-required',
  completed: 'completed', cancelled: 'canceled', interrupted: 'failed', failed: 'failed',
  needs_reconciliation: 'failed', budget_exhausted: 'failed',
};
export const taskState = (status: RunStatus) => states[status];
export const terminal = (state: A2ATaskState) => ['completed', 'failed', 'canceled'].includes(state);
export const boundary = (state: A2ATaskState) => terminal(state) || state === 'input-required';

export function promptText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 64000) throw new Error('Invalid prompt');
  return value.trim();
}

export function wireTask(task: A2ATaskSummary) {
  const message = task.error || (task.state === 'input-required' ? task.outputSummary : undefined);
  return {
    kind: 'task', id: task.id, contextId: task.sessionId ?? task.id,
    status: { state: task.state, timestamp: task.updatedAt,
      message: message ? { kind: 'message', role: 'agent', messageId: task.id + '-' + task.updatedAt,
        parts: [{ kind: 'text', text: message }] } : undefined },
    artifacts: task.state === 'completed' && task.outputSummary
      ? [{ artifactId: task.id + '-text', name: 'response', parts: [{ kind: 'text', text: task.outputSummary }] }] : [],
  };
}

function authorization(token?: string): Record<string, string> {
  if (!token) return {};
  if (typeof token !== 'string' || /[\s\x00-\x1f]/.test(token)) throw new Error('Invalid Bearer token');
  return { authorization: 'Bearer ' + token };
}

function containsCredential(data: unknown, token: string) {
  const json = JSON.stringify(data);
  return token.length >= 8 ? json.includes(token) :
    json.includes(JSON.stringify(token)) || json.includes('Bearer ' + token);
}

export async function discoverPeer(raw: string, token?: string): Promise<A2AAgentCard> {
  const url = endpoint(raw);
  const headers = authorization(token);
  const signal = AbortSignal.timeout(12000);
  let res = await requestEndpoint(url.href, { method: 'GET', signal }, false, token ? [401, 403] : []);
  if (!res.ok) {
    await res.body?.cancel();
    res = await requestEndpoint(url.href, { method: 'GET', signal, headers });
  }
  const card = await readJson<A2AAgentCard>(res, 256 * 1024);
  if (!card || typeof card.name !== 'string' || !card.name.trim() ||
      typeof card.description !== 'string' || typeof card.version !== 'string' ||
      !Array.isArray(card.skills) || !card.capabilities || typeof card.url !== 'string' ||
      !Array.isArray(card.defaultInputModes) || !Array.isArray(card.defaultOutputModes))
    throw new Error('Invalid Agent Card');
  if (endpoint(card.url).origin !== url.origin) throw new Error('Cross-origin Agent Card endpoint');
  if (token && containsCredential(card, token)) throw new Error('Reflected credential');
  return card;
}

type Part = { kind: string; text?: string };
type Artifact = { artifactId: string; parts: Part[] };
interface Result {
  kind: 'task' | 'message' | 'status-update' | 'artifact-update';
  id?: string; taskId?: string; messageId?: string; contextId?: string;
  parts?: Part[]; artifacts?: Artifact[]; artifact?: Artifact; append?: boolean;
  status?: { state: string; message?: { parts: Part[] } };
}
export type RemoteUpdate = Pick<A2ATaskSummary, 'state' | 'outputSummary' | 'error'> & { remoteId: string };
const textParts = (parts?: Part[]) => (parts ?? []).filter(p => p.kind === 'text').map(p => p.text).join('');

export async function callPeer(card: A2AAgentCard, token: string | undefined, method: string,
  params: Record<string, unknown>, update: (event: RemoteUpdate) => void, signal?: AbortSignal) {
  const id = newId('rpc');
  const res = await requestEndpoint(card.url, {
    method: 'POST', headers: { ...authorization(token), 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.any([AbortSignal.timeout(method.startsWith('tasks/') ? 20000 : 630000), ...(signal ? [signal] : [])]),
  });
  const artifacts = new Map<string, string>();
  let last: RemoteUpdate | undefined;
  for await (const frame of rpcFrames<{ jsonrpc: string; id: string; result?: Result; error?: unknown }>(res)) {
    const r = frame.result;
    if (frame.jsonrpc !== '2.0' || frame.id !== id || frame.error || !r ||
        !['task', 'message', 'artifact-update', 'status-update'].includes(r.kind)) throw new Error('A2A RPC failed');
    if (token && containsCredential(r, token)) throw new Error('Reflected credential');
    const remoteId = r.kind === 'task' ? r.id : r.kind === 'message' ? r.messageId : r.taskId;
    if (!remoteId || typeof remoteId !== 'string' || (last && remoteId !== last.remoteId) ||
        (params.id && remoteId !== params.id)) throw new Error('Invalid A2A task ID');
    for (const a of r.artifacts ?? (r.artifact ? [r.artifact] : []))
      artifacts.set(a.artifactId, (r.append ? artifacts.get(a.artifactId) ?? '' : '') + textParts(a.parts));
    const raw = r.kind === 'message' ? 'completed' : r.kind === 'artifact-update' ? 'working' : r.status?.state;
    const state = raw === 'rejected' ? 'failed' : raw === 'auth-required' ? 'input-required' : raw;
    if (!state || !Object.values(states).includes(state as A2ATaskState)) throw new Error('Invalid A2A status');
    const message = textParts(r.status?.message?.parts ?? r.parts);
    last = { remoteId, state: state as A2ATaskState, outputSummary: [...artifacts.values()].join('\n') || message || undefined,
      error: state === 'failed' ? message || 'Remote task failed' : undefined };
    update(last);
    if (boundary(last.state)) return last;
  }
  if (!last) throw new Error('Incomplete A2A response');
  return last;
}
