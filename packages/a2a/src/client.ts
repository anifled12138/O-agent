import { setTimeout as delay } from 'node:timers/promises';
import { newId, type A2AAgentCard } from '@harness/protocol';
import { endpoint, PeerError, peerError, readJson, requestEndpoint, rpcFrames } from './transport.js';
import { boundary, isTaskState, type Artifact, type Part, type RemoteUpdate, type TaskEvent } from './types.js';
import { ArtifactBuffer, FrameError, partSummary } from './streaming.js';

function authorization(token?: string): Record<string, string> {
  if (!token) return {};
  if (typeof token !== 'string' || /[^\x21-\x7e]/.test(token)) throw new Error('Invalid Bearer token');
  return { authorization: 'Bearer ' + token };
}

export function containsCredential(data: unknown, token: string) {
  const json = JSON.stringify(data);
  const quoted = JSON.stringify(token);
  return token.length >= 8 ? json.includes(quoted.slice(1, -1)) :
    json.includes(quoted) || json.includes('Bearer ' + quoted.slice(1, -1));
}

export async function discoverPeer(raw: string, token?: string): Promise<A2AAgentCard> {
  const url = endpoint(raw);
  const headers = authorization(token);
  if (token && containsCredential(raw, token)) throw new Error('Invalid Agent Card URL');
  const signal = AbortSignal.timeout(12000);
  let res = await requestEndpoint(url.href, { method: 'GET', signal }, false, token ? [401, 403] : []);
  if (!res.ok) {
    await res.body?.cancel();
    res = await requestEndpoint(url.href, { method: 'GET', signal, headers });
  }
  const card = await readJson<A2AAgentCard>(res, 256 * 1024);
  if (!card || typeof card.name !== 'string' || !card.name.trim() ||
      typeof card.description !== 'string' || typeof card.version !== 'string' ||
      !Array.isArray(card.skills) || !card.capabilities || typeof card.capabilities !== 'object' ||
      Array.isArray(card.capabilities) || (card.capabilities.streaming !== undefined && typeof card.capabilities.streaming !== 'boolean') ||
      typeof card.url !== 'string' ||
      !Array.isArray(card.defaultInputModes) || !Array.isArray(card.defaultOutputModes))
    throw new Error('Invalid Agent Card');
  if (endpoint(card.url).origin !== url.origin) throw new Error('Cross-origin Agent Card endpoint');
  if (token && containsCredential(card, token)) throw new Error('Reflected credential');
  return card;
}

interface Result {
  kind: 'task' | 'message' | 'status-update' | 'artifact-update';
  id?: string; taskId?: string; messageId?: string; contextId?: string;
  parts?: Part[]; artifacts?: Artifact[]; artifact?: Artifact; append?: boolean; lastChunk?: boolean;
  status?: { state: string; timestamp?: string; message?: { parts: Part[] } };
  final?: boolean;
}
interface Frame { jsonrpc: string; id: string; result?: Result; error?: { code: number; message: string; data?: unknown } }

async function* requestRpc(url: string, token: string | undefined, method: string,
  params: Record<string, unknown>, signal?: AbortSignal) {
  const id = newId('rpc');
  const requestSignal = signal ?? new AbortController().signal;
  requestSignal.throwIfAborted();
  const res = await requestEndpoint(url, {
    method: 'POST', headers: { ...authorization(token), 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: requestSignal,
  });
  for await (const frame of rpcFrames<Frame>(res, requestSignal)) {
    if (frame?.jsonrpc !== '2.0' || (frame.id !== id && !(frame.id === null && frame.error)) ||
        (frame.error !== undefined) === (frame.result !== undefined))
      throw new FrameError('Invalid A2A response');
    if (frame.error !== undefined && (!Number.isInteger(frame.error?.code) || typeof frame.error?.message !== 'string'))
      throw new FrameError('Invalid A2A error');
    if (frame.result && token && containsCredential(frame, token))
      throw new FrameError('Invalid A2A response');
    yield frame;
  }
}

export async function probePeerHealth(agentCardUrl: string, token?: string) {
  const start = performance.now();
  const latency = () => Math.round(performance.now() - start);
  try {
    const card = await discoverPeer(agentCardUrl, token);
    // Public cards cannot attest to a Bearer credential. A fresh nonexistent ID
    // exercises authenticated RPC without creating a task or reading user data.
    if (token || card.authentication?.schemes.some(s => s.toLowerCase() === 'bearer')) {
      let verified = false;
      for await (const frame of requestRpc(card.url, token, 'tasks/get', { id: newId('probe') }, AbortSignal.timeout(12000))) {
        verified = frame.error?.code === -32001 && !frame.result;
        break;
      }
      if (!verified) throw new Error('Invalid health response');
    }
    return { healthy: true as const, latencyMs: latency(), card };
  } catch (error) {
    const unauthorized = error instanceof PeerError && (error.status === 401 || error.status === 403);
    return { healthy: false as const, latencyMs: latency(), error: unauthorized ? 'Peer authentication failed' : 'Peer probe failed' };
  }
}

type Observer = (update: RemoteUpdate, event?: TaskEvent) => void;

export async function callPeer(card: Pick<A2AAgentCard, 'url'>, token: string | undefined, method: string,
  params: Record<string, unknown>, update: Observer, signal?: AbortSignal) {
  const artifacts = new ArtifactBuffer();
  const message = params.message as { taskId?: string; contextId?: string } | undefined;
  let expectedId = params.id ?? message?.taskId;
  let context = message?.contextId;
  let last: RemoteUpdate | undefined;
  for await (const frame of requestRpc(card.url, token, method, params, signal)) {
    if (frame.error) throw peerError(frame.error, token);
    const r = frame.result;
    if ((method === 'tasks/get' || method === 'tasks/cancel') && r?.kind !== 'task')
      throw new Error('Expected an A2A task snapshot');
    if (!r || !['task', 'message', 'artifact-update', 'status-update'].includes(r.kind))
      throw new Error('A2A RPC failed');
    const remoteId = r.kind === 'task' ? r.id : r.kind === 'message' ? r.messageId : r.taskId;
    if (!remoteId || typeof remoteId !== 'string' || (expectedId !== undefined && remoteId !== expectedId))
      throw new Error('Invalid A2A task ID');
    expectedId = remoteId;
    if (r.contextId !== undefined && (typeof r.contextId !== 'string' || !r.contextId || (context && context !== r.contextId)))
      throw new Error('Invalid A2A context ID');
    context ??= r.contextId;
    const contextId = context ?? remoteId;
    if (r.kind === 'task') for (const artifact of r.artifacts ?? []) artifacts.put(artifact);
    if (r.kind === 'artifact-update') {
      if (!r.artifact) throw new Error('Missing A2A artifact');
      artifacts.put(r.artifact, r.append);
    }
    const raw = r.kind === 'message' ? 'completed' : r.kind === 'artifact-update' ? 'working' : r.status?.state;
    const state = raw === 'rejected' ? 'failed' : raw === 'auth-required' ? 'input-required' : raw;
    if (!isTaskState(state)) throw new Error('Invalid A2A status');
    const detail = partSummary(r.status?.message?.parts ?? r.parts);
    const snapshot = artifacts.snapshot();
    const output = snapshot.map(a => partSummary(a.parts)).join('\n');
    const next: RemoteUpdate = { remoteId, remoteContextId: context, state, artifacts: snapshot,
      outputSummary: (state === 'input-required' ? detail : output || detail) || undefined,
      error: state === 'failed' ? detail || 'Remote task failed' : undefined };
    if (token && containsCredential(next, token)) throw new Error('Reflected credential');
    // O-Agent streams a compatibility Task snapshot before the initial status.
    if (r.kind !== 'status-update' || last?.state !== state || last.outputSummary !== next.outputSummary) {
      const event: TaskEvent = r.kind === 'artifact-update'
        ? { kind: 'artifact-update', taskId: remoteId, contextId, artifact: r.artifact!,
            append: r.append === true, lastChunk: r.lastChunk === true }
        : { kind: 'status-update', taskId: remoteId, contextId, status: { ...r.status, state }, final: boundary(state) };
      update(next, event);
    }
    last = next;
    if (boundary(state)) return next;
  }
  if (!last) throw new Error('Incomplete A2A response');
  return last;
}

export async function cancelRemoteTask(peerUrl: string, taskId: string, token?: string) {
  if (!taskId || typeof taskId !== 'string') throw new Error('Invalid A2A task ID');
  const card = { url: peerUrl };
  const params = { id: taskId };
  await callPeer(card, token, 'tasks/cancel', params, () => undefined);
  const current = await callPeer(card, token, 'tasks/get', params, () => undefined);
  if (current.state !== 'canceled') throw new Error('Remote cancellation unconfirmed');
  return current;
}

// Obtain the remote ID before waiting, even for blocking HTTP callers. That lets a
// concurrent /cancel reach a slow job. Never retry message submission on disconnect.
export async function exchangeMessage(card: A2AAgentCard, token: string | undefined,
  message: { messageId: string; taskId?: string; contextId?: string; text: string },
  stream: boolean, update: Observer, signal: AbortSignal) {
  const { text, ...identity } = message;
  const streaming = stream && card.capabilities.streaming;
  let latest: RemoteUpdate | undefined;
  const observe: Observer = (next, event) => {
    if (latest?.remoteContextId && next.remoteContextId && latest.remoteContextId !== next.remoteContextId)
      throw new Error('Remote context changed');
    latest = next;
    update(next, event);
  };
  let result: RemoteUpdate;
  try {
    result = await callPeer(card, token, streaming ? 'message/stream' : 'message/send', {
      message: { ...identity, kind: 'message', role: 'user', parts: [{ kind: 'text', text }] },
      configuration: { blocking: false },
    }, observe, signal);
    if (!streaming && card.capabilities.streaming && !boundary(result.state))
      result = await callPeer(card, token, 'tasks/resubscribe', { id: result.remoteId }, observe, signal);
  } catch (error) {
    if (!latest || signal.aborted || error instanceof PeerError || error instanceof FrameError) throw error;
    result = await callPeer(card, token, 'tasks/get', { id: latest.remoteId }, observe, signal);
  }
  while (!boundary(result.state)) {
    await delay(1000, undefined, { signal });
    result = await callPeer(card, token, 'tasks/get', { id: result.remoteId }, observe, signal);
  }
  return result;
}
