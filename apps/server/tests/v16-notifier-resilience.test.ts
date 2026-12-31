import { setImmediate } from 'node:timers/promises';
import { SecretVault } from '@harness/provider';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApprovalBroker } from '../src/approval.js';
import { Notifier, saveChannel } from '../src/ops/notifier.js';
import { DeliveryQueue } from '../src/plugins/extensions/track10-ops.js';
import { HarnessStore } from '../src/store.js';

const config = {
  webhookUrl: 'https://example.org/private-hook',
  secret: 'private-signature',
  botToken: 'private-bot-token',
  chatId: 'private-chat',
};
const vault = new SecretVault('notifier-test-key');
let store: HarnessStore;
let ops: HarnessStore['ops'];
let broker: ApprovalBroker;
let sender: Notifier | DeliveryQueue;

beforeEach(() => {
  store = new HarnessStore(':memory:');
  ops = store.ops;
  broker = new ApprovalBroker();
});

afterEach(async () => {
  await sender?.close();
  store.close();
});

function channel(kind = 'webhook') {
  return saveChannel(ops, vault, { kind, ...config }).id;
}

it.each([400, 401, 403, 404])('cancels HTTP %i once and records a redacted dead letter', async status => {
  const cancel = vi.fn();
  const queue = new DeliveryQueue(ops, vault, broker);
  sender = queue;
  const send = vi.fn(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(JSON.stringify(config))); },
    cancel,
  }), { status }));
  queue.send = send;
  const result = await queue.test(channel());
  expect(send).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(result.status).toBe('failed');
  expect(ops.notifications()).toMatchObject([{ status: 'failed' }]);
  expect(ops.deliveries()).toMatchObject([{ status: 'dead_letter', attempts: 1 }]);
  const saved = JSON.stringify([result, ops.notifications(), ops.logs(), ops.deliveries()]);
  for (const value of Object.values(config)) expect(saved).not.toContain(value);
});

it.each([429, 503])('waits until Retry-After on HTTP %i before accepting a webhook 200', async status => {
  const times: number[] = [];
  let due = 0;
  const send = async () => {
    times.push(Date.now());
    if (times.length > 1) return new Response('<html>received</html>');
    // HTTP dates have whole-second precision. Give both forms at least a second.
    due = status === 429 ? times[0] + 1000 : Math.ceil(times[0] / 1000) * 1000 + 1000;
    const value = status === 429 ? '1' : new Date(due).toUTCString();
    return new Response(null, { status, headers: { 'Retry-After': value } });
  };
  sender = new Notifier(ops, vault, broker, send);
  expect((await sender.test(channel())).status).toBe('sent');
  expect(times).toHaveLength(2);
  expect(times[1]).toBeGreaterThanOrEqual(due - 10);
  expect(ops.notifications()).toMatchObject([{ status: 'sent' }]);
});

it('interrupts an active Retry-After timer on close', async () => {
  const send = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }));
  sender = new Notifier(ops, vault, broker, send);
  const pending = sender.test(channel());
  await setImmediate();
  expect(ops.notifications()).toHaveLength(0);
  const start = performance.now();
  await sender.close();
  expect(performance.now() - start).toBeLessThan(200);
  expect((await pending).status).toBe('failed');
  expect(send).toHaveBeenCalledTimes(1);
});

// 30s fits the inline limit but leaves less than one 8s send on the queue's 35s lease.
it.each(['30', '31'])('leaves Retry-After %s for DLQ replay when the wait cannot fit', async value => {
  const queue = new DeliveryQueue(ops, vault, broker);
  sender = queue;
  queue.send = async () => new Response(null, { status: 503, headers: { 'Retry-After': value } });
  expect((await queue.test(channel())).status).toBe('failed');
  expect(ops.deliveries()).toMatchObject([{ status: 'dead_letter', attempts: 1 }]);
});

it('keeps exponential backoff for 408 and malformed Retry-After', async () => {
  const times: number[] = [];
  sender = new Notifier(ops, vault, broker, async () => {
    times.push(Date.now());
    if (times.length === 1) return new Response(null, { status: 408 });
    if (times.length === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '-1' } });
    return new Response(null, { status: 204 });
  });
  expect((await sender.test(channel())).status).toBe('sent');
  expect(times[1] - times[0]).toBeGreaterThanOrEqual(240);
  expect(times[2] - times[1]).toBeGreaterThanOrEqual(490);
});

it.each([
  ['telegram', '{"ok":true}'],
  ['feishu', '{"code":0}'],
  ['wecom', '{"errcode":0}'],
])('%s rejects gateway HTML and accepts a valid receipt', async (kind, receipt) => {
  let body = '<html>proxy error</html>';
  const send = vi.fn(async () => new Response(body));
  sender = new Notifier(ops, vault, broker, send);
  const id = channel(kind);
  expect((await sender.test(id)).status).toBe('failed');
  expect(send).toHaveBeenCalledTimes(3);
  body = receipt;
  expect((await sender.test(id)).status).toBe('sent');
  expect(send).toHaveBeenCalledTimes(4);
  expect(ops.notifications()).toMatchObject([{ status: 'sent' }, { status: 'failed' }]);
});
