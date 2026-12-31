import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHttpMcpClient, createStdioMcpClient } from '../src/mcp-transports.js';

async function legacyClient(onRequest: (stream: ServerResponse, id: number) => void) {
  let stream: ServerResponse;
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages\n\n');
      return;
    }
    if (req.url !== '/messages') return res.writeHead(404).end();
    let body = '';
    req.setEncoding('utf8').on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.writeHead(202).end();
      onRequest(stream, JSON.parse(body).id);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback port');
  const events = { disconnected: vi.fn(), toolsChanged: vi.fn() };
  const client = createHttpMcpClient('http://127.0.0.1:' + address.port + '/mcp', true, async () => ({}), true, events);
  onTestFinished(() => client.close());
  return { client, events };
}

it('keeps SSE replies and tool notifications flowing after non-JSON keepalives', async () => {
  const result = { tools: [{ name: 'echo' }] };
  const { client, events } = await legacyClient((stream, id) => {
    stream.write(': ping\n\ndata: keepalive\n\nevent: message\ndata: ok\n\ndata:   \n\n');
    stream.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n');
    stream.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
  });
  await expect(client.request('tools/list')).resolves.toStrictEqual(result);
  await vi.waitFor(() => expect(events.toolsChanged).toHaveBeenCalledTimes(1));
  await client.close();
  expect(events.disconnected).not.toHaveBeenCalled();
});

it('rejects the pending request once on SSE loss and closes cleanly afterwards', async () => {
  const { client, events } = await legacyClient(stream => stream.destroy());
  await expect(client.request('tools/list')).rejects.toThrow();
  expect(events.disconnected).toHaveBeenCalledTimes(1);
  const [error] = events.disconnected.mock.calls[0];
  await expect(client.request('tools/list')).rejects.toBe(error);
  await expect(client.close()).resolves.toBeUndefined();
  await expect(client.close()).resolves.toBeUndefined();
  expect(events.disconnected).toHaveBeenCalledTimes(1);
});

it('ignores stdio logs, cancels outstanding work and reaps the child on repeated close', async () => {
  const script = [
    "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
    "  console.log('server log: received request');",
    '  const { id, method } = JSON.parse(line);',
    "  if (method === 'ping') console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { pid: process.pid } }));",
    '});',
  ].join('\n');
  const events = { disconnected: vi.fn(), toolsChanged: vi.fn() };
  const client = createStdioMcpClient(process.execPath, ['-e', script], {}, events);
  onTestFinished(() => client.close());
  const result = await client.request('ping') as { pid: number };
  expect(result).toStrictEqual({ pid: expect.any(Number) });
  expect(process.kill(result.pid, 0)).toBe(true);
  const pending = expect(client.request('pending')).rejects.toThrow('MCP closed');
  await Promise.all([pending, client.close(), client.close()]);
  await client.close();
  expect(() => process.kill(result.pid, 0)).toThrow();
  expect(events.disconnected).not.toHaveBeenCalled();
});
