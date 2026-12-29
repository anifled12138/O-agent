import { it, expect, vi, afterEach } from 'vitest';
import { HttpModelClient } from '../src/client.js';

afterEach(() => { vi.unstubAllGlobals(); });
function stream(delta: object, finish_reason: string | null) {
  vi.stubGlobal('fetch', async () => new Response('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n',
    {headers:{'Content-Type':'text/event-stream'}}));
  return new HttpModelClient({baseUrl:'https://example.invalid',model:'test',kind:'openai'} as any)
    .streamComplete({messages:[]}, {});
}
it('rejects EOF without a terminal frame for text and tool calls',async () => {
  await expect(stream({content:'partial'},null)).rejects.toThrow(/Interrupted/);
  await expect(stream({tool_calls:[{index:0,id:'t',function:{name:'demo',arguments:'{}'}}]},null)).rejects.toThrow(/Interrupted/);
  await expect(stream({content:'complete'},'stop')).resolves.toMatchObject({content:'complete',finishReason:'stop'});
});
