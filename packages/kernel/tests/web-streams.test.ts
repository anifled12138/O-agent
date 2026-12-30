import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import { Readable } from 'node:stream';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { createWebFetchPlugin, executeWebSearch, Microkernel } from '../src/index.js';

afterEach(() => { vi.restoreAllMocks(); });

it.each(['gzip', 'br'])('falls back across pinned addresses and spills decoded %s pages', async encoding => {
  const resolver: {lookup(host:string,opts:{all:true}):Promise<LookupAddress[]>} = dns;
  vi.spyOn(resolver, 'lookup').mockResolvedValue([
    { address:'2606:4700:4700::1111', family:6 }, { address:'8.8.8.8', family:4 },
  ]);
  const text = 'café\n'.repeat(10000);
  const compress = encoding === 'gzip' ? gzipSync : brotliCompressSync;
  const transport: {request(options:http.RequestOptions, receive:(res:http.IncomingMessage)=>void):
    Pick<http.ClientRequest,'on'|'end'>} = http;
  const calls = vi.spyOn(transport,'request').mockImplementation((options,receive) => {
    if (options.hostname !== '8.8.8.8') throw new Error('unreachable');
    receive(Object.assign(Readable.from([compress(Buffer.from(text,'latin1'))],{objectMode:false}), {
      statusCode:200,headers:{'content-type':'text/plain; charset=windows-1252','content-encoding':encoding},
    }) as http.IncomingMessage);
    return { on: vi.fn(), end: vi.fn() };
  });
  vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('provider unavailable'));
  const kernel = new Microkernel('web');
  await kernel.mountPlugin(createWebFetchPlugin(() => ({mode:'auto',deepseekApiKey:'fixture'})));
  const lease = kernel.acquireLease();
  try {
    const result = await lease.invoke('web_fetch',{url:'http://public.example/'},{
      runtimeId:'r',taskId:'t',nodeId:'n',toolCallId:'c',workspaceDir:'.',maxInlineChars:5,
    });
    expect(result.output).toMatchObject({content:'café\n',truncated:true,fallbackError:expect.stringContaining('provider unavailable')});
    expect(result.artifactOutput).toBe(text);
    expect(calls).toHaveBeenCalledTimes(2);
  } finally {
    await lease.release();
    await kernel.shutdown();
  }
});

it.each(['tavily','exa','deepseek'] as const)('streams %s results with explicit query and redirect semantics', async provider => {
  const request = vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({results:[
    {title:'ok',url:'https://example.org/'},
  ]})));
  const query = '文'.repeat(150);
  const result = await executeWebSearch({provider,apiKey:'fixture'},query,20);
  const init = request.mock.calls[0][1]!;
  expect(init.redirect).toBe('error');
  const args = JSON.parse(String(init.body));
  expect(args.count ?? args.max_results ?? args.numResults).toBe(20);
  expect(result.results[0].title).toBe('ok');
  if (provider === 'deepseek') {
    expect(result).toMatchObject({queryTruncated:true,originalQuery:query,query:'文'.repeat(128)});
  }
});
